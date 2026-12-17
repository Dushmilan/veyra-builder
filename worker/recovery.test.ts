import { describe, expect, test, beforeAll, beforeEach, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { closeDb, enqueueJob, getDb, runMigrations } from "../lib/db";
import { killProcessGroup } from "../lib/sandbox";
import { pollUsageAndEnforce } from "../lib/tokens";
import { recordVersion, validateCommit } from "./validate";
import {
  buildRelease,
  publishVersion,
  releaseDirFor,
  __resetPublishForTests,
  type PublishDeps,
} from "./publish";
import { resetRouteCacheForTests, resetRoutesForTests, route } from "./proxy";
import { reconcileOnStartup } from "./recovery";
import { transitionIteration } from "../lib/pipeline-state";

vi.mock("../lib/pipeline-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/pipeline-state")>();
  return { ...actual, transitionIteration: vi.fn(actual.transitionIteration) };
});

// Isolated sqlite root so this suite never touches the developer
// checkout's data/ dir (same pattern as the publish/proxy suites).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-recovery-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-recovery-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  vi.mocked(transitionIteration).mockClear();
  runMigrations();
  __resetPublishForTests();
  resetRoutesForTests();
  resetRouteCacheForTests();
});

const SHA_A = "a".repeat(40);

function seedVersion(slug: string, sha = SHA_A): number {
  return recordVersion({
    slug,
    commitSha: sha,
    result: { ok: true, checks: [], buildLog: "" },
  });
}

function okDeps(overrides: Partial<PublishDeps> = {}): PublishDeps {
  let nextPort = 6310;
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
    ...overrides,
  };
}

function seedIterationRow(slug: string, status: string, error: string | null = null): number {
  const org = getDb()
    .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
    .get(slug, slug) as { id: number };
  return (
    getDb()
      .prepare("INSERT INTO customization_iterations (organization_id, status, error) VALUES (?, ?, ?) RETURNING id")
      .get(org.id, status, error) as { id: number }
  ).id;
}

function iterationRow(id: number): { status: string; error: string | null } {
  return getDb().prepare("SELECT status, error FROM customization_iterations WHERE id = ?").get(id) as {
    status: string;
    error: string | null;
  };
}

function seedStage(
  iterationId: number,
  attempt: number,
  stage: string,
  status: string,
  opts: { artifact?: unknown; error?: string | null; finishedAt?: string | null } = {}
): number {
  return (
    getDb()
      .prepare(
        `INSERT INTO iteration_stages
           (iteration_id, attempt, stage, status, artifact_json, error, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`
      )
      .get(
        iterationId,
        attempt,
        stage,
        status,
        opts.artifact === undefined ? null : JSON.stringify(opts.artifact),
        opts.error ?? null,
        opts.finishedAt ?? null
      ) as { id: number }
  ).id;
}

function stageRow(id: number): {
  id: number;
  status: string;
  error: string | null;
  artifact_json: string | null;
  finished_at: string | null;
} {
  return getDb()
    .prepare("SELECT id, status, error, artifact_json, finished_at FROM iteration_stages WHERE id = ?")
    .get(id) as {
    id: number;
    status: string;
    error: string | null;
    artifact_json: string | null;
    finished_at: string | null;
  };
}

function jobStatus(id: number): string {
  return (getDb().prepare("SELECT status FROM jobs WHERE id = ?").get(id) as { status: string }).status;
}

