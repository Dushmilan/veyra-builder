import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { recordVersion } from "./validate";
import {
  approveVersion,
  approvalStatus,
  releaseToProduction,
  rollbackProduction,
  prodStatus,
  isBudgetExhausted,
  __resetReleaseForTests,
  type ReleaseDeps,
} from "./release";

// Isolated sqlite root so the task-10 suite never touches the developer
// checkout's data/ dir (same pattern as tasks 6-9).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task10-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task10-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
  __resetReleaseForTests();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function seedVersion(slug: string, sha: string, digest = `digest-${sha.slice(0, 8)}`): number {
  return recordVersion({
    slug,
    commitSha: sha,
    result: { ok: true, checks: [], buildLog: "" },
    artifactDigest: digest,
  });
}

/**
 * Mutable branch head: stands in for `git rev-parse HEAD` on the org
 * branch. `commitToWorktree` advances it, exactly like a real agent commit
 * would — the approval must notice.
 */
function headTracker(initial: string): {
  deps: ReleaseDeps;
  commitToWorktree: () => string;
  head: () => string;
} {
  let head = initial;
  let n = 0;
  return {
    head: () => head,
    commitToWorktree: () => {
      n += 1;
      head = String(n).repeat(40).slice(0, 40).replace(/./g, (c, i) => "0123456789abcdef"[(n + i) % 16]);
      return head;
    },
    deps: { getBranchHead: () => head },
  };
}

function okReleaseDeps(overrides: Partial<ReleaseDeps> = {}): ReleaseDeps {
  const snapshots: string[] = [];
  return {
    cleanCheckout: async (sha) => join(tmpdir(), `prod-checkout-${sha.slice(0, 12)}`),
    buildRelease: async (_worktree, versionId) => join("prod-releases", String(versionId)),
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    provisionProdDb: async (slug) => ({ dbName: `bop_prod_${slug.replace(/-/g, "_")}` }),
    runMigrationsForward: async () => {},
    snapshotDb: async (dbName, slug) => {
      const p = join(tmpdir(), `snap-${slug}-${snapshots.length}.dump`);
      snapshots.push(p);
      void dbName;
      return p;
    },
    restoreDb: async () => {},
    spawnProd: async () => ({ stop: async () => {} }),
    findPorts: async () => ({ apiPort: 4210, webPort: 4220 }),
    checkPortsFree: async () => {},
    waitReady: async () => {},
    ...overrides,
  };
}

describe("per-org release/rollback serialization (I-5)", () => {
  test("double release while one is in flight is refused with a clear error", async () => {
    const v = seedVersion("acme", SHA_A);
    const tracker = headTracker(SHA_A);
    await approveVersion(v, tracker.deps);
    let releaseBuild!: () => void;
    const buildGate = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    let buildsStarted = 0;
    const deps: ReleaseDeps = {
      ...okReleaseDeps({
        buildRelease: async (_wt, _vid) => {
          buildsStarted += 1;
          await buildGate;
          return join("prod-releases", String(_vid));
        },
      }),
      getBranchHead: tracker.deps.getBranchHead,
    };
    const first = releaseToProduction(v, deps);
    // Wait until the first release is parked inside its long build.
    await viWaitFor(() => buildsStarted === 1);
    try {
      await expect(releaseToProduction(v, deps)).rejects.toThrow(/already in progress/i);
      // Rollback racing the in-flight release refuses the same way.
      await expect(rollbackProduction("acme", deps)).rejects.toThrow(/already in progress/i);
    } finally {
      releaseBuild();
    }
    await first;
    expect((await prodStatus("acme")).version).toBe(v);
    // Lock released: a later release proceeds (and refuses nothing).
    const v2 = seedVersion("acme", SHA_B);
    const t2 = headTracker(SHA_B);
    await approveVersion(v2, t2.deps);
    await releaseToProduction(v2, { ...deps, getBranchHead: t2.deps.getBranchHead });
    expect((await prodStatus("acme")).version).toBe(v2);
  });
});

