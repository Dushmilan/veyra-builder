import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { recordVersion } from "./validate";
import { publishVersion, __resetPublishForTests, type PublishDeps } from "./publish";
import {
  forwardedHost,
  forwardRequest,
  isFeedbackRequest,
  proxyHeadersFor,
  recordFeedback,
  resetRoutesForTests,
  resolveProxy,
  route,
  targetForRoute,
} from "./proxy";

// Isolated sqlite root so the task-6 suite never touches the developer
// checkout's data/ dir (same pattern as tasks 3-5).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task6-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task6-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
  __resetPublishForTests();
  resetRoutesForTests();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function seedVersion(slug: string, sha: string): number {
  return recordVersion({
    slug,
    commitSha: sha,
    result: { ok: true, checks: [], buildLog: "" },
  });
}

function okDeps(overrides: Partial<PublishDeps> = {}): PublishDeps {
  let nextPort = 4310;
  return {
    buildRelease: async (_worktree, _versionId) => join("releases", String(_versionId)),
    findPorts: async () => {
      nextPort += 2;
      return { apiPort: nextPort, webPort: nextPort + 1000 };
    },
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    ...overrides,
  };
}

function activeVersionId(envId: number): number | null {
  const row = getDb()
    .prepare("SELECT id FROM preview_versions WHERE environment_id = ? AND is_active = 1")
    .get(envId) as { id: number } | undefined;
  return row?.id ?? null;
}

function envIdFor(slug: string): number {
  const row = getDb()
    .prepare(
      `SELECT e.id AS id FROM preview_environments e
       JOIN organizations o ON o.id = e.organization_id
       WHERE o.slug = ? AND e.kind = 'preview'`
    )
    .get(slug) as { id: number };
  return row.id;
}

describe("atomic publish", () => {
  test("failed publish keeps previous version serving", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    const broken = seedVersion("acme", SHA_B);
    await expect(
      publishVersion(
        broken,
        okDeps({
          buildRelease: async () => {
            throw new Error("next build failed");
          },
        })
      )
    ).rejects.toThrow();
    expect(route("org-acme.localhost")?.version).toBe(v1);
  });

  test("successful publish flips the active version atomically", async () => {
    const v1 = seedVersion("acme", SHA_A);
    const v2 = seedVersion("acme", SHA_B);
    await publishVersion(v1, okDeps());
    expect(activeVersionId(envIdFor("acme"))).toBe(v1);
    await publishVersion(v2, okDeps());
    const envId = envIdFor("acme");
    expect(activeVersionId(envId)).toBe(v2);
    expect(route("org-acme.localhost")?.version).toBe(v2);
    const actives = getDb()
      .prepare("SELECT COUNT(*) AS n FROM preview_versions WHERE environment_id = ? AND is_active = 1")
      .get(envId) as { n: number };
    expect(actives.n).toBe(1);
  });

  test("readiness failure never flips the route and stops the new procs", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    let stopped = 0;
    const v2 = seedVersion("acme", SHA_B);
    await expect(
      publishVersion(
        v2,
        okDeps({
          spawnPreview: async () => ({
            stop: async () => {
              stopped += 1;
            },
          }),
          waitReady: async () => {
            throw new Error("readyz timed out");
          },
        })
      )
    ).rejects.toThrow(/readyz/);
    expect(route("org-acme.localhost")?.version).toBe(v1);
    // Both the new api + web procs are torn down after the failed flip.
    expect(stopped).toBe(2);
  });
});

describe("proxy routing", () => {
  test("route resolves with and without an explicit port", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    expect(route("org-acme.localhost")?.version).toBe(v1);
    expect(route("org-acme.localhost:4000")?.version).toBe(v1);
    expect(route("unknown.localhost")).toBeNull();
  });

  test("X-Forwarded-Host preserves host:port (SameOriginWithTrust compares host+port)", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    const headers = proxyHeadersFor("org-acme.localhost:4000");
    expect(headers["X-Forwarded-Host"]).toBe("org-acme.localhost:4000");
    expect(headers["X-Forwarded-Proto"]).toBe("http");
    // Bare host (no port) passes through unchanged — never invent a port.
    expect(forwardedHost("org-acme.localhost")).toBe("org-acme.localhost");
  });

  test("api paths target the api port, everything else the web port", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    const target = route("org-acme.localhost:4000");
    expect(target).not.toBeNull();
    expect(targetForRoute(target!, "/api/v1/readyz").port).toBe(target!.apiPort);
    expect(targetForRoute(target!, "/").port).toBe(target!.webPort);
    expect(targetForRoute(target!, "/_next/static/x.js").port).toBe(target!.webPort);
  });

  test("feedback posts are intercepted, never proxied to the preview", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    expect(isFeedbackRequest("/__veyra/feedback", "POST")).toBe(true);
    expect(isFeedbackRequest("/__veyra/feedback", "GET")).toBe(false);
    expect(isFeedbackRequest("/api/v1/readyz", "POST")).toBe(false);
    const id = recordFeedback({
      host: "org-acme.localhost:4000",
      page: "/pricing",
      message: "headline too small",
    });
    expect(typeof id).toBe("number");
    const row = getDb()
      .prepare("SELECT organization_id, preview_version_id, page, message FROM feedback_items WHERE id = ?")
      .get(id) as {
      organization_id: number;
      preview_version_id: number;
      page: string;
      message: string;
    };
    expect(row.preview_version_id).toBe(v1);
    expect(row.page).toBe("/pricing");
    expect(row.message).toBe("headline too small");
  });

  test("resolveProxy never assigns an upstream URL to feedback posts", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    const intercepted = resolveProxy("org-acme.localhost:4000", "POST", "/__veyra/feedback");
    expect(intercepted.intercepted).toBe("feedback");
    expect(intercepted.upstreamUrl).toBeUndefined();
    const api = resolveProxy("org-acme.localhost:4000", "GET", "/api/v1/readyz");
    expect(api.intercepted).toBeNull();
    expect(api.upstreamUrl).toBe(`http://127.0.0.1:${api.target!.apiPort}/api/v1/readyz`);
    expect(api.upstreamHeaders["X-Forwarded-Host"]).toBe("org-acme.localhost:4000");
    const page = resolveProxy("org-acme.localhost:4000", "GET", "/pricing");
    expect(page.upstreamUrl).toBe(`http://127.0.0.1:${page.target!.webPort}/pricing`);
  });

  test("SSE responses stream through without buffering", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    // Upstream yields chunk 1, then stalls until the consumer has read it.
    // A buffering forwarder would hang the first read on the gate.
    let pulls = 0;
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: 1\n\n"));
      },
      async pull(controller) {
        pulls += 1;
        await gate;
        controller.enqueue(new TextEncoder().encode("data: 2\n\n"));
        controller.close();
      },
    });
    const upstream = new Response(upstreamBody, {
      headers: { "content-type": "text/event-stream" },
    });
    const res = await forwardRequest(
      "http://127.0.0.1:1/events",
      { headers: { "X-Forwarded-Host": "org-acme.localhost:4000" } },
      { fetchFn: (async () => upstream) as typeof fetch }
    );
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("buffered: first SSE chunk withheld")), 2000)
      ),
    ]);
    expect(decoder.decode(first.value)).toBe("data: 1\n\n");
    releaseGate();
    let rest = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += decoder.decode(chunk.value);
    }
    expect(rest).toBe("data: 2\n\n");
    expect(pulls).toBeGreaterThanOrEqual(1);
  });
});
