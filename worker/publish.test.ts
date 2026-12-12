import { describe, expect, test, beforeAll, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { appDatabaseUrl, dbNameFor } from "../lib/provision";
import { recordVersion } from "./validate";
import {
  buildEnvExtra,
  buildHomeDir,
  buildRelease,
  previewEnvFor,
  publishVersion,
  __resetPublishForTests,
  type PublishDeps,
} from "./publish";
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
import { worktreePathFor } from "../lib/git";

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

  test("concurrent publishes on one env serialize without orphaning procs", async () => {
    const v1 = seedVersion("acme", SHA_A);
    const v2 = seedVersion("acme", SHA_B);
    let releaseV1!: () => void;
    const v1Gate = new Promise<void>((resolve) => {
      releaseV1 = resolve;
    });
    const events: string[] = [];
    let v1Stops = 0;
    let v2Stops = 0;
    const p1 = publishVersion(
      v1,
      okDeps({
        buildRelease: async (_worktree, versionId) => {
          events.push(`build-${versionId}`);
          return `rel-${versionId}`;
        },
        spawnPreview: async () => ({
          stop: async () => {
            v1Stops += 1;
          },
        }),
        waitReady: async () => {
          events.push("ready-v1");
          await v1Gate;
        },
      })
    );
    // Wait until v1 is parked in readyz, then start the overlapping publish.
    await vi.waitFor(() => expect(events).toContain("ready-v1"));
    const p2 = publishVersion(
      v2,
      okDeps({
        buildRelease: async (_worktree, versionId) => {
          events.push(`build-${versionId}`);
          return `rel-${versionId}`;
        },
        spawnPreview: async () => ({
          stop: async () => {
            v2Stops += 1;
          },
        }),
        waitReady: async () => {
          events.push("ready-v2");
        },
      })
    );
    // v2 must wait for v1's publish to finish: nothing built yet.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).not.toContain(`build-${v2}`);
    releaseV1();
    await Promise.all([p1, p2]);
    expect(route("org-acme.localhost")?.version).toBe(v2);
    // Previous version's procs reaped post-flip; live version's untouched.
    expect(v1Stops).toBe(2);
    expect(v2Stops).toBe(0);
  });

  test("db fallback resolves persisted per-version ports after a restart", async () => {
    const v1 = seedVersion("acme", SHA_A);
    const res = await publishVersion(
      v1,
      okDeps({ findPorts: async () => ({ apiPort: 4511, webPort: 4521 }) })
    );
    expect(res.apiPort).toBe(4511);
    // Simulate a Builder restart: the in-memory route table is empty.
    resetRoutesForTests();
    const target = route("org-acme.localhost");
    expect(target?.version).toBe(v1);
    expect(target?.apiPort).toBe(4511);
    expect(target?.webPort).toBe(4521);
    const row = getDb()
      .prepare("SELECT api_port, web_port FROM preview_versions WHERE id = ?")
      .get(v1) as { api_port: number; web_port: number };
    expect(row.api_port).toBe(4511);
    expect(row.web_port).toBe(4521);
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

describe("preview env hygiene", () => {
  test("owner secrets in Builder env never reach preview procs or builds", async () => {
    const secrets: Record<string, string> = {
      BUILDER_PGPASSWORD: "owner-pg-secret",
      BUILDER_PGUSER: "owner-user",
      DATABASE_URL: "postgres://owner:secret@localhost:5440/owner",
      AWS_SECRET_ACCESS_KEY: "aws-owner-secret",
      MINIO_SECRET_KEY: "minio-owner-secret",
    };
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(secrets)) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    try {
      const env = previewEnvFor("acme", 4312, 5312);
      expect(env.DATABASE_URL).toBe(appDatabaseUrl(dbNameFor("acme")));
      expect(env.BUILDER_PGPASSWORD).toBeUndefined();
      expect(env.BUILDER_PGUSER).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.MINIO_SECRET_KEY).toBeUndefined();
      // The toolchain env passed to `go build` / `next build` is clean too.
      const v1 = seedVersion("acme", SHA_A);
      const seen: NodeJS.ProcessEnv[] = [];
      await buildRelease(join(tmpdir(), "wt-acme"), v1, {
        runCmd: (_cmd, _cwd, e) => {
          seen.push(e);
        },
      });
      expect(seen).toHaveLength(2);
      for (const e of seen) {
        expect(e.BUILDER_PGPASSWORD).toBeUndefined();
        expect(e.BUILDER_PGUSER).toBeUndefined();
        expect(e.DATABASE_URL).toBeUndefined();
        expect(e.AWS_SECRET_ACCESS_KEY).toBeUndefined();
        expect(e.MINIO_SECRET_KEY).toBeUndefined();
      }
      expect(seen[1].API_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(seen[1].NEXT_PUBLIC_VEYRA_PREVIEW).toBe("1");
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("preview builds run under a dedicated HOME with warm Go caches", () => {
    const env = previewEnvFor("acme", 4312, 5312);
    expect(env.HOME).toBe(buildHomeDir());
    expect(buildHomeDir().startsWith(process.env.BUILDER_DATA_DIR as string)).toBe(true);
    expect(env.HOME).not.toBe(process.env.HOME);
    expect(env.NODE_ENV).toBe("production");
    // Checkout toolchain first: `next start` must resolve the org's pinned
    // Next, never the Builder's own.
    expect(env.PATH?.startsWith(join(worktreePathFor("acme"), "frontend", "node_modules", ".bin"))).toBe(true);
    expect(env.GOCACHE).toBeTruthy();
    expect(env.GOMODCACHE).toBeTruthy();
    expect(buildEnvExtra().HOME).toBe(buildHomeDir());
    // Same-host Next rewrite fronts the API: trust X-Forwarded-Host so the
    // SameOrigin check compares the browser-facing host, not the API port.
    expect(env.TRUST_PROXY_HEADERS).toBe("1");
  });
});

describe("proxy streaming", () => {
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
});
