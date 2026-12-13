import { describe, expect, test, beforeAll, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { recordVersion } from "./validate";
import { publishVersion, type PublishDeps } from "./publish";
import { submitFeedback } from "../lib/feedback";
import { captureScreenshot, resolvePreviewUrl } from "./screenshots";
import { route } from "./proxy";

// Isolated sqlite root so the task-8 suite never touches the developer
// checkout's data/ dir (same pattern as tasks 3-6).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task8-shots-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task8-shots-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

const SHA_A = "a".repeat(40);

function okDeps(): PublishDeps {
  let nextPort = 4710;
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

/** Minimal fake page/context/browser trio with call recording. */
function fakeBrowserFactory(calls: {
  urls?: string[];
  viewports?: unknown[];
  storageStates?: unknown[];
  shots?: number;
}) {
  return async () => ({
    async newContext(opts: { viewport?: unknown; storageState?: unknown }) {
      calls.viewports?.push(opts.viewport);
      calls.storageStates?.push(opts.storageState);
      return {
        async newPage() {
          return {
            async goto(url: string) {
              calls.urls?.push(url);
            },
            async screenshot() {
              calls.shots = (calls.shots ?? 0) + 1;
              // Minimal 1x1 PNG.
              return Buffer.from(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
                "base64"
              );
            },
          };
        },
        async close() {},
      };
    },
    async close() {},
  });
}

describe("captureScreenshot", () => {
  test("stores under data/screenshots, records the attachment, matches viewport", async () => {
    const v1 = recordVersion({ slug: "shots", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const f = submitFeedback({
      slug: "shots",
      page: "/pricing",
      message: "overlap",
      viewport: { width: 1440, height: 900 },
    });
    const calls: { urls?: string[]; viewports?: unknown[]; storageStates?: unknown[]; shots?: number } = {
      urls: [],
      viewports: [],
      storageStates: [],
    };
    const path = await captureScreenshot(f.id, {
      url: "http://127.0.0.1:9/pricing",
      storageState: "/tmp/preview-auth.json",
      browserFactory: fakeBrowserFactory(calls),
    });
    expect(calls.urls).toEqual(["http://127.0.0.1:9/pricing"]);
    // Viewport matches the feedback's own viewport (not a fixed default).
    expect(calls.viewports).toEqual([{ width: 1440, height: 900 }]);
    // Authenticated preview session: storage state reaches the context.
    expect(calls.storageStates).toEqual(["/tmp/preview-auth.json"]);
    expect(path).toMatch(/data\/screenshots|veyra-builder-task8-shots/);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path).length).toBeGreaterThan(0);
    const rows = getDb()
      .prepare("SELECT path, kind FROM feedback_attachments WHERE feedback_id = ?")
      .all(f.id) as { path: string; kind: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe("screenshot");
    expect(rows[0].path).toBe(path);
  });

  test("resolves the pinned version's URL and falls back to the default viewport", async () => {
    const v1 = recordVersion({ slug: "live", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const f = submitFeedback({ slug: "live", page: "/dashboard", message: "chart" });
    const pinned = getDb().prepare("SELECT web_port FROM preview_versions WHERE id = ?").get(v1) as {
      web_port: number;
    };
    // Single published version: pinned ports and the live route agree.
    expect(resolvePreviewUrl(f.id)).toBe(`http://127.0.0.1:${pinned.web_port}/dashboard`);
    const calls: { urls?: string[]; viewports?: unknown[]; storageStates?: unknown[] } = { urls: [], viewports: [] };
    await captureScreenshot(f.id, { browserFactory: fakeBrowserFactory(calls) });
    expect(calls.urls).toEqual([`http://127.0.0.1:${pinned.web_port}/dashboard`]);
    expect(calls.viewports).toEqual([{ width: 1280, height: 800 }]);
  });

  test("capture after a new publish still targets the pinned version's port", async () => {
    // One deps instance: the stub scans upward like the real findVersionPorts,
    // so the two publishes bind distinct ports.
    const deps = okDeps();
    const v3 = recordVersion({ slug: "pinned-shot", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v3, deps);
    const f = submitFeedback({ slug: "pinned-shot", page: "/dashboard", message: "pin me" });
    const v4 = recordVersion({ slug: "pinned-shot", commitSha: "c".repeat(40), result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v4, deps);
    const pins = (id: number) =>
      getDb().prepare("SELECT web_port FROM preview_versions WHERE id = ?").get(id) as { web_port: number };
    // The two publishes bound distinct ports; the live route now serves v4.
    expect(pins(v3).web_port).not.toBe(pins(v4).web_port);
    expect(resolvePreviewUrl(f.id)).toBe(`http://127.0.0.1:${pins(v3).web_port}/dashboard`);
    const calls: { urls?: string[]; viewports?: unknown[]; storageStates?: unknown[] } = { urls: [], viewports: [] };
    await captureScreenshot(f.id, { browserFactory: fakeBrowserFactory(calls) });
    expect(calls.urls).toEqual([`http://127.0.0.1:${pins(v3).web_port}/dashboard`]);
  });

  test("falls back to the live route when the pinned version has no persisted ports", async () => {
    const v1 = recordVersion({ slug: "legacy", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const f = submitFeedback({ slug: "legacy", page: "/legacy", message: "old row" });
    // Simulate a pre-migration row: ports never persisted at flip time.
    getDb().prepare("UPDATE preview_versions SET api_port = NULL, web_port = NULL WHERE id = ?").run(v1);
    const live = route("org-legacy.localhost");
    expect(live).not.toBeNull();
    expect(resolvePreviewUrl(f.id)).toBe(`http://127.0.0.1:${live!.webPort}/legacy`);
  });

  test("throws for unknown feedback without touching the browser", async () => {
    const factory = vi.fn(async () => {
      throw new Error("must not launch");
    });
    await expect(captureScreenshot(999999, { browserFactory: factory })).rejects.toThrow(/unknown feedback/);
    expect(factory).not.toHaveBeenCalled();
  });
});

describe("screenshot storage hygiene", () => {
  test("default out dir lives under the Builder data dir", async () => {
    mkdirSync(process.env.BUILDER_DATA_DIR as string, { recursive: true });
    const v1 = recordVersion({ slug: "hyg", commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v1, okDeps());
    const f = submitFeedback({ slug: "hyg", message: "dir check" });
    const path = await captureScreenshot(f.id, {
      url: "http://127.0.0.1:9/",
      browserFactory: fakeBrowserFactory({}),
    });
    expect(path.startsWith(process.env.BUILDER_DATA_DIR as string)).toBe(true);
  });
});
