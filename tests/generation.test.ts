import { describe, expect, test, beforeAll, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { createOrganization } from "../lib/orgs";
import { submitFeedback } from "../lib/feedback";
import { generateInitialVersion, type GenerateDeps } from "../worker/generate";
import {
  listVersions,
  startIteration,
  waitForIteration,
  type IterationDeps,
} from "../worker/iterations";
import {
  approveVersion,
  approvalStatus,
  releaseToProduction,
  rollbackProduction,
  prodStatus,
  prodDbNameFor,
  __resetReleaseForTests,
  type ReleaseDeps,
} from "../worker/release";
import { __resetPublishForTests } from "../worker/publish";
import { resetRoutesForTests } from "../worker/proxy";
import { createOrgAction, resetPreviewAction } from "../app/orgs/actions";
import { GET } from "../app/api/orgs/[slug]/status/route";

// Isolated sqlite root so this suite never touches the developer
// checkout's data/ dir (same pattern as the other suites). No live
// Postgres: every external (provision/agent/validate/seed/publish,
// ports/procs/snapshots) is injected; the action tests only touch the
// control-plane SQLite DB.
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-generation-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-generation-${process.pid}`);

const DB_PATH = process.env.BUILDER_DB_PATH as string;
const DATA_DIR = process.env.BUILDER_DATA_DIR as string;

function wipeDb(): void {
  closeDb();
  rmSync(DB_PATH, { force: true });
  rmSync(`${DB_PATH}-wal`, { force: true });
  rmSync(`${DB_PATH}-shm`, { force: true });
  rmSync(DATA_DIR, { recursive: true, force: true });
  runMigrations();
  __resetPublishForTests();
  __resetReleaseForTests();
  resetRoutesForTests();
}

beforeAll(() => {
  wipeDb();
});

beforeEach(() => {
  wipeDb();
});

// Valid 40-hex SHAs: the real recordVersion guard (assertValidSha) rejects
// anything else, so the plan's "sha-v1" placeholders are spelled here as
// distinct hex SHAs with the same roles.
const SHA_V1 = "1".repeat(40);
const SHA_V2 = "2".repeat(40);
const SHA_V3 = "3".repeat(40);

const EMPTY_COUNTS = {
  users: 0,
  workspaces: 0,
  spaces: 0,
  folders: 0,
  lists: 0,
  tasks: 0,
  savedViews: 0,
  templates: 0,
  clients: 0,
  projects: 0,
  invoices: 0,
};

/** Flip is_active to versionId in the temp DB (stands in for the real publish flip). */
function flipActiveInDb(versionId: number, ports: { apiPort: number; webPort: number }): void {
  const db = getDb();
  const env = db
    .prepare("SELECT environment_id FROM preview_versions WHERE id = ?")
    .get(versionId) as { environment_id: number } | undefined;
  if (!env) throw new Error(`no such version ${versionId}`);
  db.prepare("UPDATE preview_versions SET is_active = 0 WHERE environment_id = ?").run(env.environment_id);
  // The real publish persists the flip-time ports on the version row, which
  // is what route()'s DB fallback reads — mirror that here.
  db.prepare("UPDATE preview_versions SET is_active = 1, api_port = ?, web_port = ? WHERE id = ?").run(
    ports.apiPort,
    ports.webPort,
    versionId
  );
}

function greenGenerateDeps({ head }: { head: string }): GenerateDeps & {
  validateCommit: ReturnType<typeof vi.fn>;
} {
  const validateCommit = vi.fn((_sha: string) => ({ ok: true, checks: [], buildLog: "all checks passed" }));
  return {
    assertAgentCredential: () => join(tmpdir(), "test-auth.json"),
    provisionOrg: async (slug: string) => ({ worktree: join(tmpdir(), `wt-gen-${slug}`) }),
    runAgent: async () => ({
      commitSha: head,
      sessionId: "ses_test",
      usage: { input: 1, output: 1, total: 2 },
      finalText: "ok",
      role: "implement",
    }),
    validateCommit,
    seedPreviewDb: async () => ({ orgId: "org", userId: "user", counts: EMPTY_COUNTS }),
    publishVersion: async (versionId: number) => {
      flipActiveInDb(versionId, { apiPort: 4901, webPort: 5901 });
      return { releaseDir: join("releases", String(versionId)), apiPort: 4901, webPort: 5901 };
    },
    isBudgetExhausted: (_slug: string) => false,
    reserveTokens: (_sessionId: number, _n: number) => 1,
    estimateTokens: (_prompt: string) => 100,
  };
}

function greenIterationDeps(sha: string): IterationDeps {
  return {
    runAgent: (async () => ({
      commitSha: sha,
      sessionId: "ses_accept",
      usage: { input: 10, output: 5, total: 15 },
      finalText: "ok",
      role: "implement",
    })) as IterationDeps["runAgent"],
    validateCommit: (_s: string) => ({ ok: true, checks: [], buildLog: "" }),
    publishVersion: (async (versionId: number) => {
      flipActiveInDb(versionId, { apiPort: 6901, webPort: 7901 });
      return {
        releaseDir: join("releases", String(versionId)),
        apiPort: 6901,
        webPort: 7901,
      };
    }) as IterationDeps["publishVersion"],
    captureScreenshot: async () => join(tmpdir(), "shot.png"),
    diffStat: () => "10\t2\tfrontend/app/pricing/page.tsx\n",
  };
}

function fakeReleaseDeps(overrides: Partial<ReleaseDeps> = {}): ReleaseDeps {
  return {
    cleanCheckout: async (sha) => join(tmpdir(), `prod-checkout-${sha.slice(0, 12)}`),
    buildRelease: async (_worktree, versionId) => join("prod-releases", String(versionId)),
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    provisionProdDb: async (slug) => ({ dbName: prodDbNameFor(slug) }),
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

describe("front door: create org → generate → iterate → approve → release → rollback", () => {
  test("create org → generate v1 → feedback → iterate → v2 → approve → release → rollback", async () => {
    const org = createOrganization({
      name: "Front Door",
      slug: "frontdoor",
      businessType: "consulting",
      tokenBudget: 500000,
    });
    expect(org.slug).toBe("frontdoor");

    const gen = await generateInitialVersion("frontdoor", greenGenerateDeps({ head: SHA_V1 }));
    expect(gen.versionId).toBe(1);
    expect(gen.previewUrl).toContain("frontdoor");
    expect((gen as unknown as { commitSha: string }).commitSha).toBe(SHA_V1);

    // Feedback lands against the live preview version (v1).
    const { id: fb1 } = submitFeedback({ slug: "frontdoor", page: "/pricing", message: "headline too small" });
    expect(fb1).toBeGreaterThan(0);

    // Iterate ships v2 in the background; the caller only waits for the outcome.
    const iterId = await startIteration("frontdoor", [fb1], greenIterationDeps(SHA_V2));
    const done = await waitForIteration(iterId);
    expect(done.status).toBe("completed");
    const v2 = done.versionId as number;
    expect(v2).not.toBe(gen.versionId);

    // Approve freezes v2 and it ships to production.
    let head = SHA_V2;
    const branchDeps: ReleaseDeps = { getBranchHead: () => head };
    const approvalId = await approveVersion(v2, branchDeps);
    expect((await approvalStatus(approvalId, branchDeps)).valid).toBe(true);
    await releaseToProduction(v2, fakeReleaseDeps(branchDeps));
    expect((await prodStatus("frontdoor")).version).toBe(v2);

    // A post-approval commit invalidates the frozen approval and blocks release.
    head = SHA_V3;
    expect((await approvalStatus(approvalId, branchDeps)).valid).toBe(false);
    await expect(releaseToProduction(v2, fakeReleaseDeps(branchDeps))).rejects.toThrow(/invalid/i);

    // The new commit ships as v3 instead; rollback then restores v2.
    const v3 = (await import("../worker/validate")).recordVersion({
      slug: "frontdoor",
      commitSha: SHA_V3,
      result: { ok: true, checks: [], buildLog: "" },
    });
    const approval3 = await approveVersion(v3, branchDeps);
    expect((await approvalStatus(approval3, branchDeps)).valid).toBe(true);
    const restored: string[] = [];
    const shipDeps = fakeReleaseDeps({
      ...branchDeps,
      restoreDb: async (_db, snap) => {
        restored.push(snap);
      },
    });
    await releaseToProduction(v3, fakeReleaseDeps(branchDeps));
    expect((await prodStatus("frontdoor")).version).toBe(v3);
    await rollbackProduction("frontdoor", shipDeps);
    expect((await prodStatus("frontdoor")).version).toBe(v2);
    expect(restored.length).toBe(1);

    // Status polling reflects the finished loop.
    const res = await GET(new Request("http://localhost/api/orgs/frontdoor/status"), {
      params: Promise.resolve({ slug: "frontdoor" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      generation: { status: string; jobId: number | null; error: string | null };
      iteration: { id: number; status: string; versionId: number | null; error: string | null } | null;
      budget: { total: number; budget: number; exhausted: boolean };
      activeVersion: number | null;
    };
    expect(body.generation.status).toBe("done");
    expect(body.iteration?.status).toBe("completed");
    expect(body.budget.budget).toBe(500000);
    expect(body.budget.exhausted).toBe(false);
    expect(body.activeVersion).toBe(v2);
  }, 30_000);
  test("generate passes a 30-minute default timeout, overridable per call", async () => {
    createOrganization({
      name: "Timeout",
      slug: "timeout",
      businessType: "consulting",
      tokenBudget: 500000,
    });
    const seen: { timeoutMs?: number }[] = [];
    const capturing = {
      ...greenGenerateDeps({ head: SHA_V1 }),
      runAgent: (async (args: { timeoutMs?: number }) => {
        seen.push({ timeoutMs: args.timeoutMs });
        return {
          commitSha: SHA_V1,
          sessionId: "ses_test",
          usage: { input: 1, output: 1, total: 2 },
          finalText: "ok",
          role: "implement",
        };
      }) as GenerateDeps["runAgent"],
    };
    await generateInitialVersion("timeout", capturing);
    expect(seen).toHaveLength(1);
    expect(seen[0].timeoutMs).toBe(30 * 60_000);
    await generateInitialVersion("timeout", { ...capturing, timeoutMs: 12345 });
    expect(seen[1].timeoutMs).toBe(12345);
  });

  test("credential preflight fails the job before provisioning anything", async () => {    createOrganization({
      name: "Cred Gate",
      slug: "credgate",
      businessType: "services",
      tokenBudget: 500000,
    });
    const provisionOrg = vi.fn(async (_slug: string) => ({ worktree: join(tmpdir(), "wt-never") }));
    const deps = {
      ...greenGenerateDeps({ head: SHA_V1 }),
      provisionOrg,
      assertAgentCredential: () => {
        throw new Error("agent credential missing at /nonexistent/auth.json — run `opencode auth login` on the host, then retry");
      },
    };
    await expect(generateInitialVersion("credgate", deps)).rejects.toThrow(/agent credential missing/);
    expect(provisionOrg).not.toHaveBeenCalled();
    const { getGenerationStatus } = await import("../worker/generate");
    const status = getGenerationStatus("credgate");
    expect(status.status).toBe("failed");
    expect(status.error).toMatch(/agent credential missing/);
  });
});

describe("front door server actions", () => {
  test("server action createOrgAction rejects bad slug with a returned error, not a throw", async () => {
    const bad = new FormData();
    bad.set("name", "Bad");
    bad.set("slug", "Bad Slug!");
    bad.set("businessType", "services");
    bad.set("tokenBudget", "100");
    const res = await createOrgAction(bad);
    expect(res).toEqual({ error: expect.stringMatching(/slug/i) });
  });

  test("server action createOrgAction creates the org and returns ok", async () => {
    const good = new FormData();
    good.set("name", "Front Door");
    good.set("slug", "frontdoor");
    good.set("businessType", "consulting");
    good.set("tokenBudget", "500000");
    const res = await createOrgAction(good);
    expect(res).toEqual({ ok: true, slug: "frontdoor" });
  });

  test("server action resetPreviewAction requires explicit confirm and never throws", async () => {
    const res = await resetPreviewAction("frontdoor");
    expect(res).toEqual({ error: expect.stringMatching(/confirm/i) });
    const empty = await resetPreviewAction("frontdoor", new FormData());
    expect(empty).toEqual({ error: expect.stringMatching(/confirm/i) });
  });
});
