import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "./db";
import { recordVersion } from "../worker/validate";
import { publishVersion, type PublishDeps } from "../worker/publish";
import {
  getFeedback,
  listFeedback,
  parseFeedbackBody,
  submitFeedback,
  transitionFeedback,
  bboxOverlayStyle,
} from "./feedback";

// Isolated sqlite root so the task-8 suite never touches the developer
// checkout's data/ dir (same pattern as tasks 3-6).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task8-feedback-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task8-feedback-${process.pid}`);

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
  let nextPort = 4610;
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

describe("feedback version pinning", () => {
  test("feedback keeps original version after new publish", async () => {
    const v3 = recordVersion({ slug: "acme", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v3, okDeps());
    const f = submitFeedback({ slug: "acme", page: "/dashboard", message: "chart overlaps legend" });
    const v4 = recordVersion({ slug: "acme", commitSha: SHA_B, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v4, okDeps());
    expect(getFeedback(f.id)?.preview_version_id).toBe(v3);
  });

  test("the immutability guard rejects direct version reassignment", async () => {
    const v1 = recordVersion({ slug: "pinned", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const f = submitFeedback({ slug: "pinned", page: "/", message: "typo in hero" });
    expect(() =>
      getDb().prepare("UPDATE feedback_items SET preview_version_id = ? WHERE id = ?").run(v1 + 999, f.id)
    ).toThrow(/immutable/);
  });
});

describe("submitFeedback stamping", () => {
  test("stamps the active version and ignores client-supplied org/version", async () => {
    const v1 = recordVersion({ slug: "stamped", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const f = submitFeedback({
      slug: "stamped",
      page: "/pricing",
      message: "headline too small",
      organization_id: 12345,
      preview_version_id: 99999,
    } as unknown as Parameters<typeof submitFeedback>[0]);
    const row = getFeedback(f.id);
    expect(row?.preview_version_id).toBe(v1);
    const org = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get("stamped") as { id: number };
    expect(row?.organization_id).toBe(org.id);
    expect(row?.organization_id).not.toBe(12345);
  });

  test("rejects empty messages and unknown orgs", async () => {
    const v1 = recordVersion({ slug: "strict", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    expect(() => submitFeedback({ slug: "strict", message: "  " })).toThrow(/message/);
    expect(() => submitFeedback({ slug: "no-such-org", message: "hello" })).toThrow();
  });
});

describe("parseFeedbackBody", () => {
  test("maps the Task-1 overlay payload (message/page_url/user_agent)", () => {
    const parsed = parseFeedbackBody({
      message: "looks off",
      page_url: "http://org-acme.localhost:4120/pricing?x=1",
      user_agent: "Mozilla/5.0",
    });
    expect(parsed.message).toBe("looks off");
    expect(parsed.page).toBe("/pricing");
  });

  test("passes through the extended brief fields, serializing bbox/viewport", () => {
    const parsed = parseFeedbackBody({
      message: "overlap",
      page: "/dashboard",
      target: "h1.hero",
      bbox: { x: 10, y: 20, width: 300, height: 80 },
      viewport: { width: 1280, height: 800 },
      category: "visual",
    });
    expect(parsed.page).toBe("/dashboard");
    expect(parsed.target).toBe("h1.hero");
    expect(JSON.parse(parsed.bboxJson as string)).toEqual({ x: 10, y: 20, width: 300, height: 80 });
    expect(JSON.parse(parsed.viewportJson as string)).toEqual({ width: 1280, height: 800 });
    expect(parsed.category).toBe("visual");
  });
});

describe("bboxOverlayStyle", () => {
  test("scales submit-time pixels against the stored viewport", () => {
    const style = bboxOverlayStyle(
      JSON.stringify({ x: 320, y: 160, width: 640, height: 80 }),
      JSON.stringify({ width: 1280, height: 800 })
    );
    expect(style).toMatchObject({ left: "25%", top: "20%", width: "50%", height: "10%" });
  });

  test("treats fractional bboxes as unit-space and nulls malformed input", () => {
    const style = bboxOverlayStyle(JSON.stringify({ x: 0.25, y: 0.2, width: 0.5, height: 0.1 }), null);
    expect(style).toMatchObject({ left: "25%", top: "20%", width: "50%", height: "10%" });
    expect(bboxOverlayStyle(null, null)).toBeNull();
    expect(bboxOverlayStyle("not-json", null)).toBeNull();
    expect(bboxOverlayStyle(JSON.stringify({ x: "a" }), null)).toBeNull();
  });
});

describe("feedback length caps", () => {
  test("parseFeedbackBody rejects over-long fields at the documented caps", () => {
    expect(() => parseFeedbackBody({ message: "x".repeat(10_001) })).toThrow(/message exceeds 10000/);
    expect(() => parseFeedbackBody({ message: "ok", page: "x".repeat(501) })).toThrow(/page exceeds 500/);
    expect(() => parseFeedbackBody({ message: "ok", target: "x".repeat(501) })).toThrow(/target exceeds 500/);
    expect(() => parseFeedbackBody({ message: "ok", category: "x".repeat(501) })).toThrow(/category exceeds 500/);
    // Exact-cap values pass.
    const atCap = parseFeedbackBody({ message: "x".repeat(10_000), page: "x".repeat(500) });
    expect(atCap.message).toHaveLength(10_000);
    expect(atCap.page).toHaveLength(500);
  });

  test("submitFeedback refuses over-long messages instead of inserting", async () => {
    const v1 = recordVersion({ slug: "caps", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    expect(() => submitFeedback({ slug: "caps", message: "x".repeat(10_001) })).toThrow(/exceeds 10000/);
    expect(listFeedback({ slug: "caps" })).toHaveLength(0);
  });
});

describe("feedback status machine", () => {
  test("walks pending→analyzing→accepted→implementing→completed", async () => {
    const v1 = recordVersion({ slug: "flow", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const f = submitFeedback({ slug: "flow", message: "step me" });
    for (const s of ["analyzing", "accepted", "implementing", "completed"] as const) {
      transitionFeedback(f.id, s);
      expect(getFeedback(f.id)?.status).toBe(s);
    }
  });

  test("rejects skips, backward moves, terminal exits, and unknown ids", async () => {
    const v1 = recordVersion({ slug: "gates", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const f = submitFeedback({ slug: "gates", message: "gated" });
    expect(() => transitionFeedback(f.id, "completed")).toThrow(/transition/);
    transitionFeedback(f.id, "rejected");
    expect(() => transitionFeedback(f.id, "analyzing")).toThrow(/transition/);
    expect(() => transitionFeedback(f.id + 999999, "analyzing")).toThrow(/unknown/);
    expect(() => transitionFeedback(f.id, "shipped" as never)).toThrow(/status/);
  });

  test("needs-clarification loops back to analyzing", async () => {
    const v1 = recordVersion({ slug: "clarify", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const f = submitFeedback({ slug: "clarify", message: "unclear" });
    transitionFeedback(f.id, "analyzing");
    transitionFeedback(f.id, "needs-clarification");
    transitionFeedback(f.id, "analyzing");
    expect(getFeedback(f.id)?.status).toBe("analyzing");
  });

  test("listFeedback filters by slug and status", async () => {
    const v1 = recordVersion({ slug: "inbox", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const a = submitFeedback({ slug: "inbox", message: "one" });
    submitFeedback({ slug: "inbox", message: "two" });
    transitionFeedback(a.id, "analyzing");
    expect(listFeedback({ slug: "inbox" })).toHaveLength(2);
    expect(listFeedback({ slug: "inbox", status: "analyzing" })).toHaveLength(1);
    expect(listFeedback({ slug: "inbox", status: "pending" })).toHaveLength(1);
  });
});
