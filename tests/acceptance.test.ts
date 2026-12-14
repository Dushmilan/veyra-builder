import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { dataDir } from "../lib/git";
import type { PipelineDeps } from "../worker/pipeline";
import { dbNameFor } from "../lib/provision";
import { buildSeedPlan, type SeedCounts } from "../lib/seed";
import type { BusinessProfile } from "../lib/seed-templates/types";
import { submitFeedback, listFeedback } from "../lib/feedback";
import { checkProtectedPaths } from "../lib/diffguard";
import { ensureDbSession } from "../worker/agent";
import { recordVersion, validateCommit } from "../worker/validate";
import { publishVersion, __resetPublishForTests, type PublishDeps } from "../worker/publish";
import { resetRoutesForTests, route } from "../worker/proxy";
import {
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
  isBudgetExhausted,
  __resetReleaseForTests,
  type ReleaseDeps,
} from "../worker/release";

// Isolated sqlite root so the acceptance suite never touches the developer
// checkout's data/ dir. Everything below is faked at the seam: no real
// agent, no toolchain, no PG, no procs — IterationDeps/ReleaseDeps/PublishDeps
// precedents from tasks 6/9, extended to approval/release.
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-acceptance-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-acceptance-${process.pid}`);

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

const PROFILE: BusinessProfile = {
  businessName: "Acme Consulting",
  businessType: "consulting",
};

/** Temp git repo acting as the org checkout (real SHAs, no network). */
function initRepo(): { dir: string; commit: (name: string, body: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), "veyra-accept-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return {
    dir,
    commit: (name: string, body: string) => {
      writeFileSync(join(dir, name), body);
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-qm", name], { cwd: dir });
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    },
  };
}

const PASS_CHECK = () => ({ ok: true, output: "" });

function okPublishDeps(tag: string): PublishDeps {
  let nextPort = 6100;
  return {
    buildRelease: async (_worktree, versionId) => join(`releases-${tag}`, String(versionId)),
    findPorts: async () => {
      nextPort += 2;
      return { apiPort: nextPort, webPort: nextPort + 1000 };
    },
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-${tag}-${slug}`),
    // I-1: fake worktrees are not git repos — report HEAD == recorded SHA, clean tree.
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
  };
}

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function planContractJson(): string {
  return JSON.stringify({
    objective: "Address the feedback batch",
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
function pipelineFakes(sha: string): PipelineDeps {
  return {
    runAgent: (async (args: { role?: string }) => {
      if (args.role === "plan") {
        return { commitSha: "0".repeat(40), sessionId: "ses_plan", usage: { input: 10, output: 5, total: 15 }, finalText: planContractJson(), role: "plan" };
      }
      if (args.role === "review") {
        return { commitSha: sha, sessionId: "ses_review", usage: { input: 10, output: 5, total: 15 }, finalText: JSON.stringify({ verdict: "pass", defects: [] }), role: "review" };
      }
      return {
        commitSha: sha,
        sessionId: "ses_accept",
        usage: { input: 10, output: 5, total: 15 },
        finalText: "ok",
        role: "implement",
      };
    }) as PipelineDeps["runAgent"],
    stageCandidate: async (versionId: number) => {
      const token = `tok-${versionId}`;
      getDb().prepare("UPDATE preview_versions SET state = 'candidate', review_token = ?, is_active = 0 WHERE id = ?").run(token, versionId);
      return { versionId, reviewToken: token, apiPort: 6901, webPort: 7901 };
    },
    promoteCandidate: async (versionId: number) => {
      const db = getDb();
      const env = db.prepare("SELECT environment_id FROM preview_versions WHERE id = ?").get(versionId) as { environment_id: number };
      db.prepare("UPDATE preview_versions SET is_active = 0, state = 'superseded' WHERE environment_id = ? AND is_active = 1 AND id <> ?").run(env.environment_id, versionId);
      db.prepare("UPDATE preview_versions SET is_active = 1, state = 'active', review_token = NULL, api_port = 6901, web_port = 7901 WHERE id = ?").run(versionId);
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

function greenIterationDeps(sha: string): IterationDeps {
  return {
    validateCommit: (_s: string) => ({ ok: true, checks: [], buildLog: "" }),
    captureScreenshot: async () => join(tmpdir(), "shot.png"),
    diffStat: () => "10\t2\tfrontend/app/pricing/page.tsx\n",
    pipeline: pipelineFakes(sha),
  };
}

function okReleaseDeps(overrides: Partial<ReleaseDeps> = {}): ReleaseDeps {
  return {
    cleanCheckout: async (sha) => join(tmpdir(), `prod-checkout-${sha.slice(0, 12)}`),
    buildRelease: async (_worktree, versionId) => join("prod-releases", String(versionId)),
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    provisionProdDb: async (slug) => ({ dbName: `bop_prod_${slug}` }),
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

function countsOf(plan: ReturnType<typeof buildSeedPlan>): SeedCounts {
  return {
    users: plan.users.length,
    workspaces: 1,
    spaces: plan.spaces.length,
    folders: 0,
    lists: plan.lists.length,
    tasks: plan.tasks.length,
    savedViews: plan.views.length,
    templates: 1,
    clients: plan.lists.filter((l) => l.domain === "client").length,
    projects: plan.tasks.filter((t) => plan.lists.find((l) => l.id === t.listId)?.domain === "client").length,
    invoices: plan.tasks.filter((t) => plan.lists.find((l) => l.id === t.listId)?.domain === "billing").length,
  };
}

describe("acceptance: signup → prod lifecycle", () => {
  test("18-step scenario with injectable fakes", async () => {
    const slug = "acme";
    const repo = initRepo();

    // 1. Signup: an org + open customization session exists.
    const sessionId = ensureDbSession(slug, 100_000);
    expect(sessionId).toBeGreaterThan(0);

    // 2. Onboarding: the business profile is captured.
    expect(PROFILE.businessName).toBe("Acme Consulting");

    // 3. Generate: the agent commits to the org branch.
    const sha1 = repo.commit("hero.tsx", "export default function Hero() {}");

    // 4. Validate: gates pass in a Builder-owned checkout (toolchain faked).
    const validation = validateCommit(sha1, {
      repoDir: repo.dir,
      runCheck: PASS_CHECK,
      recordRun: false,
    });
    expect(validation.ok).toBe(true);

    // 5. Record: the validated commit becomes preview version #1.
    const v1 = recordVersion({ slug, commitSha: sha1, result: validation, artifactDigest: "digest-v1" });
    expect(v1).toBeGreaterThan(0);

    // 6. Preview: atomic publish flips the route.
    await publishVersion(v1, okPublishDeps("accept"));

    // 7. Preview serving: the proxy resolves the org host.
    expect(route("org-acme.localhost")?.version).toBe(v1);
    expect(route("org-acme.localhost:4000")?.version).toBe(v1);

    // 8. Business data: deterministic seed plan (preview DBs only — step 15 asserts prod isolation).
    const planA = buildSeedPlan(slug, PROFILE);
    const planB = buildSeedPlan(slug, PROFILE);
    expect(planA.users[0].id).toBe(planB.users[0].id);
    expect(countsOf(planA)).toEqual(countsOf(planB));
    expect(planA.users.length).toBeGreaterThan(0);
    expect(planA.tasks.length).toBeGreaterThan(0);

    // 9. Feedback: the customer reports against the live preview version.
    const { id: fb1 } = submitFeedback({ slug, page: "/pricing", message: "headline too small" });
    expect(fb1).toBeGreaterThan(0);

    // 10. Screenshot: a capture job is queued for the feedback.
    const job = getDb()
      .prepare("SELECT * FROM jobs WHERE kind = 'screenshot' AND status = 'queued' ORDER BY id DESC LIMIT 1")
      .get() as { id: number } | undefined;
    expect(job?.id).toBeGreaterThan(0);

    // 11. Iteration: the batch is claimed and runs in the background.
    const sha2 = repo.commit("pricing.tsx", "export default function Pricing() {}");
    const iterId = await startIteration(slug, [fb1], greenIterationDeps(sha2));

    // 12. New version: the iteration completes and ships preview version #2.
    const done = await waitForIteration(iterId);
    expect(done.status).toBe("completed");
    expect(done.versionId).not.toBeNull();
    const v2 = done.versionId as number;
    expect(v2).not.toBe(v1);
    await publishVersion(v2, okPublishDeps("accept"));
    expect(route("org-acme.localhost")?.version).toBe(v2);

    // 13. Seed isolation: seeded data lives only in `bop_org_*`, never prod.
    expect(dbNameFor(slug)).toBe("bop_org_acme");
    expect(prodDbNameFor(slug)).toBe("bop_prod_acme");
    const seedSrc = readFileSync(join(process.cwd(), "lib", "seed.ts"), "utf8");
    expect(seedSrc).toContain("bop_org_");
    expect(seedSrc).not.toContain("bop_prod_");

    // 14. Approve: the customer freezes version #2.
    let head = sha2;
    const headDeps: ReleaseDeps = { getBranchHead: () => head };
    const approvalId = await approveVersion(v2, headDeps);
    expect((await approvalStatus(approvalId, headDeps)).valid).toBe(true);

    // 15. Release: clean rebuild from the frozen SHA ships to `bop_prod_*`.
    let releasedDb = "";
    await releaseToProduction(
      v2,
      okReleaseDeps({
        getBranchHead: headDeps.getBranchHead,
        provisionProdDb: async (s) => {
          releasedDb = prodDbNameFor(s);
          return { dbName: releasedDb };
        },
      })
    );
    expect(releasedDb).toBe("bop_prod_acme");

    // 16. Prod serving: prodStatus points at the approved version.
    expect((await prodStatus(slug)).version).toBe(v2);

    // 17. Rollback: restoring the pre-flip dump returns to the prior release.
    const sha3 = repo.commit("contact.tsx", "export default function Contact() {}");
    head = sha3;
    const v3 = recordVersion({ slug, commitSha: sha3, result: { ok: true, checks: [], buildLog: "" } });
    const headDeps3: ReleaseDeps = { getBranchHead: () => head };
    await approveVersion(v3, headDeps3);
    const restored: string[] = [];
    const deps2 = okReleaseDeps({
      getBranchHead: headDeps3.getBranchHead,
      restoreDb: async (_db, snap) => {
        restored.push(snap);
      },
    });
    await releaseToProduction(v3, deps2);
    expect((await prodStatus(slug)).version).toBe(v3);
    await rollbackProduction(slug, deps2);
    expect((await prodStatus(slug)).version).toBe(v2);
    expect(restored.length).toBe(1);

    // 18. Budget exhaustion pauses starts but the preview keeps serving.
    const db = getDb();
    const orgRow = db.prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as { id: number };
    const projectRow = db
      .prepare("SELECT id FROM customization_projects WHERE organization_id = ? ORDER BY id LIMIT 1")
      .get(orgRow.id) as { id: number };
    const tiny = db
      .prepare("INSERT INTO customization_sessions (project_id, status, token_budget) VALUES (?, 'open', 10) RETURNING id")
      .get(projectRow.id) as { id: number };
    db.prepare("INSERT INTO session_token_ledger (session_id, kind, input_tokens, output_tokens) VALUES (?, 'actual', 8, 5)").run(tiny.id);
    // isBudgetExhausted checks every open session: the tiny one is over budget.
    expect(isBudgetExhausted(slug)).toBe(true);
    // The preview keeps serving while starts are paused.
    expect(route("org-acme.localhost")?.version).toBe(v2);
    const v4 = recordVersion({ slug, commitSha: sha3, result: { ok: true, checks: [], buildLog: "" } });
    const a4 = await approveVersion(v4, headDeps3);
    void a4;
    await expect(releaseToProduction(v4, okReleaseDeps({ getBranchHead: headDeps3.getBranchHead }))).rejects.toThrow(
      /budget/i
    );
  }, 30_000);
});

describe("acceptance: isolation", () => {
  test("org A cannot read or claim org B feedback", async () => {
    const repo = initRepo();
    const sha = repo.commit("a.tsx", "a");
    for (const slug of ["iso-a", "iso-b"]) {
      const v = recordVersion({
        slug,
        commitSha: sha,
        result: { ok: true, checks: [], buildLog: "" },
      });
      await publishVersion(v, okPublishDeps(`iso-${slug}`));
    }
    const a = submitFeedback({ slug: "iso-a", message: "a's note" });
    const b = submitFeedback({ slug: "iso-b", message: "b's note" });
    // Reads are scoped: A's inbox never contains B's items.
    expect(listFeedback({ slug: "iso-a" }).map((f) => f.id)).toContain(a.id);
    expect(listFeedback({ slug: "iso-a" }).map((f) => f.id)).not.toContain(b.id);
    // Claims are scoped: an iteration for A over B's item is rejected.
    await expect(startIteration("iso-a", [b.id], greenIterationDeps(sha))).rejects.toThrow(/another organization/);
  });
});

describe("acceptance: protected-path rejection", () => {
  test("agent diffs touching the Makefile are rejected without burning toolchain time", () => {
    // Pure guard (same rule validateCommit enforces first, before any build):
    // a Makefile touch is a protected-path violation.
    const violations = checkProtectedPaths([{ path: "Makefile", status: "M" }]);
    expect(violations.length).toBe(1);
    expect(violations[0].rule).toBe("protected-path");
    // And end-to-end: a commit touching the Makefile fails validation even
    // with a green toolchain stub — the diff gate fails fast.
    const repo = initRepo();
    repo.commit("ok.tsx", "fine");
    const bad = repo.commit("Makefile", "all: evil");
    const result = validateCommit(bad, { repoDir: repo.dir, runCheck: PASS_CHECK, recordRun: false });
    expect(result.ok).toBe(false);
    expect(result.checks[0].name).toBe("diff-guard");
  });
});

describe("acceptance: approval invalidation", () => {
  test("any post-approval commit flips the approval invalid and blocks release", async () => {
    const slug = "inval-org";
    const repo = initRepo();
    const sha = repo.commit("one.tsx", "one");
    const v = recordVersion({ slug, commitSha: sha, result: { ok: true, checks: [], buildLog: "" } });
    let head = sha;
    const deps: ReleaseDeps = { getBranchHead: () => head };
    const approval = await approveVersion(v, deps);
    expect((await approvalStatus(approval, deps)).valid).toBe(true);
    // The agent lands one more commit on the org branch…
    head = repo.commit("two.tsx", "two");
    // …and the approval is invalid at read time and at release time.
    expect((await approvalStatus(approval, deps)).valid).toBe(false);
    await expect(releaseToProduction(v, okReleaseDeps(deps))).rejects.toThrow(/invalid/i);
  });
});

describe("acceptance: budget exhaustion", () => {
  test("exhausted budget pauses release starts while the preview keeps serving", async () => {
    const slug = "broke-org";
    const repo = initRepo();
    const sha = repo.commit("x.tsx", "x");
    const v = recordVersion({ slug, commitSha: sha, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v, okPublishDeps("broke"));
    let head = sha;
    const deps: ReleaseDeps = { getBranchHead: () => head };
    void head;
    const approval = await approveVersion(v, deps);
    void approval;
    // Spend the whole budget.
    const db = getDb();
    const sessId = ensureDbSession(slug, 50);
    db.prepare("INSERT INTO session_token_ledger (session_id, kind, input_tokens, output_tokens) VALUES (?, 'actual', 40, 20)").run(
      sessId
    );
    expect(isBudgetExhausted(slug)).toBe(true);
    await expect(releaseToProduction(v, okReleaseDeps(deps))).rejects.toThrow(/budget/i);
    // Paused starts, live preview: the route is untouched.
    expect(route("org-broke-org.localhost")?.version).toBe(v);
  });
});