function jobError(id: number): unknown {
  const row = getDb().prepare("SELECT payload_json FROM jobs WHERE id = ?").get(id) as {
    payload_json: string;
  };
  return (JSON.parse(row.payload_json) as { error?: unknown }).error;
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

describe("startup reconciler: orphaned jobs", () => {
  test("builder restart mid-generation marks the running job failed", async () => {
    const jobId = enqueueJob("generate", { slug: "rc-jobs" });
    getDb()
      .prepare("UPDATE jobs SET status = 'running', claimed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .run(jobId);
    const res = await reconcileOnStartup({ isAlive: async () => true });
    expect(res.jobsMarked).toContain(jobId);
    expect(jobStatus(jobId)).toBe("failed");
    expect(String(jobError(jobId))).toContain("builder restart");
  });

  test("fresh running jobs survive when a staleness budget is set", async () => {
    const now = Date.now();
    const oldId = enqueueJob("generate", { slug: "rc-fresh" });
    getDb()
      .prepare("UPDATE jobs SET status = 'running', claimed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .run(oldId);
    const freshId = enqueueJob("generate", { slug: "rc-fresh" });
    getDb()
      .prepare("UPDATE jobs SET status = 'running', claimed_at = ? WHERE id = ?")
      .run(new Date(now).toISOString(), freshId);
    const res = await reconcileOnStartup({ now, staleJobMs: 60_000, isAlive: async () => true });
    expect(res.jobsMarked).toContain(oldId);
    expect(res.jobsMarked).not.toContain(freshId);
    expect(jobStatus(freshId)).toBe("running");
  });

  test("reconcile is idempotent and dry-run mutates nothing", async () => {
    const jobId = enqueueJob("release", { slug: "rc-idem" });
    getDb()
      .prepare("UPDATE jobs SET status = 'running', claimed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .run(jobId);
    const dry = await reconcileOnStartup({ dryRun: true, isAlive: async () => true });
    expect(dry.jobsMarked).toContain(jobId);
    expect(jobStatus(jobId)).toBe("running"); // untouched
    const first = await reconcileOnStartup({ isAlive: async () => true });
    expect(first.jobsMarked).toContain(jobId);
    const second = await reconcileOnStartup({ isAlive: async () => true });
    expect(second.jobsMarked).toHaveLength(0);
    expect(jobStatus(jobId)).toBe("failed");
  });
});

describe("agent timeout path: group kill", () => {
  test("pollUsageAndEnforce fires in killGroup mode on budget breach", async () => {
    const kills: Array<{ pid: number; sig: NodeJS.Signals }> = [];
    // process.pid is trivially alive, so the liveness gate passes and only
    // the budget path is exercised — no extra proc needed.
    const stop = pollUsageAndEnforce(process.pid, 100, () => 200, 10, {
      killGroup: true,
      kill: (pid, sig) => {
        kills.push({ pid, sig });
      },
    });
    try {
      await vi.waitFor(() => expect(kills.length).toBeGreaterThan(0));
    } finally {
      stop();
    }
    expect(kills[0]).toEqual({ pid: process.pid, sig: "SIGKILL" });
  });

  test("killProcessGroup takes down a detached process group", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
      detached: true,
      stdio: "ignore",
    });
    const pid = child.pid as number;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    expect(killProcessGroup(pid, "SIGKILL")).toBe(true);
    await Promise.race([
      exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("group kill did not reap")), 5000)),
    ]);
    child.unref();
  });
});

describe("build failure handling", () => {
  test("buildRelease cleans the partial dir when the build fails", async () => {
    const v = seedVersion("rc-buildfail");
    const wt = join(tmpdir(), `wt-rc-buildfail-${process.pid}`);
    mkdirSync(join(wt, "frontend"), { recursive: true });
    writeFileSync(join(wt, "frontend", "package.json"), JSON.stringify({ name: "frontend" }), "utf8");
    await expect(
      buildRelease(wt, v, {
        ensureDeps: () => null,
        runCmd: () => {
          throw new Error("next build failed");
        },
      })
    ).rejects.toThrow(/next build failed/);
    expect(existsSync(releaseDirFor(v))).toBe(false);
    rmSync(wt, { recursive: true, force: true });
  });

  test("disk exhaustion (ENOSPC) fails the build, cleans partial, records no new version", async () => {
    const before = (getDb().prepare("SELECT COUNT(*) AS n FROM preview_versions").get() as { n: number }).n;
    const v = seedVersion("rc-enospc");
    const wt = join(tmpdir(), `wt-rc-enospc-${process.pid}`);
    mkdirSync(join(wt, "frontend"), { recursive: true });
    writeFileSync(join(wt, "frontend", "package.json"), JSON.stringify({ name: "frontend" }), "utf8");
    const enospc = Object.assign(new Error("go build: write /tmp/go-build: no space left on device (ENOSPC)"), {
      code: "ENOSPC",
    });
    await expect(
      buildRelease(wt, v, {
        ensureDeps: () => null,
        runCmd: () => {
          throw enospc;
        },
      })
    ).rejects.toThrow(/ENOSPC/);
    expect(existsSync(releaseDirFor(v))).toBe(false);
    const after = (getDb().prepare("SELECT COUNT(*) AS n FROM preview_versions").get() as { n: number }).n;
    expect(after).toBe(before + 1); // only the seeded row; the failed build recorded nothing
    rmSync(wt, { recursive: true, force: true });
  });
});

