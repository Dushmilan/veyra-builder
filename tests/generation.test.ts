import { describe, expect, test, beforeAll, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { dataDir } from "../lib/git";
import type { PipelineDeps } from "../worker/pipeline";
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

/** Flip is_active to versionId in the temp DB (the promote fake's flip). */
function flipActiveInDb(versionId: number, ports: { apiPort: number; webPort: number }): void {
  const db = getDb();
  const env = db
    .prepare("SELECT environment_id FROM preview_versions WHERE id = ?")
    .get(versionId) as { environment_id: number } | undefined;
  if (!env) throw new Error(`no such version ${versionId}`);
  db.prepare("UPDATE preview_versions SET is_active = 0, state = 'superseded' WHERE environment_id = ? AND id <> ?").run(env.environment_id, versionId);
  // The real publish persists the flip-time ports on the version row, which
  // is what route()'s DB fallback reads — mirror that here.
  db.prepare("UPDATE preview_versions SET is_active = 1, state = 'active', review_token = NULL, api_port = ?, web_port = ? WHERE id = ?").run(
    ports.apiPort,
    ports.webPort,
    versionId
  );
}

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function planContractJson(): string {
  return JSON.stringify({
    objective: "Address the batch",
    requirements: ["Implement the requested changes"],
    affectedPages: ["dashboard"],
    reuseComponents: [],
    allowedPaths: ["frontend/**"],
    protectedPaths: [],
    exclusions: [],
    acceptanceCriteria: [],
    testRequirements: [],
  });
}

/** Honest pipeline fakes (fix round 1, I3): real stage/promote/discard row mutation. */
function pipelineFakes(head: string, ports: { apiPort: number; webPort: number }): PipelineDeps {
  return {
    runAgent: (async (args: { role?: string }) => {
      if (args.role === "plan") {
        return { commitSha: "0".repeat(40), sessionId: "ses_plan", usage: { input: 1, output: 1, total: 2 }, finalText: planContractJson(), role: "plan" };
      }
      if (args.role === "review") {
        return { commitSha: head, sessionId: "ses_review", usage: { input: 1, output: 1, total: 2 }, finalText: JSON.stringify({ verdict: "pass", defects: [] }), role: "review" };
      }
      return { commitSha: head, sessionId: "ses_test", usage: { input: 1, output: 1, total: 2 }, finalText: "ok", role: "implement" };
    }) as PipelineDeps["runAgent"],
    stageCandidate: async (versionId: number) => {
      const token = `tok-${versionId}`;
      getDb().prepare("UPDATE preview_versions SET state = 'candidate', review_token = ?, is_active = 0 WHERE id = ?").run(token, versionId);
      return { versionId, reviewToken: token, apiPort: ports.apiPort, webPort: ports.webPort };
    },
    promoteCandidate: async (versionId: number) => {
      flipActiveInDb(versionId, ports);
    },
    discardCandidate: async (versionId: number) => {
      getDb().prepare("UPDATE preview_versions SET state = 'discarded', review_token = NULL, is_active = 0 WHERE id = ?").run(versionId);
    },
    captureReviewSet: async (opts: { versionId: number; attempt: number }) => {
      const dir = join(dataDir(), "reviews", String(opts.versionId), `attempt-${opts.attempt}`);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "dashboard-1440x900.png");
      writeFileSync(path, PNG_BYTES);
      return [path];
    },
    runReview: async () => ({ verdict: "pass", defects: [] }) as { verdict: "pass"; defects: [] },
    changedPaths: () => ["frontend/app/pricing/page.tsx"],
  };
}

function greenGenerateDeps({ head }: { head: string }): GenerateDeps & {
  validateCommit: ReturnType<typeof vi.fn>;
} {
  const validateCommit = vi.fn((_sha: string) => ({ ok: true, checks: [], buildLog: "all checks passed" }));
  return {
    assertAgentCredential: () => join(tmpdir(), "test-auth.json"),
    provisionOrg: async (slug: string) => ({ worktree: join(tmpdir(), `wt-gen-${slug}`) }),
    validateCommit,
    seedPreviewDb: async () => ({ orgId: "org", userId: "user", counts: EMPTY_COUNTS }),
    isBudgetExhausted: (_slug: string) => false,
    reserveTokens: (_sessionId: number, _n: number) => 1,
    estimateTokens: (_prompt: string) => 100,
    pipeline: pipelineFakes(head, { apiPort: 4901, webPort: 5901 }),
  };
}

function greenIterationDeps(sha: string): IterationDeps {
  return {
    validateCommit: (_s: string) => ({ ok: true, checks: [], buildLog: "" }),
    captureScreenshot: async () => join(tmpdir(), "shot.png"),
    diffStat: () => "10\t2\tfrontend/app/pricing/page.tsx\n",
    pipeline: pipelineFakes(sha, { apiPort: 6901, webPort: 7901 }),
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
    const seen: { role?: string; timeoutMs?: number }[] = [];
    const base = greenGenerateDeps({ head: SHA_V1 });
    const pipeline: PipelineDeps = {
      ...(base.pipeline ?? {}),
      runAgent: (async (args: { role?: string; timeoutMs?: number }) => {
        seen.push({ role: args.role, timeoutMs: args.timeoutMs });
        if (args.role === "plan") {
          return { commitSha: "0".repeat(40), sessionId: "ses_plan", usage: { input: 1, output: 1, total: 2 }, finalText: planContractJson(), role: "plan" };
        }
        if (args.role === "review") {
          return { commitSha: SHA_V1, sessionId: "ses_review", usage: { input: 1, output: 1, total: 2 }, finalText: JSON.stringify({ verdict: "pass", defects: [] }), role: "review" };
        }
        return {
          commitSha: SHA_V1,
          sessionId: "ses_test",
          usage: { input: 1, output: 1, total: 2 },
          finalText: "ok",
          role: "implement",
        };
      }) as PipelineDeps["runAgent"],
    };
    // Exercise the real review wrapper: review must receive the pipeline's
    // 30-minute budget instead of falling back to the 5-minute role default.
    delete pipeline.runReview;
    const capturing = { ...base, pipeline };
    await generateInitialVersion("timeout", capturing);
    const timeoutsFor = (role: string) =>
      seen.filter((s) => s.role === role).map((s) => s.timeoutMs);
    expect(timeoutsFor("plan")).toEqual([30 * 60_000]);
    expect(timeoutsFor("implement")).toEqual([30 * 60_000]);
    expect(timeoutsFor("review")).toEqual([30 * 60_000]);
    await generateInitialVersion("timeout", { ...capturing, timeoutMs: 12345 });
    expect(timeoutsFor("plan")).toEqual([30 * 60_000, 12345]);
    expect(timeoutsFor("implement")).toEqual([30 * 60_000, 12345]);
    expect(timeoutsFor("review")).toEqual([30 * 60_000, 12345]);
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
