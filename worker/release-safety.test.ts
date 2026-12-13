import { describe, expect, test, beforeAll, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { findFreePort, isPortFree, spawnPreviewProc } from "../lib/process";
import { frontendDirFor, lockfileHash, sharedDepsDirFor } from "../lib/deps";
import { recordVersion } from "./validate";
import { __resetPublishForTests, publishVersion, type PublishDeps } from "./publish";
import { resetRoutesForTests } from "./proxy";
import {
  approveVersion,
  defaultRestoreDb,
  defaultSnapshotDb,
  defaultSpawnProd,
  prodSpawnPlan,
  prodStatus,
  recordProdPid,
  releaseToProduction,
  rollbackProduction,
  stopOrphanedProdProcs,
  __resetReleaseForTests,
  type ProdSpawnOpts,
  type ReleaseDeps,
} from "./release";

// Isolated sqlite root so the release-safety suite never touches the
// developer checkout's data/ dir (same pattern as tasks 6/9/10).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-release-safety-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-release-safety-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
  __resetPublishForTests();
  __resetReleaseForTests();
  resetRoutesForTests();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

function seedVersion(slug: string, sha: string, ok = true): number {
  return recordVersion({
    slug,
    commitSha: sha,
    result: { ok, checks: [], buildLog: "" },
  });
}

function okReleaseDeps(overrides: Partial<ReleaseDeps> = {}): ReleaseDeps {
  return {
    cleanCheckout: async (sha) => join(tmpdir(), `prod-checkout-${sha.slice(0, 12)}`),
    buildRelease: async (_worktree, versionId) => join("prod-releases", String(versionId)),
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    provisionProdDb: async (slug) => ({ dbName: `bop_prod_${slug.replace(/-/g, "_")}` }),
    runMigrationsForward: async () => {},
    snapshotDb: async (_db, slug) => join(tmpdir(), `snap-${slug}.dump`),
    restoreDb: async () => {},
    spawnProd: async () => ({ stop: async () => {} }),
    findPorts: async () => ({ apiPort: 4210, webPort: 4220 }),
    checkPortsFree: async () => {},
    waitReady: async () => {},
    ...overrides,
  };
}

function okPublishDeps(overrides: Partial<PublishDeps> = {}): PublishDeps {
  return {
    buildRelease: async (_worktree, versionId) => join("releases", String(versionId)),
    findPorts: async () => ({ apiPort: 4310, webPort: 5310 }),
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    // I-1: fake worktrees are not git repos — report HEAD == recorded SHA, clean tree.
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
    ...overrides,
  };
}

describe("release safety: approval gate", () => {
  test("missing approval refuses with approval_required", async () => {
    const v = seedVersion("gate-missing", SHA_A);
    await expect(releaseToProduction(v, okReleaseDeps())).rejects.toThrow(/approval_required/);
  });

  test("stale approval for a different SHA refuses with approval_sha_mismatch", async () => {
    const v = seedVersion("gate-stale", SHA_A);
    const head = () => SHA_A;
    await approveVersion(v, { getBranchHead: head });
    // The version row moves (e.g. a re-record at a new SHA) while the
    // approval still freezes the old SHA: the release-time exact-match
    // compare must refuse, even though the branch HEAD still matches.
    getDb().prepare("UPDATE preview_versions SET commit_sha = ? WHERE id = ?").run(SHA_B, v);
    await expect(
      releaseToProduction(v, okReleaseDeps({ getBranchHead: head }))
    ).rejects.toThrow(/approval_sha_mismatch/);
  });

  test("hand-inserted approval row with NULL frozen SHA cannot bypass the gate", async () => {
    const v = seedVersion("gate-null", SHA_A);
    const org = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get("gate-null") as {
      id: number;
    };
    getDb()
      .prepare(
        "INSERT INTO customer_approvals (organization_id, version_id, status, valid, frozen_commit_sha, frozen_artifact_digest) VALUES (?, ?, 'approved', 1, NULL, NULL)"
      )
      .run(org.id, v);
    await expect(
      releaseToProduction(v, okReleaseDeps({ getBranchHead: () => SHA_A }))
    ).rejects.toThrow(/approval_sha_mismatch/);
  });

  test("non-approved status rows are invisible to the gate", async () => {
    const v = seedVersion("gate-status", SHA_A);
    const org = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get("gate-status") as {
      id: number;
    };
    getDb()
      .prepare(
        "INSERT INTO customer_approvals (organization_id, version_id, status, valid, frozen_commit_sha, frozen_artifact_digest) VALUES (?, ?, 'pending', 1, ?, ?)"
      )
      .run(org.id, v, SHA_A, "digest");
    await expect(
      releaseToProduction(v, okReleaseDeps({ getBranchHead: () => SHA_A }))
    ).rejects.toThrow(/approval_required/);
  });
});

describe("release safety: validation gate", () => {
  test("release refuses a version whose recorded validation is not ok", async () => {
    const v = seedVersion("gate-valrel", SHA_A, false);
    await expect(
      releaseToProduction(v, okReleaseDeps({ getBranchHead: () => SHA_A }))
    ).rejects.toThrow(/validation_not_ok/);
  });

  test("publish refuses a version whose recorded validation is not ok", async () => {
    const v = seedVersion("gate-valpub", SHA_A, false);
    await expect(publishVersion(v, okPublishDeps())).rejects.toThrow(/validation_not_ok/);
  });

  test("legacy rows without a recorded result fail open with a logged warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const vRel = seedVersion("gate-legacy-rel", SHA_A);
      getDb().prepare("UPDATE preview_versions SET validation_result = NULL WHERE id = ?").run(vRel);
      await approveVersion(vRel, { getBranchHead: () => SHA_A });
      const res = await releaseToProduction(vRel, okReleaseDeps({ getBranchHead: () => SHA_A }));
      expect(res.releaseId).toBeGreaterThan(0);
      expect((await prodStatus("gate-legacy-rel")).version).toBe(vRel);

      const vPub = seedVersion("gate-legacy-pub", SHA_A);
      getDb().prepare("UPDATE preview_versions SET validation_result = NULL WHERE id = ?").run(vPub);
      const pub = await publishVersion(vPub, okPublishDeps());
      expect(pub.apiPort).toBe(4310);

      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]?.[0] ?? "")).toMatch(/grandfather/i);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("release safety: frozen rebuild", () => {
  test("production builds from a clean checkout of the frozen SHA, never the live worktree", async () => {
    const v = seedVersion("gate-frozen", SHA_A);
    const head = () => SHA_A;
    await approveVersion(v, { getBranchHead: head });
    const orgWorktree = join(tmpdir(), "wt-live-gate-frozen");
    const sentinel = join(tmpdir(), "prod-checkout-sentinel");
    const checkedShas: string[] = [];
    let builtFrom: string | null = null;
    await releaseToProduction(
      v,
      okReleaseDeps({
        getBranchHead: head,
        worktreeFor: () => orgWorktree,
        cleanCheckout: async (sha) => {
          checkedShas.push(sha);
          return sentinel;
        },
        buildRelease: async (wt, vid) => {
          builtFrom = wt;
          return join("prod-releases", String(vid));
        },
      })
    );
    // The frozen SHA is checked out pristine, and the build runs in that
    // checkout — not in the live org worktree.
    expect(checkedShas).toEqual([SHA_A]);
    expect(builtFrom).toBe(sentinel);
    expect(builtFrom).not.toBe(orgWorktree);
  });
});

describe("release safety: pre-release guards", () => {
  test("taken target ports refuse before anything spawns", async () => {
    const v = seedVersion("gate-ports", SHA_A);
    const head = () => SHA_A;
    await approveVersion(v, { getBranchHead: head });
    let spawned = 0;
    await expect(
      releaseToProduction(
        v,
        okReleaseDeps({
          getBranchHead: head,
          spawnProd: async () => {
            spawned += 1;
            return { stop: async () => {} };
          },
          checkPortsFree: async () => {
            throw new Error("api port 4210 is already bound (ports_not_free)");
          },
        })
      )
    ).rejects.toThrow(/ports_not_free/);
    expect(spawned).toBe(0);
    expect((await prodStatus("gate-ports")).version).toBeNull();
  });

  test("missing pre-flip snapshot refuses with snapshot_missing", async () => {
    const v = seedVersion("gate-snap", SHA_A);
    const head = () => SHA_A;
    await approveVersion(v, { getBranchHead: head });
    await expect(
      releaseToProduction(
        v,
        okReleaseDeps({ getBranchHead: head, snapshotDb: async () => "" })
      )
    ).rejects.toThrow(/snapshot_missing/);
    expect((await prodStatus("gate-snap")).version).toBeNull();
  });

  test("failed readyz leaves the prior release active (no half-flipped state)", async () => {
    const v1 = seedVersion("gate-readyz", SHA_A);
    const h1 = () => SHA_A;
    await approveVersion(v1, { getBranchHead: h1 });
    await releaseToProduction(v1, okReleaseDeps({ getBranchHead: h1 }));
    expect((await prodStatus("gate-readyz")).version).toBe(v1);

    const v2 = seedVersion("gate-readyz", SHA_B);
    const h2 = () => SHA_B;
    await approveVersion(v2, { getBranchHead: h2 });
    let stops = 0;
    await expect(
      releaseToProduction(
        v2,
        okReleaseDeps({
          getBranchHead: h2,
          spawnProd: async () => ({
            stop: async () => {
              stops += 1;
            },
          }),
          waitReady: async () => {
            throw new Error("readyz never passed");
          },
        })
      )
    ).rejects.toThrow(/readyz/);
    // Attempt procs reaped, prior release untouched and still active.
    expect(stops).toBe(3);
    expect((await prodStatus("gate-readyz")).version).toBe(v1);
    const active = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM production_releases r JOIN organizations o ON o.id = r.organization_id
         WHERE o.slug = 'gate-readyz' AND r.status = 'active'`
      )
      .get() as { n: number };
    expect(active.n).toBe(1);
  });
});

describe("production spawn wiring (demo gap)", () => {
  const baseOpts = (): ProdSpawnOpts => ({
    releaseDir: join("prod-releases", "7"),
    checkoutDir: join(tmpdir(), "checkout-7"),
    apiPort: 4210,
    webPort: 4220,
    env: { PATH: "/usr/bin" } as unknown as NodeJS.ProcessEnv,
  });

  test("api plan spawns the compiled binary from the frozen checkout", () => {
    const opts = baseOpts();
    const plan = prodSpawnPlan("api", opts);
    expect(plan).not.toBeNull();
    expect(plan?.cmd).toBe(join(opts.releaseDir, "api"));
    expect(plan?.args).toEqual([]);
    expect(plan?.cwd).toBe(opts.checkoutDir);
    expect(plan?.env.PORT).toBe("4210");
  });

  test("web plan runs next start in the staged bundle with the web port", () => {
    const opts = baseOpts();
    const plan = prodSpawnPlan("web", opts);
    expect(plan).not.toBeNull();
    expect(plan?.cmd).toBe("next");
    expect(plan?.args).toEqual(["start", "-p", "4220"]);
    expect(plan?.cwd).toBe(join(opts.releaseDir, "web"));
    expect(plan?.env.PORT).toBe("4220");
  });

  test("web plan resolves the org's pinned Next from the shared store", () => {
    const checkout = join(tmpdir(), `checkout-path-${process.pid}`);
    const frontend = frontendDirFor(checkout);
    mkdirSync(frontend, { recursive: true });
    writeFileSync(join(frontend, "package.json"), JSON.stringify({ name: "x" }));
    writeFileSync(join(frontend, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
    try {
      const plan = prodSpawnPlan("web", { ...baseOpts(), checkoutDir: checkout });
      const expectedBin = join(sharedDepsDirFor(lockfileHash(frontend)), "node_modules", ".bin");
      expect(plan?.env.PATH?.startsWith(`${expectedBin}${delimiter}`)).toBe(true);
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  test("worker kind has no live daemon: plan is null and spawn is a no-op stoppable", async () => {
    expect(prodSpawnPlan("worker", baseOpts())).toBeNull();
    const proc = await defaultSpawnProd("worker", baseOpts());
    await expect(Promise.resolve(proc.stop())).resolves.toBeUndefined();
  });

  test("runMigrationsForward receives the slug + frozen checkout dir", async () => {
    const v = seedVersion("gate-mig", SHA_A);
    const head = () => SHA_A;
    await approveVersion(v, { getBranchHead: head });
    const sentinel = join(tmpdir(), "checkout-mig-sentinel");
    const seen: { dbName: string; slug: string; checkoutDir: string }[] = [];
    await releaseToProduction(
      v,
      okReleaseDeps({
        getBranchHead: head,
        cleanCheckout: async () => sentinel,
        runMigrationsForward: async (dbName, mopts) => {
          seen.push({ dbName, slug: mopts.slug, checkoutDir: mopts.checkoutDir });
        },
      })
    );
    expect(seen).toEqual([
      { dbName: "bop_prod_gate_mig", slug: "gate-mig", checkoutDir: sentinel },
    ]);
  });
});
describe("pg snapshot streaming via docker fallback (review I2)", () => {
  const MARKER = "FAKE-DUMP-MARKER";
  const FILLER = 100_000;
  let stubDir: string;
  let savedPath: string | undefined;
  let capture: string;

  // Fake `docker` on PATH: parses `exec -i -e K=V ... <container> <tool> …`
  // and emulates pg_dump (marker+filler on stdout) / pg_restore (stdin to
  // $FAKE_RESTORE_CAPTURE). PATH is restricted to the stub dir so the host
  // tools are "absent" and the docker fallback is always taken.
  function installFakeDocker(fail: boolean): void {
    stubDir = mkdtempSync(join(tmpdir(), "veyra-fake-docker-"));
    capture = join(stubDir, "restored.bin");
    const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "exec") { console.error("fake docker: only exec supported"); process.exit(9); }
let i = 1;
while (i < args.length) {
  if (args[i] === "-i") { i += 1; continue; }
  if (args[i] === "-e") { i += 2; continue; }
  break;
}
const tool = args[i + 1];
if (process.env.FAKE_TOOL_FAIL === "1") { console.error("fake tool failure"); process.exit(3); }
if (tool === "pg_dump") {
  process.stdout.write(${JSON.stringify(MARKER)} + "x".repeat(${FILLER}));
} else if (tool === "pg_restore") {
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", () => fs.writeFileSync(process.env.FAKE_RESTORE_CAPTURE, Buffer.concat(chunks)));
} else {
  console.error("fake docker: unknown tool " + tool);
  process.exit(9);
}
void ${fail ? '"1"' : '""'};
`;
    writeFileSync(join(stubDir, "docker"), script);
    chmodSync(join(stubDir, "docker"), 0o755);
    savedPath = process.env.PATH;
    process.env.PATH = stubDir;
    process.env.FAKE_RESTORE_CAPTURE = capture;
    if (fail) process.env.FAKE_TOOL_FAIL = "1";
    else delete process.env.FAKE_TOOL_FAIL;
  }

  function teardownFakeDocker(): void {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    delete process.env.FAKE_TOOL_FAIL;
    delete process.env.FAKE_RESTORE_CAPTURE;
    rmSync(stubDir, { recursive: true, force: true });
  }

  test("snapshot: dump streams to a complete durable file before resolving", async () => {
    installFakeDocker(false);
    try {
      const path = await defaultSnapshotDb("bop_prod_fake", "fake-org");
      const body = readFileSync(path);
      expect(body.length).toBe(MARKER.length + FILLER);
      expect(body.subarray(0, MARKER.length).toString()).toBe(MARKER);
      expect(body.subarray(-1).toString()).toBe("x");
    } finally {
      teardownFakeDocker();
    }
  });

  test("restore: snapshot bytes stream through stdin intact", async () => {
    installFakeDocker(false);
    try {
      const dumpPath = join(stubDir, "in.dump");
      writeFileSync(dumpPath, `${MARKER}-restore-payload`);
      await defaultRestoreDb("bop_prod_fake", dumpPath);
      expect(readFileSync(capture, "utf8")).toBe(`${MARKER}-restore-payload`);
    } finally {
      teardownFakeDocker();
    }
  });

  test("tool failure rejects (no silent pass, exit code surfaced)", async () => {
    installFakeDocker(true);
    try {
      await expect(defaultSnapshotDb("bop_prod_fake", "fake-org")).rejects.toThrow(/exited 3/);
    } finally {
      teardownFakeDocker();
    }
  });
});

describe("release safety: pre-flip re-check (TOCTOU)", () => {
  test("approval revoked mid-build fails the release at the flip, prior release stays active", async () => {
    const v1 = seedVersion("gate-toctou", SHA_A);
    const h1 = () => SHA_A;
    await approveVersion(v1, { getBranchHead: h1 });
    await releaseToProduction(v1, okReleaseDeps({ getBranchHead: h1 }));
    expect((await prodStatus("gate-toctou")).version).toBe(v1);

    const v2 = seedVersion("gate-toctou", SHA_B);
    const h2 = () => SHA_B;
    await approveVersion(v2, { getBranchHead: h2 });
    let stopped = 0;
    await expect(
      releaseToProduction(
        v2,
        okReleaseDeps({
          getBranchHead: h2,
          buildRelease: async (_wt, vid) => {
            // Revocation lands mid-build, AFTER the up-front gates passed:
            // only the pre-flip re-check can catch it.
            getDb().prepare("UPDATE customer_approvals SET valid = 0 WHERE version_id = ?").run(v2);
            return join("prod-releases", String(vid));
          },
          spawnProd: async () => ({
            stop: async () => {
              stopped += 1;
            },
          }),
        })
      )
    ).rejects.toThrow(/approval_required/);
    // The attempt's procs were reaped and the pointer never flipped.
    expect(stopped).toBe(3);
    expect((await prodStatus("gate-toctou")).version).toBe(v1);
    const active = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM production_releases r JOIN organizations o ON o.id = r.organization_id
         WHERE o.slug = 'gate-toctou' AND r.status = 'active'`
      )
      .get() as { n: number };
    expect(active.n).toBe(1);
  });
});

describe("release safety: strict grandfather", () => {
  test("empty-string validation result is legacy absence (warn + allow)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const v = seedVersion("gate-empty", SHA_A);
      getDb().prepare("UPDATE preview_versions SET validation_result = '' WHERE id = ?").run(v);
      await approveVersion(v, { getBranchHead: () => SHA_A });
      const res = await releaseToProduction(v, okReleaseDeps({ getBranchHead: () => SHA_A }));
      expect(res.releaseId).toBeGreaterThan(0);
      expect((await prodStatus("gate-empty")).version).toBe(v);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("present-but-unparseable validation result fails closed (release + publish)", async () => {
    const vRel = seedVersion("gate-corrupt-rel", SHA_A);
    getDb().prepare("UPDATE preview_versions SET validation_result = ? WHERE id = ?").run("not-json{{{", vRel);
    await expect(
      releaseToProduction(vRel, okReleaseDeps({ getBranchHead: () => SHA_A }))
    ).rejects.toThrow(/validation_not_ok/);

    const vPub = seedVersion("gate-corrupt-pub", SHA_A);
    getDb()
      .prepare("UPDATE preview_versions SET validation_result = ? WHERE id = ?")
      .run(JSON.stringify({ ok: "yes-ish", checks: [] }), vPub);
    await expect(publishVersion(vPub, okPublishDeps())).rejects.toThrow(/validation_not_ok/);
  });
});

describe("release safety: rollback retry", () => {
  test("retry after a failed rollback recovers to a consistent state", async () => {
    const v1 = seedVersion("gate-rbretry", SHA_A);
    const h1 = () => SHA_A;
    await approveVersion(v1, { getBranchHead: h1 });
    await releaseToProduction(v1, okReleaseDeps({ getBranchHead: h1 }));
    const v2 = seedVersion("gate-rbretry", SHA_B);
    const h2 = () => SHA_B;
    await approveVersion(v2, { getBranchHead: h2 });
    await releaseToProduction(v2, okReleaseDeps({ getBranchHead: h2 }));
    expect((await prodStatus("gate-rbretry")).version).toBe(v2);

    let restores = 0;
    let readyCalls = 0;
    const flaky = okReleaseDeps({
      restoreDb: async () => {
        restores += 1;
      },
      waitReady: async () => {
        readyCalls += 1;
        if (readyCalls === 1) throw new Error("readyz flaked on first attempt");
      },
    });
    // First attempt: restore ran, then readyz failed — pointer untouched,
    // DB restored but still named by the bad release (documented skew).
    await expect(rollbackProduction("gate-rbretry", flaky)).rejects.toThrow(/flaked/);
    expect(restores).toBe(1);
    expect((await prodStatus("gate-rbretry")).version).toBe(v2);

    // Retry: same row, same snapshot — restore is idempotent, the walk
    // completes, and the stack lands consistent.
    const out = await rollbackProduction("gate-rbretry", flaky);
    expect(out.version).toBe(v1);
    expect(restores).toBe(2);
    expect((await prodStatus("gate-rbretry")).version).toBe(v1);
    const statuses = getDb()
      .prepare(
        `SELECT r.version_id AS v, r.status AS s FROM production_releases r
         JOIN organizations o ON o.id = r.organization_id WHERE o.slug = 'gate-rbretry' ORDER BY r.id`
      )
      .all() as { v: number; s: string }[];
    expect(statuses).toEqual([
      { v: v1, s: "active" },
      { v: v2, s: "superseded" },
    ]);
  });
});
describe("orphan prod proc reconcile (review I3)", () => {
  // Real bound-port sleeper (node net server via spawnPreviewProc).
  async function boundSleeper(port: number) {
    const proc = spawnPreviewProc({
      cmd: process.execPath,
      args: ["-e", `require("node:net").createServer().listen(${port}, "127.0.0.1")`],
      cwd: tmpdir(),
      env: process.env,
    });
    const deadline = Date.now() + 10_000;
    while ((await isPortFree(port)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!proc.alive) throw new Error(`sleeper on ${port} died before binding`);
    return proc;
  }

  test("pidfile-known orphan bound to the port is stopped and the port freed", async () => {
    const apiPort = await findFreePort(19_000 + (process.pid % 500));
    const webPort = apiPort + 1;
    const proc = await boundSleeper(apiPort);
    try {
      expect(proc.pid).toBeGreaterThan(0);
      recordProdPid({ apiPort, webPort }, "api", proc.pid as number, [String(apiPort)]);
      const stopped = await stopOrphanedProdProcs({ apiPort, webPort });
      expect(stopped).toEqual([proc.pid]);
      expect(await isPortFree(apiPort)).toBe(true);
      expect(proc.alive).toBe(false);
    } finally {
      await proc.stop();
    }
  }, 20_000);

  test("cmdline mismatch: unknown binder is never killed", async () => {
    const apiPort = await findFreePort(19_500 + (process.pid % 500));
    const webPort = apiPort + 1;
    const proc = await boundSleeper(apiPort);
    try {
      recordProdPid({ apiPort, webPort }, "api", proc.pid as number, ["no-such-substring-xyz"]);
      const stopped = await stopOrphanedProdProcs({ apiPort, webPort });
      expect(stopped).toEqual([]);
      expect(proc.alive).toBe(true);
    } finally {
      await proc.stop();
    }
  }, 20_000);

  test("rollback refuses on taken retained ports BEFORE any DB restore", async () => {
    const v1 = seedVersion("gate-rbports", SHA_A);
    const h1 = () => SHA_A;
    await approveVersion(v1, { getBranchHead: h1 });
    await releaseToProduction(v1, okReleaseDeps({ getBranchHead: h1 }));
    const v2 = seedVersion("gate-rbports", SHA_B);
    const h2 = () => SHA_B;
    await approveVersion(v2, { getBranchHead: h2 });
    await releaseToProduction(v2, okReleaseDeps({ getBranchHead: h2 }));
    let restores = 0;
    await expect(
      rollbackProduction(
        "gate-rbports",
        okReleaseDeps({
          checkPortsFree: async () => {
            throw new Error("api port 4210 is already bound (ports_not_free)");
          },
          restoreDb: async () => {
            restores += 1;
          },
        })
      )
    ).rejects.toThrow(/ports_not_free/);
    // The ports gate now precedes the restore: refusal untouched DB+pointer.
    expect(restores).toBe(0);
    expect((await prodStatus("gate-rbports")).version).toBe(v2);
  });
});

describe("release safety: rollback stack", () => {
  test("rollback restores the prior release and marks the bad release superseded", async () => {
    const v1 = seedVersion("gate-rb", SHA_A);
    const h1 = () => SHA_A;
    await approveVersion(v1, { getBranchHead: h1 });
    const restored: string[] = [];
    const base = okReleaseDeps({
      restoreDb: async (_db, snap) => {
        restored.push(snap);
      },
    });
    await releaseToProduction(v1, { ...base, getBranchHead: h1 });
    const v2 = seedVersion("gate-rb", SHA_B);
    const h2 = () => SHA_B;
    await approveVersion(v2, { getBranchHead: h2 });
    await releaseToProduction(v2, { ...base, getBranchHead: h2 });
    expect((await prodStatus("gate-rb")).version).toBe(v2);

    const out = await rollbackProduction("gate-rb", base);
    expect(out.version).toBe(v1);
    expect((await prodStatus("gate-rb")).version).toBe(v1);
    expect(restored.length).toBe(1);
    const statuses = getDb()
      .prepare(
        `SELECT r.version_id AS v, r.status AS s FROM production_releases r
         JOIN organizations o ON o.id = r.organization_id WHERE o.slug = 'gate-rb' ORDER BY r.id`
      )
      .all() as { v: number; s: string }[];
    expect(statuses).toEqual([
      { v: v1, s: "active" },
      { v: v2, s: "superseded" },
    ]);
  });

  test("rollback of a rollback walks the stack (three releases, two rollbacks)", async () => {
    const shas = [SHA_A, SHA_B, SHA_C];
    const versions: number[] = [];
    const builtFrom: string[] = [];
    const checkedOut: string[] = [];
    const depsFor = (sha: string): Partial<ReleaseDeps> => ({
      getBranchHead: () => sha,
      cleanCheckout: async (s) => {
        checkedOut.push(s);
        return join(tmpdir(), `prod-checkout-${s.slice(0, 8)}`);
      },
      buildRelease: async (wt, vid) => {
        builtFrom.push(wt);
        return join("prod-releases", String(vid));
      },
    });
    for (const sha of shas) {
      const v = seedVersion("gate-rb2", sha);
      versions.push(v);
      await approveVersion(v, { getBranchHead: () => sha });
      await releaseToProduction(v, okReleaseDeps(depsFor(sha)));
    }
    expect((await prodStatus("gate-rb2")).version).toBe(versions[2]);

    // First rollback walks v3 -> v2, rebuilding v2's frozen SHA.
    const r1 = await rollbackProduction("gate-rb2", okReleaseDeps(depsFor(SHA_B)));
    expect(r1.version).toBe(versions[1]);
    expect(checkedOut.at(-1)).toBe(SHA_B);
    expect((await prodStatus("gate-rb2")).version).toBe(versions[1]);

    // Rollback of the rollback walks v2 -> v1: a stack walk, not an undo slot.
    const r2 = await rollbackProduction("gate-rb2", okReleaseDeps(depsFor(SHA_A)));
    expect(r2.version).toBe(versions[0]);
    expect(checkedOut.at(-1)).toBe(SHA_A);
    expect((await prodStatus("gate-rb2")).version).toBe(versions[0]);
    expect(builtFrom.length).toBeGreaterThanOrEqual(5);
  });
});