describe("validation failure records no version", () => {
  test("failed validation persists a run row but no preview version", () => {
    const repo = join(tmpdir(), `rc-repo-${process.pid}`);
    rmSync(repo, { recursive: true, force: true });
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "notes.txt"), "hello\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "init"], {
      cwd: repo,
      stdio: "ignore",
    });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const before = (getDb().prepare("SELECT COUNT(*) AS n FROM preview_versions").get() as { n: number }).n;
    const result = validateCommit(sha, {
      repoDir: repo,
      runCheck: () => ({ ok: false, output: "boom" }),
    });
    expect(result.ok).toBe(false);
    const after = (getDb().prepare("SELECT COUNT(*) AS n FROM preview_versions").get() as { n: number }).n;
    expect(after).toBe(before); // recordVersion never ran for the failed commit
    const run = getDb()
      .prepare("SELECT ok FROM validation_runs WHERE commit_sha = ? ORDER BY id DESC LIMIT 1")
      .get(sha) as { ok: number };
    expect(run.ok).toBe(0);
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("preview proc crash is reported, route still resolves", () => {
  test("dead active version lands in orphanedPreviews but keeps routing", async () => {
    const v = seedVersion("rc-crash");
    await publishVersion(v, okDeps({ findPorts: async () => ({ apiPort: 6911, webPort: 7911 }) }));
    // Simulate a Builder restart: in-memory route gone, procs gone.
    resetRoutesForTests();
    resetRouteCacheForTests();
    const res = await reconcileOnStartup({ isAlive: async () => false });
    expect(res.orphanedPreviews.some((o) => o.versionId === v)).toBe(true);
    // The route still resolves via the DB fallback (outage visible, not silent).
    expect(route("org-rc-crash.localhost")?.version).toBe(v);
  });
});

describe("partial release dirs and interrupted publishes", () => {
  test("stray dir removed, versioned dir kept, failed-build marker removed", async () => {
    const releasesRoot = join(process.env.BUILDER_DATA_DIR as string, "releases");
    const maxRow = getDb().prepare("SELECT COALESCE(MAX(id), 0) AS m FROM preview_versions").get() as {
      m: number;
    };
    const stray = join(releasesRoot, String(maxRow.m + 5000));
    mkdirSync(stray, { recursive: true });
    writeFileSync(join(stray, "api"), "stray", "utf8");
    const v = seedVersion("rc-sweep");
    const kept = releaseDirFor(v);
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, "api"), "good", "utf8");
    const vm = seedVersion("rc-sweep-marker");
    const marked = releaseDirFor(vm);
    mkdirSync(marked, { recursive: true });
    writeFileSync(join(marked, ".build-failed"), "next build failed", "utf8");
    const res = await reconcileOnStartup({ isAlive: async () => true });
    expect(res.partialDirs).toContain(stray);
    expect(res.partialDirs).toContain(marked);
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(marked)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  test("interrupted publish (built, never flipped) is flagged, never auto-flipped", async () => {
    const v = seedVersion("rc-interrupted");
    const dir = releaseDirFor(v);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "api"), "built", "utf8");
    const res = await reconcileOnStartup({ isAlive: async () => true });
    expect(res.interrupted.some((i) => i.versionId === v)).toBe(true);
    // No auto-flip: the version stays inactive for the operator.
    const row = getDb().prepare("SELECT is_active FROM preview_versions WHERE id = ?").get(v) as {
      is_active: number;
    };
    expect(row.is_active).toBe(0);
  });
});

describe("rollback after a failed release", () => {
  test("flipping is_active back restores the prior release (single active)", async () => {
    const v1 = seedVersion("rc-rollback", "a".repeat(40));
    await publishVersion(v1, okDeps());
    const v2 = seedVersion("rc-rollback", "b".repeat(40));
    await publishVersion(v2, okDeps());
    expect(activeVersionId(envIdFor("rc-rollback"))).toBe(v2);
    // Rollback: restore the pre-flip pointer (what rollbackProduction does
    // after restoring the snapshot and restarting the prior procs).
    const db = getDb();
    const tx = db.transaction(() => {
      db.prepare("UPDATE preview_versions SET is_active = 0 WHERE id = ?").run(v2);
      db.prepare("UPDATE preview_versions SET is_active = 1 WHERE id = ?").run(v1);
    });
    tx();
    expect(activeVersionId(envIdFor("rc-rollback"))).toBe(v1);
    const actives = db
      .prepare("SELECT COUNT(*) AS n FROM preview_versions WHERE environment_id = ? AND is_active = 1")
      .get(envIdFor("rc-rollback")) as { n: number };
    expect(actives.n).toBe(1);
  });
});

