import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { dataDir } from "../lib/git";
import { submitFeedback, getFeedback } from "../lib/feedback";
import type { TaskContract } from "../lib/contracts";
import { capturesForVersion, markCapturesReference, recordCapture, referenceCapturesFor } from "../lib/review-captures";
import { transitionIteration } from "../lib/pipeline-state";
import { recordVersion, type ValidationResult } from "./validate";
import { publishVersion, __resetPublishForTests, type PublishDeps } from "./publish";
import { resetRoutesForTests } from "./proxy";
import { DEFAULT_VIEWPORTS } from "./capture-review";
import type { AgentResult, RunAgentArgs } from "./agent";
import type { ReviewDefect, ReviewReport } from "./review";
import {
  overrideEscalation,
  retryEscalated,
  resumeIteration,
  runPipeline,
  type PipelineDeps,
} from "./pipeline";

// Isolated sqlite + data root (same pattern as worker/iterations.test.ts).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-pipeline-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-pipeline-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
  __resetPublishForTests();
  resetRoutesForTests();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function okValidation(): ValidationResult {
  return { ok: true, checks: [{ name: "go test", ok: true, output: "pass" }], buildLog: "pass" };
}

function badValidation(): ValidationResult {
  return {
    ok: false,
    checks: [{ name: "diff-guard", ok: false, output: "protected path Makefile" }],
    buildLog: "protected path Makefile",
  };
}

function contractFixture(overrides: Partial<TaskContract> = {}): TaskContract {
  return {
    objective: "Bigger headline on the pricing page",
    requirements: ["Headline font size increases"],
    affectedPages: ["dashboard"],
    reuseComponents: ["Hero"],
    allowedPaths: ["frontend/**"],
    protectedPaths: [],
    exclusions: [],
    acceptanceCriteria: ["Headline is visibly larger"],
    testRequirements: ["Component test renders the hero"],
    ...overrides,
  };
}

function defect(id: string, severity: ReviewDefect["severity"]): ReviewDefect {
  return {
    id,
    screenshot: "dashboard-1440x900.png",
    component: "SummaryCard",
    severity,
    description: "card overlaps the header",
    expected: "card sits below the header without overlap",
    recommendation: "add top margin to the card container",
    verification: "re-capture dashboard at 1440x900 and confirm no overlap",
  };
}

function okPublishDeps(): PublishDeps {
  let nextPort = 4810;
  return {
    buildRelease: async (_worktree, versionId) => join("releases", String(versionId)),
    findPorts: async () => {
      nextPort += 2;
      return { apiPort: nextPort, webPort: nextPort + 1000 };
    },
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-pipeline-${slug}`),
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
  };
}

/** Seed an org with one published (active) version and pending feedback. */
async function seedOrg(slug: string, messages: string[] = ["headline too small"]) {
  const versionId = recordVersion({ slug, commitSha: SHA_A, result: okValidation() });
  await publishVersion(versionId, okPublishDeps());
  const feedbackIds: number[] = [];
  for (const message of messages) feedbackIds.push(submitFeedback({ slug, page: "/pricing", message }).id);
  return { versionId, feedbackIds };
}

function orgIdFor(slug: string): number {
  return (getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as { id: number }).id;
}

function createIteration(slug: string, feedbackIds: number[]): number {
  const db = getDb();
  const row = db
    .prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'running') RETURNING id")
    .get(orgIdFor(slug)) as { id: number };
  const link = db.prepare("INSERT INTO iteration_feedback (iteration_id, feedback_id) VALUES (?, ?)");
  for (const fid of feedbackIds) link.run(row.id, fid);
  return row.id;
}

function iterationRow(id: number) {
  return getDb().prepare("SELECT * FROM customization_iterations WHERE id = ?").get(id) as {
    id: number;
    status: string;
    phase: string | null;
    attempt: number;
    version_id: number | null;
    error: string | null;
    planner_spec_json: string | null;
    review_json: string | null;
  };
}

function activeVersionId(slug: string): number | null {
  const row = getDb()
    .prepare(
      `SELECT v.id AS id FROM preview_versions v
       JOIN preview_environments e ON e.id = v.environment_id
       JOIN organizations o ON o.id = e.organization_id
       WHERE o.slug = ? AND v.is_active = 1`
    )
    .get(slug) as { id: number } | undefined;
  return row?.id ?? null;
}

function versionCount(slug: string): number {
  return (
    getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM preview_versions v
         JOIN preview_environments e ON e.id = v.environment_id
         JOIN organizations o ON o.id = e.organization_id
         WHERE o.slug = ?`
      )
      .get(slug) as { n: number }
  ).n;
}