/** Poll a condition without vitest's expect-based waitFor (shape agnostic). */
async function viWaitFor(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("approval freeze + invalidation", () => {
  test("new commit invalidates approval", async () => {
    const v4 = seedVersion("acme", SHA_A);
    const tracker = headTracker(SHA_A);
    const a = await approveVersion(v4, tracker.deps);
    expect((await approvalStatus(a, tracker.deps)).valid).toBe(true);
    tracker.commitToWorktree();
    expect((await approvalStatus(a, tracker.deps)).valid).toBe(false);
  });

  test("approval freezes SHA + artifact digest", async () => {
    const v = seedVersion("acme", SHA_A, "digest-aaa");
    const tracker = headTracker(SHA_A);
    const a = await approveVersion(v, tracker.deps);
    const status = await approvalStatus(a, tracker.deps);
    expect(status.frozenSha).toBe(SHA_A);
    expect(status.frozenDigest).toBe("digest-aaa");
  });

  test("release without a valid approval is rejected", async () => {
    const v = seedVersion("acme", SHA_A);
    await expect(releaseToProduction(v, okReleaseDeps())).rejects.toThrow(/approv/i);
  });

  test("release after an invalidating commit is rejected at release time", async () => {
    const v = seedVersion("acme", SHA_A);
    const tracker = headTracker(SHA_A);
    await approveVersion(v, tracker.deps);
    tracker.commitToWorktree();
    await expect(
      releaseToProduction(v, { ...okReleaseDeps(), getBranchHead: tracker.deps.getBranchHead })
    ).rejects.toThrow(/invalid/i);
  });
});

describe("production release + rollback", () => {
  test("rollback restores dump + previous release", async () => {
    const v4 = seedVersion("acme", SHA_A);
    const v5 = seedVersion("acme", SHA_B);
    const restored: string[] = [];
    const deps = okReleaseDeps({
      restoreDb: async (_db, snap) => {
        restored.push(snap);
      },
    });
    const t4 = headTracker(SHA_A);
    const a4 = await approveVersion(v4, t4.deps);
    void a4;
    // Release v4 with its head tracker, then v5 with its own.
    await releaseToProduction(v4, { ...deps, getBranchHead: t4.deps.getBranchHead });
    const t5 = headTracker(SHA_B);
    await approveVersion(v5, t5.deps);
    await releaseToProduction(v5, { ...deps, getBranchHead: t5.deps.getBranchHead });
    expect((await prodStatus("acme")).version).toBe(v5);
    await rollbackProduction("acme", deps);
    expect((await prodStatus("acme")).version).toBe(v4);
    // The pre-flip pg_dump snapshot was restored, not a migrate-down.
    expect(restored.length).toBe(1);
  });

  test("release rebuilds from the frozen SHA and gates on readyz", async () => {
    const v = seedVersion("acme", SHA_A);
    const tracker = headTracker(SHA_A);
    await approveVersion(v, tracker.deps);
    let built = 0;
    let ready = 0;
    await releaseToProduction(v, {
      ...okReleaseDeps({
        buildRelease: async (_wt, _vid) => {
          built += 1;
          return join("prod-releases", String(_vid));
        },
        waitReady: async () => {
          ready += 1;
        },
      }),
      getBranchHead: tracker.deps.getBranchHead,
    });
    // Clean rebuild at release time (NOT byte-promotion of preview artifacts).
    expect(built).toBe(1);
    expect(ready).toBe(1);
    expect((await prodStatus("acme")).version).toBe(v);
  });

  test("budget exhaustion blocks release starts", async () => {
    const v = seedVersion("acme", SHA_A);
    const tracker = headTracker(SHA_A);
    await approveVersion(v, tracker.deps);
    await expect(
      releaseToProduction(v, {
        ...okReleaseDeps(),
        getBranchHead: tracker.deps.getBranchHead,
        budgetExhausted: () => true,
      })
    ).rejects.toThrow(/budget/i);
  });

  test("isBudgetExhausted reflects ledger vs budget", async () => {
    expect(isBudgetExhausted("fresh-org-xyz")).toBe(false);
    const db = getDb();
    const org = db
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get("budget-org", "budget-org") as { id: number };
    const project = db
      .prepare("INSERT INTO customization_projects (organization_id, name) VALUES (?, ?) RETURNING id")
      .get(org.id, "budget-org") as { id: number };
    const session = db
      .prepare("INSERT INTO customization_sessions (project_id, status, token_budget) VALUES (?, 'open', 100) RETURNING id")
      .get(project.id) as { id: number };
    db.prepare("INSERT INTO session_token_ledger (session_id, kind, input_tokens, output_tokens) VALUES (?, 'actual', 60, 50)").run(
      session.id
    );
    expect(isBudgetExhausted("budget-org")).toBe(true);
  });

  test("prod ports are allocated once: baked and bound ports match", async () => {
    const v = seedVersion("port-org", SHA_A);
    const tracker = headTracker(SHA_A);
    await approveVersion(v, tracker.deps);
    // A scanner that hands out a different pair per call: two scans would
    // bake API_URL for the first pair but bind the second.
    const issued = [
      { apiPort: 4310, webPort: 4320 },
      { apiPort: 4330, webPort: 4340 },
    ];
    let calls = 0;
    let baked: number | null = null;
    const res = await releaseToProduction(v, {
      ...okReleaseDeps(),
      getBranchHead: tracker.deps.getBranchHead,
      findPorts: async () => {
        const p = issued[Math.min(calls, issued.length - 1)];
        calls += 1;
        return p;
      },
      buildRelease: async (_wt, _vid, opts) => {
        baked = opts?.apiPort ?? null;
        return join("prod-releases", String(_vid));
      },
    });
    expect(calls).toBe(1);
    expect(baked).toBe(4310);
    expect(res.apiPort).toBe(4310);
    expect(res.webPort).toBe(4320);
  });

  test("rollback stops already-started procs when a later spawn fails", async () => {
    const v4 = seedVersion("leak-org", SHA_A);
    const v5 = seedVersion("leak-org", SHA_B);
    const t4 = headTracker(SHA_A);
    await approveVersion(v4, t4.deps);
    const base = okReleaseDeps({ getBranchHead: t4.deps.getBranchHead });
    await releaseToProduction(v4, base);
    const t5 = headTracker(SHA_B);
    await approveVersion(v5, t5.deps);
    await releaseToProduction(v5, { ...base, getBranchHead: t5.deps.getBranchHead });
    let apiStops = 0;
    await expect(
      rollbackProduction("leak-org", {
        ...base,
        spawnProd: async (kind) => {
          if (kind === "web") throw new Error("web spawn blew up");
          return {
            stop: async () => {
              apiStops += 1;
            },
          };
        },
      })
    ).rejects.toThrow(/blew up/);
    // The already-started api proc was reaped, not leaked.
    expect(apiStops).toBe(1);
    // The failed rollback flips nothing: v5 stays active.
    expect((await prodStatus("leak-org")).version).toBe(v5);
  });
});