describe("stale mirror fetch locks", () => {
  test("stale lock broken, fresh lock kept", async () => {
    const lockDir = join(process.env.BUILDER_DATA_DIR as string, "mirror.fetch.lock");
    rmSync(lockDir, { recursive: true, force: true });
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "pid"), `999999:${Date.now() - 10 * 60_000}`, "utf8");
    const stale = await reconcileOnStartup({ isAlive: async () => true });
    expect(stale.staleLocks).toContain(lockDir);
    expect(existsSync(lockDir)).toBe(false);
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "pid"), `${process.pid}:${Date.now()}`, "utf8");
    const fresh = await reconcileOnStartup({ isAlive: async () => true });
    expect(fresh.staleLocks).toHaveLength(0);
    expect(existsSync(lockDir)).toBe(true);
    rmSync(lockDir, { recursive: true, force: true });
  });
});

describe("stranded running iterations pause on boot", () => {
  test("running iteration becomes paused with a restart note; other statuses untouched", async () => {
    const running = seedIterationRow("rc-iter-running", "running", "agent failed: boom");
    const completed = seedIterationRow("rc-iter-completed", "completed");
    const escalated = seedIterationRow("rc-iter-escalated", "escalated");
    const paused = seedIterationRow("rc-iter-paused", "paused", "capture failed: x");
    const queued = seedIterationRow("rc-iter-queued", "queued");

    const res = await reconcileOnStartup({ isAlive: async () => true });

    expect(res.iterationsPaused).toContain(running);
    expect(transitionIteration).toHaveBeenCalledWith(running, "paused", expect.objectContaining({ error: expect.stringContaining("builder restart") }));
    expect(iterationRow(running).status).toBe("paused");
    expect(iterationRow(running).error).toContain("agent failed: boom");
    expect(iterationRow(running).error).toMatch(/builder restart/);
    expect(iterationRow(completed).status).toBe("completed");
    expect(iterationRow(escalated).status).toBe("escalated");
    expect(iterationRow(paused).status).toBe("paused");
    expect(iterationRow(paused).error).toBe("capture failed: x");
    expect(iterationRow(queued).status).toBe("queued");

    // Idempotent: nothing left running to pause on a second boot.
    const second = await reconcileOnStartup({ isAlive: async () => true });
    expect(second.iterationsPaused).not.toContain(running);
  });

  test("dry-run reports stranded iterations without mutating them", async () => {
    const running = seedIterationRow("rc-iter-dry", "running");

    const dry = await reconcileOnStartup({ dryRun: true, isAlive: async () => true });

    expect(dry.iterationsPaused).toContain(running);
    expect(transitionIteration).not.toHaveBeenCalled();
    expect(iterationRow(running).status).toBe("running");
  });
});