/** Latest stage artifact (parsed) for one iteration+stage, or null. */
function stageArtifact(iterationId: number, stage: string): Record<string, any> | null {
  const row = getDb()
    .prepare("SELECT artifact_json FROM iteration_stages WHERE iteration_id = ? AND stage = ? ORDER BY id DESC LIMIT 1")
    .get(iterationId, stage) as { artifact_json: string | null } | undefined;
  if (!row || !row.artifact_json) return null;
  return JSON.parse(row.artifact_json) as Record<string, any>;
}

function writeShot(path: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, PNG_BYTES);
  return path;
}

/**
 * Fully fake PipelineDeps with mutable script knobs. Plan/implement/review
 * agents are scripted per role; stage/promote/discard maintain the version
 * rows like the real publish split; capture writes real files + rows.
 */
function harness(
  opts: {
    contract?: TaskContract;
    planTexts?: string[];
    implementShas?: string[];
  } = {}
) {
  const contract = opts.contract ?? contractFixture();
  const state = {
    planTexts: opts.planTexts ?? [JSON.stringify(contract)],
    implementShas: opts.implementShas ?? [SHA_B],
    validateOk: true,
    validateThrowsOnce: false,
    reports: [{ verdict: "pass", defects: [] }] as ReviewReport[],
    changedPathsList: [["frontend/app/pricing/page.tsx"]] as string[][],
    captureMode: "ok" as "ok" | "throw-once" | "empty",
    capturedOnce: false,
  };
  const calls = {
    plan: [] as RunAgentArgs[],
    implement: [] as RunAgentArgs[],
    implementPrompts: [] as string[],
    validate: [] as string[],
    stage: [] as number[],
    promote: [] as number[],
    discard: [] as number[],
    capture: [] as Array<{ versionId: number; attempt: number; token: string; targets: string[] }>,
    review: [] as Array<{ candidateShots: string[]; referenceShots: string[]; attempt: number }>,
  };
  let planIdx = 0;
  let implIdx = 0;
  let reportIdx = 0;
  let validateIdx = 0;
  let changedIdx = 0;
  let stageSeq = 0;

  const runAgent = async (args: RunAgentArgs): Promise<AgentResult> => {
    const usage = { input: 10, output: 5, total: 15 };
    if (args.role === "plan") {
      calls.plan.push(args);
      const text = state.planTexts[Math.min(planIdx++, state.planTexts.length - 1)] ?? "";
      return { commitSha: "0".repeat(40), sessionId: "ses_plan", usage, finalText: text, role: "plan" };
    }
    if (args.role === "review") {
      return { commitSha: "0".repeat(40), sessionId: "ses_review", usage, finalText: JSON.stringify({ verdict: "pass", defects: [] }), role: "review" };
    }
    calls.implement.push(args);
    calls.implementPrompts.push(args.prompt);
    const sha = state.implementShas[Math.min(implIdx++, state.implementShas.length - 1)] ?? SHA_B;
    return { commitSha: sha, sessionId: "ses_impl", usage, finalText: "done", role: "implement" };
  };

  const deps: PipelineDeps = {
    runAgent,
    validateCommit: (sha: string) => {
      calls.validate.push(sha);
      validateIdx++;
      if (state.validateThrowsOnce && validateIdx === 1) throw new Error("validation crashed: checkout gone");
      return state.validateOk ? okValidation() : badValidation();
    },
    stageCandidate: async (versionId: number) => {
      calls.stage.push(versionId);
      const token = `tok-${versionId}-${++stageSeq}`;
      getDb().prepare("UPDATE preview_versions SET state = 'candidate', review_token = ?, is_active = 0 WHERE id = ?").run(token, versionId);
      return { versionId, reviewToken: token, apiPort: 4910, webPort: 5910 };
    },
    promoteCandidate: async (versionId: number) => {
      calls.promote.push(versionId);
      const db = getDb();
      const env = db.prepare("SELECT environment_id FROM preview_versions WHERE id = ?").get(versionId) as { environment_id: number };
      db.prepare("UPDATE preview_versions SET is_active = 0, state = 'superseded' WHERE environment_id = ? AND is_active = 1 AND id <> ?").run(env.environment_id, versionId);
      db.prepare("UPDATE preview_versions SET is_active = 1, state = 'active', review_token = NULL WHERE id = ?").run(versionId);
    },
    discardCandidate: async (versionId: number) => {
      calls.discard.push(versionId);
      getDb().prepare("UPDATE preview_versions SET state = 'discarded', review_token = NULL, is_active = 0 WHERE id = ?").run(versionId);
    },
    captureReviewSet: async (copts) => {
      calls.capture.push({
        versionId: copts.versionId,
        attempt: copts.attempt,
        token: copts.token,
        targets: copts.targets.map((t) => t.key),
      });
      if (state.captureMode === "throw-once" && !state.capturedOnce) {
        state.capturedOnce = true;
        throw new Error("capture login failed for test-org");
      }
      if (state.captureMode === "empty") return [];
      const dir = join(dataDir(), "reviews", String(copts.versionId), `attempt-${copts.attempt}`);
      mkdirSync(dir, { recursive: true });
      const paths: string[] = [];
      for (const target of copts.targets) {
        for (const vp of DEFAULT_VIEWPORTS) {
          const path = join(dir, `${target.key}-${vp.width}x${vp.height}.png`);
          writeFileSync(path, PNG_BYTES);
          recordCapture({
            versionId: copts.versionId,
            attempt: copts.attempt,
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
      calls.review.push({
        candidateShots: [...rargs.candidateShots],
        referenceShots: [...rargs.referenceShots],
        attempt: rargs.attempt,
      });
      const report = state.reports[Math.min(reportIdx++, state.reports.length - 1)] ?? { verdict: "pass", defects: [] } as ReviewReport;
      return report;
    },
    diffStat: () => "10\t2\tfrontend/app/pricing/page.tsx\n",
    changedPaths: () => {
      const paths = state.changedPathsList[Math.min(changedIdx++, state.changedPathsList.length - 1)] ?? [];
      return [...paths];
    },
    tokenBudget: 500_000,
  };
  return { deps, calls, state, contract };
}

describe("pipeline corrections and escalation", () => {
  test("gates fail twice then escalate; active untouched", async () => {
    const { versionId: v1, feedbackIds } = await seedOrg("gate-org");
    const h = harness({ implementShas: [SHA_B, SHA_C, SHA_D] });
    h.state.validateOk = false;
    const iterationId = createIteration("gate-org", feedbackIds);
    await runPipeline({ iterationId, slug: "gate-org", kind: "iteration", feedbackIds, deps: h.deps });

    expect(iterationRow(iterationId).status).toBe("escalated");
    expect(h.calls.promote).toEqual([]);
    expect(h.calls.stage).toEqual([]); // gate failure: no version row staged
    expect(versionCount("gate-org")).toBe(1);
    expect(activeVersionId("gate-org")).toBe(v1);
    // attempts 0,1,2 implemented; plan ran once.
    expect(h.calls.implement.length).toBe(3);
    expect(h.calls.plan.length).toBe(1);
    expect(getFeedback(feedbackIds[0])!.status).toBe("needs-clarification");
    expect(iterationRow(iterationId).error).toMatch(/validation/i);
  });

  test("blocking defect produces correction prompt with defect id and attempt", async () => {
    const { feedbackIds } = await seedOrg("defect-org");
    const h = harness({ implementShas: [SHA_B, SHA_C] });
    h.state.reports = [
      { verdict: "correction", defects: [defect("D7", "high")] },
      { verdict: "pass", defects: [] },
    ];
    const iterationId = createIteration("defect-org", feedbackIds);
    await runPipeline({ iterationId, slug: "defect-org", kind: "iteration", feedbackIds, deps: h.deps });

    expect(iterationRow(iterationId).status).toBe("completed");
    expect(h.calls.plan.length).toBe(1); // plan only on attempt 0
    expect(h.calls.implementPrompts.length).toBe(2);
    expect(h.calls.implementPrompts[1]).toContain("D7");
    expect(h.calls.implementPrompts[1]).toContain("attempt 1");
    // Previous candidate was discarded before the correction attempt promoted.
    expect(h.calls.discard.length).toBe(1);
    expect(h.calls.promote.length).toBe(1);
  });

  test("scope violation is a correction with no version row for the failed attempt", async () => {
    const { feedbackIds } = await seedOrg("scope-org");
    const h = harness({ implementShas: [SHA_B, SHA_C] });
    h.state.changedPathsList = [["backend/evil.ts"], ["frontend/app/pricing/page.tsx"]];
    const iterationId = createIteration("scope-org", feedbackIds);
    await runPipeline({ iterationId, slug: "scope-org", kind: "iteration", feedbackIds, deps: h.deps });

    expect(iterationRow(iterationId).status).toBe("completed");
    expect(h.calls.implementPrompts[1]).toContain("backend/evil.ts");
    expect(h.calls.implementPrompts[1]).toContain("outside allowed_paths");
    // Only the seed version + the passing attempt's version exist.
    expect(versionCount("scope-org")).toBe(2);
  });

  test("plan schema failure retries once, then pauses when exhausted", async () => {
    const { feedbackIds } = await seedOrg("schema-org");
    const h = harness({ planTexts: ["not json", "{still broken"] });
    const iterationId = createIteration("schema-org", feedbackIds);
    await runPipeline({ iterationId, slug: "schema-org", kind: "iteration", feedbackIds, deps: h.deps });

    expect(iterationRow(iterationId).status).toBe("paused");
    expect(h.calls.plan.length).toBe(2); // initial + one schema retry
    expect(h.calls.implement.length).toBe(0);
    expect(getFeedback(feedbackIds[0])!.status).toBe("pending");
  });

  test("plan schema retry can recover on the second reply", async () => {
    const { feedbackIds } = await seedOrg("schema-ok-org");
    const h = harness({ planTexts: ["oops, no json here", JSON.stringify(contractFixture())] });
    const iterationId = createIteration("schema-ok-org", feedbackIds);
    await runPipeline({ iterationId, slug: "schema-ok-org", kind: "iteration", feedbackIds, deps: h.deps });
    expect(iterationRow(iterationId).status).toBe("completed");
    expect(h.calls.plan.length).toBe(2);
  });
});

describe("pipeline promote path", () => {
  test("pass promotes and stores reference captures; medium-only notes proceed", async () => {
    const { feedbackIds } = await seedOrg("promote-org");
    const h = harness();
    h.state.reports = [{ verdict: "pass", defects: [defect("D1", "medium")] }];
    const iterationId = createIteration("promote-org", feedbackIds);
    await runPipeline({ iterationId, slug: "promote-org", kind: "iteration", feedbackIds, deps: h.deps });

    const row = iterationRow(iterationId);
    expect(row.status).toBe("completed");
    expect(row.version_id).not.toBeNull();
    expect(h.calls.promote).toEqual([row.version_id]);
    expect(getFeedback(feedbackIds[0])!.status).toBe("completed");
    // review_json persisted; medium defect recorded in the review artifact.
    expect(JSON.parse(row.review_json!)).toMatchObject({ verdict: "pass" });
    expect(JSON.stringify(stageArtifact(iterationId, "review"))).toContain("D1");
    // Candidate captures re-labeled reference for the next review.
    const refs = capturesForVersion(row.version_id!, { kind: "reference" });
    expect(refs.length).toBeGreaterThan(0);
    expect(referenceCapturesFor("promote-org").map((r) => r.version_id)).toContain(row.version_id);
  });

  test("first build (no feedback) runs the same pipeline", async () => {
    // Org exists (seed version is just the org anchor; the pipeline makes v_next).
    const { versionId: v1 } = await seedOrg("firstbuild-org", []);
    const h = harness();
    const iterationId = createIteration("firstbuild-org", []);
    await runPipeline({
      iterationId,
      slug: "firstbuild-org",
      kind: "generate",
      feedbackIds: [],
      profile: { businessName: "FirstBuild Co", businessType: "consulting" },
      deps: h.deps,
    });
    const row = iterationRow(iterationId);
    expect(row.status).toBe("completed");
    expect(row.version_id).not.toBe(v1);
    expect(activeVersionId("firstbuild-org")).toBe(row.version_id);
    expect(h.calls.plan.length).toBe(1);
  });
});

describe("pipeline resume", () => {
  test("crash after stage resumes at failed stage only", async () => {
    const { feedbackIds } = await seedOrg("resume-org");
    const h = harness();
    h.state.captureMode = "throw-once";
    const iterationId = createIteration("resume-org", feedbackIds);
    await runPipeline({ iterationId, slug: "resume-org", kind: "iteration", feedbackIds, deps: h.deps });

    expect(iterationRow(iterationId).status).toBe("paused");
    expect(iterationRow(iterationId).error).toMatch(/capture login failed/);
    expect(getFeedback(feedbackIds[0])!.status).toBe("implementing"); // infra pause keeps it
    expect(h.calls.implement.length).toBe(1);
    expect(h.calls.capture.length).toBe(1);

    await resumeIteration(iterationId, h.deps);

    expect(iterationRow(iterationId).status).toBe("completed");
    // Only the failed stage (capture) and later stages re-ran.
    expect(h.calls.implement.length).toBe(1);
    expect(h.calls.plan.length).toBe(1); // stored contract reused, no re-plan
    expect(h.calls.capture.length).toBe(2);
    expect(h.calls.review.length).toBe(1);
  });

  test("empty capture is an infra pause and review is never called", async () => {
    const { feedbackIds } = await seedOrg("emptycap-org");
    const h = harness();
    h.state.captureMode = "empty";
    const iterationId = createIteration("emptycap-org", feedbackIds);
    await runPipeline({ iterationId, slug: "emptycap-org", kind: "iteration", feedbackIds, deps: h.deps });

    expect(iterationRow(iterationId).status).toBe("paused");
    expect(iterationRow(iterationId).error).toMatch(/no candidate|empty/i);
    expect(h.calls.review).toEqual([]);
    expect(h.calls.promote).toEqual([]);
  });

  test("gates crash resumes at gates against the recorded commit (implement not re-run)", async () => {
    const { feedbackIds } = await seedOrg("gatesresume-org");
    const h = harness();
    h.state.validateThrowsOnce = true;
    const iterationId = createIteration("gatesresume-org", feedbackIds);
    await runPipeline({ iterationId, slug: "gatesresume-org", kind: "iteration", feedbackIds, deps: h.deps });

    expect(iterationRow(iterationId).status).toBe("paused");
    expect(h.calls.implement.length).toBe(1);

    await resumeIteration(iterationId, h.deps);

    expect(iterationRow(iterationId).status).toBe("completed");
    expect(h.calls.implement.length).toBe(1);
    expect(h.calls.validate.length).toBe(2);
    expect(h.calls.validate[1]).toBe(SHA_B);
  });
});

describe("pipeline escalation operator actions", () => {
  async function escalateViaReview(slug: string) {
    const { feedbackIds } = await seedOrg(slug);
    const h = harness({ implementShas: [SHA_B, SHA_C, SHA_D] });
    h.state.reports = [{ verdict: "correction", defects: [defect("D7", "high")] }];
    const iterationId = createIteration(slug, feedbackIds);
    await runPipeline({ iterationId, slug, kind: "iteration", feedbackIds, deps: h.deps });
    expect(iterationRow(iterationId).status).toBe("escalated");
    return { h, iterationId, feedbackIds };
  }

  test("override promotes past visual defects only, with reason recorded", async () => {
    const { h, iterationId, feedbackIds } = await escalateViaReview("override-org");
    const escalatedVersionId = iterationRow(iterationId).version_id!;
    expect(escalatedVersionId).not.toBeNull();
    expect(h.calls.discard).toContain(escalatedVersionId);

    await overrideEscalation(iterationId, "op", "customer accepted layout", h.deps);

    expect(iterationRow(iterationId).status).toBe("completed");
    expect(h.calls.promote).toContain(escalatedVersionId);
    expect(getFeedback(feedbackIds[0])!.status).toBe("completed");
    expect(stageArtifact(iterationId, "override")).toMatchObject({
      actor: "op",
      reason: "customer accepted layout",
    });
  });

  test("override rejects gate-failure escalations and blank reasons", async () => {
    const { feedbackIds } = await seedOrg("override-gate-org");
    const h = harness({ implementShas: [SHA_B, SHA_C, SHA_D] });
    h.state.validateOk = false;
    const iterationId = createIteration("override-gate-org", feedbackIds);
    await runPipeline({ iterationId, slug: "override-gate-org", kind: "iteration", feedbackIds, deps: h.deps });
    expect(iterationRow(iterationId).status).toBe("escalated");

    await expect(overrideEscalation(iterationId, "op", "customer accepted layout", h.deps)).rejects.toThrow(/visual|blocking/i);
    expect(h.calls.promote).toEqual([]);
    expect(iterationRow(iterationId).status).toBe("escalated");
  });

  test("retryEscalated reopens feedback and re-runs plan in a fresh cycle", async () => {
    const { feedbackIds } = await seedOrg("retry-org");
    const h = harness({ implementShas: [SHA_B, SHA_C, SHA_D] });
    h.state.validateOk = false;
    const iterationId = createIteration("retry-org", feedbackIds);
    await runPipeline({ iterationId, slug: "retry-org", kind: "iteration", feedbackIds, deps: h.deps });
    expect(iterationRow(iterationId).status).toBe("escalated");
    expect(getFeedback(feedbackIds[0])!.status).toBe("needs-clarification");
    const planCallsBefore = h.calls.plan.length;

    h.state.validateOk = true;
    await retryEscalated(iterationId, h.deps);

    const row = iterationRow(iterationId);
    expect(row.status).toBe("completed");
    expect(row.attempt).toBe(0); // fresh cycle
    expect(h.calls.plan.length).toBe(planCallsBefore + 1); // fresh plan, not stale rows
    expect(getFeedback(feedbackIds[0])!.status).toBe("completed");
  });
});

describe("pipeline capture/review wiring", () => {
  test("reference/candidate shots align by pageKey+viewport; unmatched recorded", async () => {
    const { versionId: v1, feedbackIds } = await seedOrg("align-org");
    const refDir = join(dataDir(), "reviews", "seed-ref");
    const refDashDesktop = writeShot(join(refDir, "dashboard-1440x900.png"));
    const refDashMobile = writeShot(join(refDir, "dashboard-390x844.png"));
    const refSettingsDesktop = writeShot(join(refDir, "settings-1440x900.png"));
    for (const [pageKey, vp, path] of [
      ["dashboard", DEFAULT_VIEWPORTS[0], refDashDesktop],
      ["dashboard", DEFAULT_VIEWPORTS[1], refDashMobile],
      ["settings", DEFAULT_VIEWPORTS[0], refSettingsDesktop],
    ] as const) {
      recordCapture({ versionId: v1, attempt: 0, kind: "reference", pageKey, viewport: { ...vp }, path });
    }

    const h = harness({ contract: contractFixture({ affectedPages: ["dashboard", "settings"] }) });
    const iterationId = createIteration("align-org", feedbackIds);
    await runPipeline({ iterationId, slug: "align-org", kind: "iteration", feedbackIds, deps: h.deps });

    expect(iterationRow(iterationId).status).toBe("completed");
    expect(h.calls.review.length).toBe(1);
    const seen = h.calls.review[0];
    // Matched pairs come first, index-aligned for the reviewer's pairing rule.
    expect(seen.referenceShots).toEqual([refDashDesktop, refDashMobile, refSettingsDesktop]);
    expect(seen.candidateShots.map((p) => p.split("/").pop())).toEqual([
      "dashboard-1440x900.png",
      "dashboard-390x844.png",
      "settings-1440x900.png",
      "settings-390x844.png",
    ]);
    const artifact = stageArtifact(iterationId, "review")!;
    expect(artifact.alignment.rule).toBe("pageKey+viewport");
    expect(JSON.stringify(artifact.alignment.unmatchedCandidates)).toContain("settings");
  });

  test("unknown affected_pages keys are recorded as skipped in the capture artifact", async () => {
    const { feedbackIds } = await seedOrg("skip-org");
    const h = harness({ contract: contractFixture({ affectedPages: ["dashboard", "bogus-page", "settings"] }) });
    const iterationId = createIteration("skip-org", feedbackIds);
    await runPipeline({ iterationId, slug: "skip-org", kind: "iteration", feedbackIds, deps: h.deps });

    expect(iterationRow(iterationId).status).toBe("completed");
    const artifact = stageArtifact(iterationId, "capture")!;
    expect(artifact.skippedKeys).toEqual(["bogus-page"]);
  });
});

describe("markCapturesReference", () => {
  test("re-labels only the requested version/attempt candidate rows", async () => {
    const { versionId: v1 } = await seedOrg("relabel-org", []);
    const v2 = recordVersion({ slug: "relabel-org", commitSha: SHA_B, result: okValidation() });
    recordCapture({ versionId: v2, attempt: 0, kind: "candidate", pageKey: "dashboard", path: "r/a.png" });
    recordCapture({ versionId: v2, attempt: 1, kind: "candidate", pageKey: "dashboard", path: "r/b.png" });
    recordCapture({ versionId: v2, attempt: 1, kind: "candidate", pageKey: "settings", path: "r/c.png" });
    recordCapture({ versionId: v1, attempt: 1, kind: "candidate", pageKey: "dashboard", path: "r/d.png" });

    expect(markCapturesReference(v2, 1)).toBe(2);
    expect(capturesForVersion(v2, { kind: "reference" }).map((r) => r.path)).toEqual(["r/b.png", "r/c.png"]);
    expect(capturesForVersion(v2, { kind: "candidate" }).map((r) => r.path)).toEqual(["r/a.png"]);
    expect(markCapturesReference(v2)).toBe(1); // no attempt filter: the rest
    expect(existsSync("r/a.png")).toBe(false); // paths are labels only in this unit test
  });
});

describe("single-flight with paused/escalated (000001 index stays on running)", () => {
  test("paused does not block a new running iteration, but resume cannot double-start", async () => {
    await seedOrg("flight-org", []);
    const orgId = orgIdFor("flight-org");
    const db = getDb();
    const pausedId = (
      db.prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'paused') RETURNING id").get(orgId) as { id: number }
    ).id;
    // A new running iteration is allowed while one is paused (spec: paused
    // does not block new work).
    const runningId = (
      db.prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'running') RETURNING id").get(orgId) as { id: number }
    ).id;
    // But resuming the paused one into running would double-start: the
    // partial unique index backstops it.
    expect(() => transitionIteration(pausedId, "running")).toThrow();
    expect(iterationRow(pausedId).status).toBe("paused");
    void runningId;
  });
});
