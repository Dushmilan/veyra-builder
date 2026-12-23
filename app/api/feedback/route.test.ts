import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync, mkdirSync, writeFileSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../../../lib/db";
import { recordVersion } from "../../../worker/validate";
import { publishVersion, type PublishDeps } from "../../../worker/publish";
import { saveRequirementEnrichment } from "../../../lib/requirement-store";
import { POST, GET, PATCH } from "./route";
import { GET as GET_SCREENSHOT } from "./[id]/screenshot/route";
import { POST as POST_CLARIFICATION } from "./[id]/clarification/route";

// Isolated sqlite root so the task-8 suite never touches the developer
// checkout's data/ dir (same pattern as tasks 3-6).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task8-route-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task8-route-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function okDeps(): PublishDeps {
  let nextPort = 4810;
  return {
    buildRelease: async (_worktree, _versionId) => join("releases", String(_versionId)),
    findPorts: async () => {
      nextPort += 2;
      return { apiPort: nextPort, webPort: nextPort + 1000 };
    },
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    // I-1: fake worktrees are not git repos — report HEAD == recorded SHA, clean tree.
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
  };
}

function post(body: unknown): Request {
  return new Request("http://builder.local/api/feedback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/feedback", () => {
  test("stamps org + active version server-side, ignoring client fields", async () => {
    const v1 = recordVersion({ slug: "api", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const res = await POST(
      post({
        slug: "api",
        message: "hero too big",
        page_url: "http://org-api.localhost:4120/pricing",
        target: "h1.hero",
        bbox: { x: 10, y: 20, width: 300, height: 80 },
        viewport: { width: 1280, height: 800 },
        category: "visual",
        // Untrusted: the endpoint must stamp these itself, never the client.
        organization_id: 424242,
        preview_version_id: 777777,
      })
    );
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: number };
    expect(typeof created.id).toBe("number");
    const row = getDb()
      .prepare("SELECT organization_id, preview_version_id, page, message FROM feedback_items WHERE id = ?")
      .get(created.id) as {
      organization_id: number;
      preview_version_id: number;
      page: string;
      message: string;
    };
    expect(row.preview_version_id).toBe(v1);
    expect(row.preview_version_id).not.toBe(777777);
    expect(row.organization_id).not.toBe(424242);
    expect(row.page).toBe("/pricing");
    expect(row.message).toBe("hero too big");
  });

  test("pins the submit-time version across later publishes", async () => {
    const v3 = recordVersion({ slug: "pin", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v3, okDeps());
    const created = (await (await POST(post({ slug: "pin", page: "/dashboard", message: "keep me" }))).json()) as {
      id: number;
    };
    const v4 = recordVersion({ slug: "pin", commitSha: SHA_B, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v4, okDeps());
    const row = getDb().prepare("SELECT preview_version_id FROM feedback_items WHERE id = ?").get(created.id) as {
      preview_version_id: number;
    };
    expect(row.preview_version_id).toBe(v3);
  });

  test("rejects empty messages (400) and unknown orgs (404)", async () => {
    const v1 = recordVersion({ slug: "guard", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    expect((await POST(post({ slug: "guard", message: "   " }))).status).toBe(400);
    expect((await POST(post({ message: "no slug" }))).status).toBe(400);
    expect((await POST(post({ slug: "ghost", message: "boo" }))).status).toBe(404);
  });

  test("rejects over-long fields with 400 and accepts exact-cap input", async () => {
    const v1 = recordVersion({ slug: "caps", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    expect((await POST(post({ slug: "caps", message: "x".repeat(10_001) }))).status).toBe(400);
    expect((await POST(post({ slug: "caps", message: "ok", page: "x".repeat(501) }))).status).toBe(400);
    expect((await POST(post({ slug: "caps", message: "ok", target: "x".repeat(501) }))).status).toBe(400);
    expect((await POST(post({ slug: "caps", message: "ok", category: "x".repeat(501) }))).status).toBe(400);
    const atCap = await POST(post({ slug: "caps", message: "x".repeat(10_000) }));
    expect(atCap.status).toBe(201);
  });
});

describe("GET /api/feedback", () => {
  test("lists items, filterable by slug and status", async () => {
    const v1 = recordVersion({ slug: "listed", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    await POST(post({ slug: "listed", message: "first" }));
    await POST(post({ slug: "listed", message: "second" }));
    const all = (await (await GET(new Request("http://builder.local/api/feedback?slug=listed"))).json()) as {
      feedback: { message: string }[];
    };
    expect(all.feedback).toHaveLength(2);
    const pending = (await (
      await GET(new Request("http://builder.local/api/feedback?slug=listed&status=pending"))
    ).json()) as { feedback: unknown[] };
    expect(pending.feedback).toHaveLength(2);
    const analyzing = (await (
      await GET(new Request("http://builder.local/api/feedback?slug=listed&status=analyzing"))
    ).json()) as { feedback: unknown[] };
    expect(analyzing.feedback).toHaveLength(0);
  });
});

describe("PATCH /api/feedback", () => {
  test("applies legal transitions, rejects illegal ones and unknown ids", async () => {
    const v1 = recordVersion({ slug: "patch", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const created = (await (await POST(post({ slug: "patch", message: "move me" }))).json()) as { id: number };
    const patch = (body: unknown) =>
      new Request("http://builder.local/api/feedback", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await PATCH(patch({ id: created.id, status: "completed" }))).status).toBe(409);
    expect((await PATCH(patch({ id: created.id, status: "analyzing" }))).status).toBe(200);
    expect((await PATCH(patch({ id: 999999, status: "analyzing" }))).status).toBe(404);
    expect((await PATCH(patch({ id: created.id, status: "shipped" }))).status).toBe(400);
  });
});

describe("GET /api/feedback/[id]/screenshot", () => {
  test("serves the latest screenshot, 404 when none exists", async () => {
    const v1 = recordVersion({ slug: "shot", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const created = (await (await POST(post({ slug: "shot", message: "show me" }))).json()) as { id: number };
    const missing = await GET_SCREENSHOT(new Request(`http://builder.local/api/feedback/${created.id}/screenshot`), {
      params: { id: String(created.id) },
    });
    expect(missing.status).toBe(404);
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    const dir = join(process.env.BUILDER_DATA_DIR as string, "screenshots");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `fb-${created.id}-1.png`);
    writeFileSync(file, png);
    getDb()
      .prepare("INSERT INTO feedback_attachments (feedback_id, path, kind) VALUES (?, ?, 'screenshot')")
      .run(created.id, file);
    const hit = await GET_SCREENSHOT(new Request(`http://builder.local/api/feedback/${created.id}/screenshot`), {
      params: { id: String(created.id) },
    });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await hit.arrayBuffer()).equals(png)).toBe(true);
    expect((await GET_SCREENSHOT(new Request("http://builder.local/api/feedback/abc/screenshot"), {
      params: { id: "abc" },
    })).status).toBe(400);
  });
});

describe("POST /api/feedback/[id]/clarification", () => {
  function clarificationPost(id: string, body: unknown, query = ""): Request {
    return new Request(`http://builder.local/api/feedback/${id}/clarification${query}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  test("records an answer, persists the confirmed statement, and guards duplicates", async () => {
    const v1 = recordVersion({ slug: "clarify-api", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const created = (await (
      await POST(post({ slug: "clarify-api", page: "/pricing", message: "move the CTA" }))
    ).json()) as { id: number };
    saveRequirementEnrichment({
      slug: "clarify-api",
      subjectKind: "feedback",
      subjectId: created.id,
      mode: "fallback",
      contextHash: "hash",
      requirement: {
        intent: [{ value: "Move the CTA", source: "explicit" }],
        businessContext: [],
        expectedBehavior: [],
        scope: { pages: [], entities: [], workflows: [] },
        constraints: [],
        acceptanceCriteria: [],
        clarifications: [
          {
            id: "cta-position",
            question: "Above the hero or below it?",
            whyItMatters: "Changes the page layout.",
            blocking: true,
            dimension: "expectedBehavior",
            status: "open",
          },
        ],
      },
    });

    const call = (body: unknown, query = "") =>
      POST_CLARIFICATION(clarificationPost(String(created.id), body, query), {
        params: { id: String(created.id) },
      });

    expect((await call({ answer: "Above" })).status).toBe(400);
    expect((await call({ clarificationId: "cta-position" })).status).toBe(400);
    expect((await call({ clarificationId: "cta-position", answer: "Above" }, "?slug=other-org")).status).toBe(404);
    expect((await call({ clarificationId: "unknown", answer: "Above" })).status).toBe(404);

    const ok = await call({ clarificationId: "cta-position", answer: " Above the hero " });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      requirement: {
        expectedBehavior: { value: string; source: string; evidence?: string }[];
        clarifications: { status: string; answer?: string }[];
      };
    };
    expect(body.requirement.clarifications[0]).toMatchObject({ status: "answered", answer: "Above the hero" });
    expect(body.requirement.expectedBehavior).toContainEqual({
      value: "Above the hero",
      source: "confirmed",
      evidence: "clarification:cta-position",
    });

    expect((await call({ clarificationId: "cta-position", answer: "Below" })).status).toBe(409);
  });

  test("rejects invalid ids, unknown feedback, and items without a requirement", async () => {
    expect(
      (
        await POST_CLARIFICATION(clarificationPost("abc", { clarificationId: "x", answer: "y" }), {
          params: { id: "abc" },
        })
      ).status
    ).toBe(400);
    expect(
      (
        await POST_CLARIFICATION(clarificationPost("999999", { clarificationId: "x", answer: "y" }), {
          params: { id: "999999" },
        })
      ).status
    ).toBe(404);

    const v1 = recordVersion({ slug: "clarify-none", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const plain = (await (
      await POST(post({ slug: "clarify-none", page: "/", message: "no requirement yet" }))
    ).json()) as { id: number };
    const res = await POST_CLARIFICATION(
      clarificationPost(String(plain.id), { clarificationId: "x", answer: "y" }),
      { params: { id: String(plain.id) } }
    );
    expect(res.status).toBe(404);
  });
});