describe("stale stage reconciliation on boot", () => {
  test("paused stranded iteration closes all open stages, preserving artifacts and original errors", async () => {
    const iter = seedIterationRow("rc-stage-stranded", "running", "iteration failed earlier");
    const openWithError = seedStage(iter, 1, "implement", "running", {
      artifact: { commitSha: "abc123", note: "work in progress" },
      error: "agent timeout: partial output",
    });
    const openNoError = seedStage(iter, 0, "implement", "running");
    const passed = seedStage(iter, 0, "plan", "passed", {
      artifact: { objective: "ship" },
      finishedAt: "2026-01-01T00:00:01.000Z",
    });
    const failed = seedStage(iter, 0, "gates", "failed", {
      error: "gates failed",
      finishedAt: "2026-01-01T00:00:02.000Z",
    });

    const res = await reconcileOnStartup({ isAlive: async () => true });

    expect(res.iterationsPaused).toContain(iter);
    expect(res.stagesClosed).toEqual(expect.arrayContaining([openWithError, openNoError]));
    expect(stageRow(openWithError)).toMatchObject({
      status: "failed",
      artifact_json: JSON.stringify({ commitSha: "abc123", note: "work in progress" }),
    });
    expect(stageRow(openWithError).finished_at).not.toBeNull();
    expect(stageRow(openWithError).error).toContain("agent timeout: partial output");
    expect(stageRow(openWithError).error).toMatch(/builder restart/);
    expect(stageRow(openNoError).status).toBe("failed");
    expect(stageRow(openNoError).finished_at).not.toBeNull();
    expect(stageRow(openNoError).error).toMatch(/builder restart/);
    // Terminal stages untouched.
    expect(stageRow(passed)).toMatchObject({
      status: "passed",
      error: null,
      finished_at: "2026-01-01T00:00:01.000Z",
    });
    expect(stageRow(failed)).toMatchObject({
      status: "failed",
      error: "gates failed",
      finished_at: "2026-01-01T00:00:02.000Z",
    });
    expect(iterationRow(iter).status).toBe("paused");
  });

  test("legacy paused iteration with an open stage is reconciled without rewriting the iteration row", async () => {
    const iter = seedIterationRow("rc-stage-legacy-paused", "paused", "already paused");
    const open = seedStage(iter, 0, "implement", "running", {
      artifact: { commitSha: "legacy" },
      error: "old error",
    });

    const res = await reconcileOnStartup({ isAlive: async () => true });

    expect(res.stagesClosed).toContain(open);
    expect(iterationRow(iter)).toEqual({ status: "paused", error: "already paused" });
    expect(stageRow(open).status).toBe("failed");
    expect(stageRow(open).finished_at).not.toBeNull();
    expect(stageRow(open).artifact_json).toBe(JSON.stringify({ commitSha: "legacy" }));
    expect(stageRow(open).error).toContain("old error");
    expect(stageRow(open).error).toMatch(/builder recovery/);
  });

  test("completed and unrelated iterations stay untouched", async () => {
    const completed = seedIterationRow("rc-stage-completed", "completed", null);
    const completedStage = seedStage(completed, 0, "promote", "passed", {
      artifact: { versionId: 7 },
      finishedAt: "2026-01-01T00:00:05.000Z",
    });
    const queued = seedIterationRow("rc-stage-queued", "queued", null);
    const legacyFailed = seedIterationRow("rc-stage-failed", "failed", "prior failure");
    const failedStage = seedStage(legacyFailed, 0, "implement", "failed", {
      error: "prior stage failure",
      finishedAt: "2026-01-01T00:00:06.000Z",
    });

    const res = await reconcileOnStartup({ isAlive: async () => true });

    expect(res.iterationsPaused).not.toContain(completed);
    expect(res.iterationsPaused).not.toContain(queued);
    expect(res.stagesClosed).not.toContain(completedStage);
    expect(res.stagesClosed).not.toContain(failedStage);
    expect(iterationRow(completed)).toEqual({ status: "completed", error: null });
    expect(iterationRow(queued)).toEqual({ status: "queued", error: null });
    expect(iterationRow(legacyFailed)).toEqual({ status: "failed", error: "prior failure" });
    expect(stageRow(completedStage)).toMatchObject({
      status: "passed",
      error: null,
      finished_at: "2026-01-01T00:00:05.000Z",
    });
    expect(stageRow(failedStage)).toMatchObject({
      status: "failed",
      error: "prior stage failure",
      finished_at: "2026-01-01T00:00:06.000Z",
    });
  });

  test("dry-run reports open stages without mutating, and live recovery is idempotent", async () => {
    const iter = seedIterationRow("rc-stage-dry", "running", null);
    const open = seedStage(iter, 0, "implement", "running", {
      artifact: { commitSha: "dry" },
      error: "still working",
    });
    const before = stageRow(open);

    const dry = await reconcileOnStartup({ dryRun: true, isAlive: async () => true });
    expect(dry.iterationsPaused).toContain(iter);
    expect(dry.stagesClosed).toContain(open);
    expect(stageRow(open)).toEqual(before);
    expect(iterationRow(iter).status).toBe("running");

    const first = await reconcileOnStartup({ isAlive: async () => true });
    expect(first.stagesClosed).toContain(open);
    const closed = stageRow(open);
    expect(closed.status).toBe("failed");
    expect(closed.finished_at).not.toBeNull();
    expect(closed.error).toContain("still working");
    expect(closed.artifact_json).toBe(JSON.stringify({ commitSha: "dry" }));

    const second = await reconcileOnStartup({ isAlive: async () => true });
    expect(second.stagesClosed).toHaveLength(0);
    expect(second.iterationsPaused).not.toContain(iter);
    expect(stageRow(open)).toEqual(closed);
  });
});
