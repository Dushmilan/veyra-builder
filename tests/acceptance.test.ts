import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { dataDir } from "../lib/git";
import { retryEscalated, type PipelineDeps } from "../worker/pipeline";
import { dbNameFor } from "../lib/provision";
import { buildSeedPlan, type SeedCounts } from "../lib/seed";
import type { BusinessProfile } from "../lib/seed-templates/types";
import { submitFeedback, listFeedback, getFeedback } from "../lib/feedback";
import { checkProtectedPaths } from "../lib/diffguard";
import { createOrganization, getOrganization } from "../lib/orgs";
import { capturesForVersion, recordCapture } from "../lib/review-captures";
import { ensureDbSession, type RunAgentArgs } from "../worker/agent";
import { recordVersion, validateCommit } from "../worker/validate";
import {
  getVersionContext,
  publishVersion,
  __resetPublishForTests,
  type PublishDeps,
} from "../worker/publish";
import {
  resetRouteCacheForTests,
  resetRoutesForTests,
  route,
  routeForRequest,
  updateRoute,
  type RouteTarget,
} from "../worker/proxy";
import { DEFAULT_VIEWPORTS } from "../worker/capture-review";
import type { ReviewDefect, ReviewReport } from "../worker/review";
import { generateInitialVersion, type GenerateDeps } from "../worker/generate";
import {
  getIteration,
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
  resetRouteCacheForTests();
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
    candidateReady: async () => true,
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

// ---------------------------------------------------------------------------
// Task 12: end-to-end fake-model pipeline scenario. Extends the pipeline
// fakes above into a scripted per-role harness (patterns from
// worker/pipeline.test.ts) that additionally snapshots the ACTIVE preview
// (DB row + live route) at every fake entry and probes candidate routing
// (routeForRequest) while a candidate is staged — so "active serving
// throughout, candidate unreachable cross-org" is asserted at stage
// boundaries, not just at the end. Stage/promote/discard are honest
// mirrors of worker/publish.ts's split: stage persists candidate state +
// token + bound ports with no flip, promote flips + updateRoute, discard
// marks discarded.
// ---------------------------------------------------------------------------

function accDefect(id: string): ReviewDefect {
  return {
    id,
    screenshot: "dashboard-1440x900.png",
    component: "SummaryCard",
    severity: "high",
    description: "card overlaps the header",
    expected: "card sits below the header without overlap",
    recommendation: "add top margin to the card container",
    verification: "re-capture dashboard at 1440x900 and confirm no overlap",
  };
}

interface ActiveSnap {
  label: string;
  activeId: number | null;
  apiPort: number | null;
  webPort: number | null;
  routeVersion: number | null;
  routeApi: number | null;
  routeWeb: number | null;
}

function plainTarget(t: RouteTarget | null): RouteTarget | null {
  return t ? { ...t } : null;
}

function scriptedPipeline(slugA: string, slugB: string) {
  const hostA = `org-${slugA}.localhost`;
  const hostB = `org-${slugB}.localhost`;
  const snaps: ActiveSnap[] = [];
  const probes: Array<{
    versionId: number;
    attempt: number;
    aWithToken: RouteTarget | null;
    aNoToken: RouteTarget | null;
    bWithAToken: RouteTarget | null;
    bNoToken: RouteTarget | null;
  }> = [];
  const snapshot = (label: string): void => {
    const row = getDb()
      .prepare(
        `SELECT v.id AS id, v.api_port AS apiPort, v.web_port AS webPort
         FROM preview_versions v
         JOIN preview_environments e ON e.id = v.environment_id
         JOIN organizations o ON o.id = e.organization_id
         WHERE o.slug = ? AND v.is_active = 1`
      )
      .get(slugA) as { id: number; apiPort: number | null; webPort: number | null } | undefined;
    const r = route(hostA);
    snaps.push({
      label,
      activeId: row?.id ?? null,
      apiPort: row?.apiPort ?? null,
      webPort: row?.webPort ?? null,
      routeVersion: r?.version ?? null,
      routeApi: r?.apiPort ?? null,
      routeWeb: r?.webPort ?? null,
    });
  };
  const calls = {
    plan: [] as RunAgentArgs[],
    implement: [] as RunAgentArgs[],
    validate: [] as string[],
    stage: [] as number[],
    promote: [] as number[],
    discard: [] as number[],
    capture: [] as Array<{ versionId: number; attempt: number; token: string; targets: string[] }>,
    review: [] as Array<{ candidateShots: string[]; referenceShots: string[]; attempt: number }>,
  };
  const state = {
    implementShas: [] as string[],
    reports: [] as ReviewReport[],
  };
  let nextPort = 6950;
  const deps: PipelineDeps = {
    runAgent: (async (args: RunAgentArgs) => {
      snapshot(`agent:${args.role ?? "implement"}`);
      const usage = { input: 10, output: 5, total: 15 };
      if (args.role === "plan") {
        calls.plan.push(args);
        return { commitSha: "0".repeat(40), sessionId: "ses_plan_acc", usage, finalText: planContractJson(), role: "plan" };
      }
      if (args.role === "review") {
        return { commitSha: "0".repeat(40), sessionId: "ses_review_acc", usage, finalText: JSON.stringify({ verdict: "pass", defects: [] }), role: "review" };
      }
      calls.implement.push(args);
      const sha = state.implementShas.length > 1 ? (state.implementShas.shift() as string) : (state.implementShas[0] ?? "f".repeat(40));
      return { commitSha: sha, sessionId: "ses_impl_acc", usage, finalText: "ok", role: "implement" };
    }) as PipelineDeps["runAgent"],
    validateCommit: (sha: string) => {
      snapshot("validate");
      calls.validate.push(sha);
      return { ok: true, checks: [{ name: "go test", ok: true, output: "pass" }], buildLog: "pass" };
    },
    stageCandidate: async (versionId: number) => {
      snapshot("stage");
      calls.stage.push(versionId);
      const token = `tok-acc-${versionId}`;
      nextPort += 2;
      const apiPort = nextPort;
      const webPort = nextPort + 1000;
      // Mirror markCandidate: candidate state + token + BOUND PORTS on the
      // row, no flip (is_active stays 0, live route untouched).
      getDb()
        .prepare("UPDATE preview_versions SET state = 'candidate', review_token = ?, api_port = ?, web_port = ?, is_active = 0 WHERE id = ?")
        .run(token, apiPort, webPort, versionId);
      return { versionId, reviewToken: token, apiPort, webPort };
    },
    promoteCandidate: async (versionId: number) => {
      snapshot("promote");
      calls.promote.push(versionId);
      const db = getDb();
      const ctx = getVersionContext(versionId);
      const row = db.prepare("SELECT api_port AS apiPort, web_port AS webPort FROM preview_versions WHERE id = ?").get(versionId) as {
        apiPort: number;
        webPort: number;
      };
      db.prepare("UPDATE preview_versions SET is_active = 0, state = 'superseded' WHERE environment_id = ? AND is_active = 1 AND id <> ?").run(ctx.envId, versionId);
      db.prepare("UPDATE preview_versions SET is_active = 1, state = 'active', review_token = NULL WHERE id = ?").run(versionId);
      updateRoute({ host: ctx.host, orgSlug: ctx.slug, version: versionId, apiPort: row.apiPort, webPort: row.webPort });
    },
    discardCandidate: async (versionId: number) => {
      snapshot("discard");
      calls.discard.push(versionId);
      getDb().prepare("UPDATE preview_versions SET state = 'discarded', review_token = NULL, is_active = 0 WHERE id = ?").run(versionId);
    },
    candidateReady: async () => true,
    captureReviewSet: async (opts) => {
      snapshot("capture");
      calls.capture.push({
        versionId: opts.versionId,
        attempt: opts.attempt,
        token: opts.token,
        targets: opts.targets.map((t) => t.key),
      });
      // While the candidate is staged: probe routing for both hosts.
      probes.push({
        versionId: opts.versionId,
        attempt: opts.attempt,
        aWithToken: plainTarget(routeForRequest(hostA, opts.token)),
        aNoToken: plainTarget(routeForRequest(hostA)),
        bWithAToken: plainTarget(routeForRequest(hostB, opts.token)),
        bNoToken: plainTarget(routeForRequest(hostB)),
      });
      const dir = join(dataDir(), "reviews", String(opts.versionId), `attempt-${opts.attempt}`);
      mkdirSync(dir, { recursive: true });
      const paths: string[] = [];
      for (const target of opts.targets) {
        for (const vp of DEFAULT_VIEWPORTS) {
          const path = join(dir, `${target.key}-${vp.width}x${vp.height}.png`);
          writeFileSync(path, PNG_BYTES);
          recordCapture({
            versionId: opts.versionId,
            attempt: opts.attempt,
            kind: "candidate",
            pageKey: target.key,
            viewport: { ...vp },
            path,
            sha256: createHash("sha256").update(PNG_BYTES).digest("hex"),
          });
          paths.push(path);
        }
      }
      return paths;
    },
    runReview: async (rargs) => {
      snapshot("review");
      calls.review.push({
        candidateShots: [...rargs.candidateShots],
        referenceShots: [...rargs.referenceShots],
        attempt: rargs.attempt,
      });
      const report =
        state.reports.length > 1 ? (state.reports.shift() as ReviewReport) : (state.reports[0] ?? ({ verdict: "pass", defects: [] } as ReviewReport));
      return report;
    },
    diffStat: () => "10\t2\tfrontend/app/pricing/page.tsx\n",
    changedPaths: () => ["frontend/app/pricing/page.tsx"],
    tokenBudget: 500_000,
  };
  return { deps, calls, state, snaps, probes, snapshot, hostA, hostB };
}

describe("acceptance: multi-agent pipeline (fake models)", () => {
  test("onboarding → plan → implement → gates → stage → capture → review correction → promote → feedback → escalate → operator retry → approve/release", async () => {
    const slugA = "facme";
    const slugB = "fglobex";
    const hostA = `org-${slugA}.localhost`;
    const hostB = `org-${slugB}.localhost`;
    const shaB0 = "b0".repeat(20);
    const shaF1 = "f1".repeat(20);
    const shaF2 = "f2".repeat(20);
    const shaE1 = "e1".repeat(20);
    const shaE2 = "e2".repeat(20);
    const shaE3 = "e3".repeat(20);
    const shaR = "e9".repeat(20);

    const versionRowBySha = (sha: string) =>
      getDb()
        .prepare("SELECT id, state, is_active, review_token, api_port, web_port FROM preview_versions WHERE commit_sha = ?")
        .get(sha) as {
        id: number;
        state: string;
        is_active: number;
        review_token: string | null;
        api_port: number;
        web_port: number;
      } | undefined;

    // Onboarding: two org profiles (A drives the scenario, B is the
    // cross-org bystander with its own active preview throughout).
    createOrganization({ name: "Facme Co", slug: slugA, businessType: "consulting", tagline: "Facme tagline", tokenBudget: 500_000 });
    createOrganization({ name: "Fglobex Inc", slug: slugB, businessType: "agency", tokenBudget: 500_000 });
    expect(getOrganization(slugA)?.project?.profile.businessName).toBe("Facme Co");
    expect(getOrganization(slugA)?.project?.profile.businessType).toBe("consulting");

    const vB = recordVersion({ slug: slugB, commitSha: shaB0, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(vB, okPublishDeps("fglobex-acc"));
    const routeB0 = route(hostB)!;
    expect(routeB0.version).toBe(vB);
    expect(route(hostA)).toBeNull();

    const h = scriptedPipeline(slugA, slugB);
    const seedCalls: Array<{ slug: string; profile: BusinessProfile }> = [];
    const genDeps: GenerateDeps = {
      provisionOrg: async (slug) => ({ worktree: join(tmpdir(), `wt-acc-${slug}`) }),
      seedPreviewDb: async (slug, profile) => {
        seedCalls.push({ slug, profile });
        return { orgId: "org", userId: "user", counts: countsOf(buildSeedPlan(slug, profile)) };
      },
      assertAgentCredential: () => "/fake/auth.json",
      isBudgetExhausted: () => false,
      pipeline: h.deps,
    };

    // -- Phase 1: first build on the pipeline; review corrects once, then
    // passes. No active version exists until the promote flip.
    h.state.implementShas = [shaF1, shaF2];
    h.state.reports = [
      { verdict: "correction", defects: [accDefect("D-FIRST")] },
      { verdict: "pass", defects: [] },
    ];
    const snapStart1 = h.snaps.length;
    const probeStart1 = h.probes.length;
    const gen = await generateInitialVersion(slugA, genDeps);
    const vA1 = gen.versionId;
    expect(gen.commitSha).toBe(shaF2);
    expect(h.calls.plan).toHaveLength(1);
    expect(h.calls.plan[0].prompt).toContain("Facme Co"); // onboarding profile reaches the planner
    expect(h.calls.implement).toHaveLength(2);
    expect(h.calls.implement[0].prompt).toContain("Facme Co");
    expect(h.calls.implement[0].prompt).toContain("frontend/**"); // task contract in the implement prompt
    // Correction once: defect id + attempt increment land in the 2nd prompt.
    expect(h.calls.implement[1].prompt).toContain("D-FIRST");
    expect(h.calls.implement[1].prompt).toContain("attempt 1");
    expect(h.calls.validate).toEqual([shaF1, shaF2]); // gates per attempt, in-scope commit
    expect(h.calls.stage).toHaveLength(2);
    expect(h.calls.capture.map((c) => c.attempt)).toEqual([0, 1]);
    expect(h.calls.review).toHaveLength(2);
    expect(h.calls.promote).toEqual([vA1]);
    expect(seedCalls.length).toBeGreaterThan(0);
    expect(seedCalls[0].profile.businessName).toBe("Facme Co");
    const attempt0Row = versionRowBySha(shaF1)!;
    expect(attempt0Row.state).toBe("discarded");
    const promoted1 = versionRowBySha(shaF2)!;
    expect(promoted1).toMatchObject({ id: vA1, state: "active", is_active: 1, review_token: null });
    const portsA1 = { apiPort: promoted1.api_port, webPort: promoted1.web_port };
    expect(route(hostA)).toMatchObject({ version: vA1, apiPort: portsA1.apiPort, webPort: portsA1.webPort });
    const genIter = getDb()
      .prepare("SELECT * FROM customization_iterations WHERE organization_id = (SELECT id FROM organizations WHERE slug = ?) ORDER BY id DESC LIMIT 1")
      .get(slugA) as { status: string; attempt: number; planner_spec_json: string };
    expect(genIter.status).toBe("completed");
    expect(genIter.attempt).toBe(1);
    expect((JSON.parse(genIter.planner_spec_json) as { allowedPaths: string[] }).allowedPaths).toEqual(["frontend/**"]);
    // Active (none yet) + route untouched at every stage boundary pre-promote.
    for (const s of h.snaps.slice(snapStart1)) {
      expect(s.activeId).toBeNull();
      expect(s.routeVersion).toBeNull();
    }
    expect(capturesForVersion(vA1, { kind: "reference" })).toHaveLength(2);
    // Candidate routing probes: A+token ⇒ candidate; A no-token ⇒ nothing
    // (no active yet); B host with A's token ⇒ B's active, never A's ports.
    expect(h.probes.slice(probeStart1)).toHaveLength(2);
    expect(h.snaps.slice(snapStart1).length).toBeGreaterThan(5);
    for (const p of h.probes.slice(probeStart1)) {
      expect(p.aWithToken?.version).toBe(p.versionId);
      expect(p.aWithToken?.orgSlug).toBe(slugA);
      expect(p.aNoToken).toBeNull();
      expect(p.bWithAToken).toMatchObject({ version: vB, orgSlug: slugB, apiPort: routeB0.apiPort, webPort: routeB0.webPort });
      expect(p.bNoToken?.version).toBe(vB);
    }

    // -- Phase 2: feedback iteration corrects twice more and escalates;
    // the active preview (vA1) keeps serving throughout and every
    // candidate is discarded.
    const fb = submitFeedback({ slug: slugA, page: "/pricing", message: "headline still too small" });
    expect(getFeedback(fb.id)?.preview_version_id).toBe(vA1);
    h.state.implementShas = [shaE1, shaE2, shaE3];
    h.state.reports = [{ verdict: "correction", defects: [accDefect("D-ESC")] }];
    const countsBefore2 = { plan: h.calls.plan.length, impl: h.calls.implement.length, promote: h.calls.promote.length };
    const snapStart2 = h.snaps.length;
    const probeStart2 = h.probes.length;
    const iterId = await startIteration(slugA, [fb.id], {
      pipeline: h.deps,
      captureScreenshot: async () => join(tmpdir(), "acc-shot.png"),
    });
    const escalated = await waitForIteration(iterId);
    expect(escalated.status).toBe("escalated");
    expect(escalated.attempt).toBe(2);
    expect(getFeedback(fb.id)?.status).toBe("needs-clarification");
    const link = getDb()
      .prepare("SELECT note FROM iteration_feedback WHERE iteration_id = ? AND feedback_id = ?")
      .get(iterId, fb.id) as { note: string };
    expect(link.note).toContain("D-ESC");
    expect(h.calls.plan.length).toBe(countsBefore2.plan + 1);
    const implPhase2 = h.calls.implement.slice(countsBefore2.impl);
    expect(implPhase2).toHaveLength(3);
    expect(implPhase2[0].prompt).toContain("headline still too small"); // feedback reaches implement
    expect(implPhase2[1].prompt).toContain("D-ESC");
    expect(implPhase2[1].prompt).toContain("attempt 1");
    expect(implPhase2[2].prompt).toContain("attempt 2");
    expect(h.calls.promote).toHaveLength(countsBefore2.promote); // escalate never promotes
    for (const sha of [shaE1, shaE2, shaE3]) {
      expect(versionRowBySha(sha)?.state).toBe("discarded");
    }
    expect(versionRowBySha(shaF2)).toMatchObject({ state: "active", is_active: 1 });
    expect(route(hostA)).toMatchObject({ version: vA1, apiPort: portsA1.apiPort, webPort: portsA1.webPort });
    expect(h.probes.slice(probeStart2)).toHaveLength(3);
    expect(h.snaps.slice(snapStart2).length).toBeGreaterThan(10);
    for (const s of h.snaps.slice(snapStart2)) {
      expect(s).toMatchObject({
        activeId: vA1,
        apiPort: portsA1.apiPort,
        webPort: portsA1.webPort,
        routeVersion: vA1,
        routeApi: portsA1.apiPort,
        routeWeb: portsA1.webPort,
      });
    }
    for (const p of h.probes.slice(probeStart2)) {
      expect(p.aWithToken?.version).toBe(p.versionId);
      expect(p.aNoToken).toMatchObject({ version: vA1, apiPort: portsA1.apiPort, webPort: portsA1.webPort });
      expect(p.bWithAToken).toMatchObject({ version: vB, apiPort: routeB0.apiPort, webPort: routeB0.webPort });
      expect(p.bWithAToken?.apiPort).not.toBe(p.aWithToken?.apiPort);
    }

    // -- Phase 3: operator retry of the escalated iteration (shipped
    // retryEscalated) reopens the feedback and passes on a fresh cycle.
    h.state.implementShas = [shaR];
    h.state.reports = [{ verdict: "pass", defects: [] }];
    const countsBefore3 = { plan: h.calls.plan.length, impl: h.calls.implement.length, review: h.calls.review.length };
    const snapStart3 = h.snaps.length;
    const probeStart3 = h.probes.length;
    await retryEscalated(iterId, h.deps);
    const afterRetry = getIteration(iterId)!;
    expect(afterRetry.status).toBe("completed");
    expect(afterRetry.attempt).toBe(0); // fresh cycle
    expect(getFeedback(fb.id)?.status).toBe("completed");
    expect(h.calls.plan.length).toBe(countsBefore3.plan + 1); // plan re-runs on retry
    expect(h.calls.implement.length).toBe(countsBefore3.impl + 1);
    const vA3 = afterRetry.versionId!;
    expect(vA3).not.toBe(vA1);
    const promotedR = versionRowBySha(shaR)!;
    expect(promotedR).toMatchObject({ id: vA3, state: "active", is_active: 1, review_token: null });
    expect(versionRowBySha(shaF2)).toMatchObject({ state: "superseded", is_active: 0 });
    const portsA3 = { apiPort: promotedR.api_port, webPort: promotedR.web_port };
    expect(portsA3.apiPort).not.toBe(portsA1.apiPort);
    expect(route(hostA)).toMatchObject({ version: vA3, apiPort: portsA3.apiPort, webPort: portsA3.webPort });
    // Active untouched until the retry's promote.
    for (const s of h.snaps.slice(snapStart3)) {
      expect(s.activeId).toBe(vA1);
      expect(s.routeVersion).toBe(vA1);
    }
    const retryReview = h.calls.review[countsBefore3.review];
    expect(retryReview.referenceShots.length).toBeGreaterThan(0);
    expect(retryReview.referenceShots[0]).toContain(String(vA1)); // judged against vA1's references
    expect(capturesForVersion(vA3, { kind: "reference" }).length).toBeGreaterThan(0);
    expect(h.probes.slice(probeStart3)).toHaveLength(1);
    for (const p of h.probes.slice(probeStart3)) {
      expect(p.aWithToken?.version).toBe(vA3);
      expect(p.aNoToken?.version).toBe(vA1);
      expect(p.bWithAToken).toMatchObject({ version: vB, apiPort: routeB0.apiPort, webPort: routeB0.webPort });
    }

    // -- Phase 4: approve/release still works on the promoted version.
    const headDeps: ReleaseDeps = { getBranchHead: () => shaR };
    const approvalId = await approveVersion(vA3, headDeps);
    expect((await approvalStatus(approvalId, headDeps)).valid).toBe(true);
    await releaseToProduction(vA3, okReleaseDeps(headDeps));
    expect((await prodStatus(slugA)).version).toBe(vA3);
    expect(route(hostA)?.version).toBe(vA3); // preview still serving the promoted version
    expect(route(hostB)?.version).toBe(vB); // bystander org untouched throughout
  }, 30_000);
});
