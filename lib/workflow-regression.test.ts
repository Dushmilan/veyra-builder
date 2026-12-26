import { describe, expect, test } from "vitest";
import type { AppEvaluationReport } from "./app-evaluator";
import {
  buildWorkflowRegressionReport,
  parseWorkflowEvaluationReports,
  summarizeWorkflowEvaluation,
} from "./workflow-regression";

function report(input: {
  planId: string;
  ok: boolean;
  versionId?: number | null;
  failedStep?: string;
  failedDb?: string;
}): AppEvaluationReport {
  const steps = input.ok
    ? [{ index: 0, label: "step zero", action: "goto" as const, ok: true, durationMs: 1 }]
    : [
        { index: 0, label: "step zero", action: "goto" as const, ok: true, durationMs: 1 },
        {
          index: 1,
          label: input.failedStep ?? "failed step",
          action: "expectText" as const,
          ok: false,
          durationMs: 1,
          message: "expected text missing",
        },
      ];
  const dbAssertions = input.failedDb
    ? [
        {
          index: 0,
          label: input.failedDb,
          action: "evaluate" as const,
          ok: false,
          durationMs: 1,
          message: "expected 1 row(s), got 0",
        },
      ]
    : [];
  const failures = input.ok
    ? []
    : [
        `step 1 (${input.failedStep ?? "failed step"}): expected text missing`,
        ...(input.failedDb ? [`db assertion 0 (${input.failedDb}): expected 1 row(s), got 0`] : []),
      ];
  const now = new Date(0).toISOString();
  return {
    evaluatorVersion: "app-evaluator-1",
    planId: input.planId,
    planName: `Plan ${input.planId}`,
    planSha256: `sha-${input.planId}`,
    versionId: input.versionId ?? null,
    iterationId: null,
    experienceId: null,
    startedAt: now,
    finishedAt: now,
    durationMs: 2,
    ok: input.ok,
    steps,
    dbAssertions,
    cleanup: [],
    failures,
  };
}

describe("workflow regression comparison", () => {
  test("summarizes failed browser steps and database assertions", () => {
    const summary = summarizeWorkflowEvaluation(
      report({ planId: "plan-a", ok: false, failedStep: "search results", failedDb: "rows persisted" })
    );
    expect(summary.ok).toBe(false);
    expect(summary.failedChecks).toEqual(["step:1:search results", "db:0:rows persisted"]);
    expect(summary.failures).toHaveLength(2);
  });

  test("flags new failures when a previously passing workflow fails", () => {
    const regression = buildWorkflowRegressionReport({
      baseline: [report({ planId: "plan-a", ok: true, versionId: 1 })],
      candidate: [
        report({ planId: "plan-a", ok: false, versionId: 2, failedStep: "search results", failedDb: "rows persisted" }),
      ],
      baselineLabel: "v1",
      candidateLabel: "v2",
    });
    expect(regression.schema).toBe("workflow-regression-1");
    expect(regression.ok).toBe(false);
    expect(regression.regressionDetected).toBe(true);
    expect(regression.newFailures).toEqual(["plan-a: step:1:search results", "plan-a: db:0:rows persisted"]);
    expect(regression.plans[0]).toMatchObject({
      planId: "plan-a",
      status: "new_failure",
      baselineOk: true,
      candidateOk: false,
    });
    expect(regression.summary).toMatchObject({ passed: 0, failed: 1, newFailures: 2, resolvedFailures: 0 });
    expect(regression.baseline.versionIds).toEqual([1]);
    expect(regression.candidate.versionIds).toEqual([2]);
    expect(regression.reportDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  test("keeps known failures non-blocking while recording newly failing checks", () => {
    const unchanged = buildWorkflowRegressionReport({
      baseline: [report({ planId: "plan-a", ok: false, failedStep: "search results" })],
      candidate: [report({ planId: "plan-a", ok: false, failedStep: "search results" })],
    });
    expect(unchanged.ok).toBe(true);
    expect(unchanged.regressionDetected).toBe(false);
    expect(unchanged.plans[0]!.status).toBe("unchanged_failure");

    const worse = buildWorkflowRegressionReport({
      baseline: [report({ planId: "plan-a", ok: false, failedStep: "search results" })],
      candidate: [report({ planId: "plan-a", ok: false, failedStep: "search results", failedDb: "rows persisted" })],
    });
    expect(worse.ok).toBe(false);
    expect(worse.newFailures).toEqual(["plan-a: db:0:rows persisted"]);
    expect(worse.plans[0]!.newFailedChecks).toEqual(["db:0:rows persisted"]);
  });

  test("reports fixed failures, new plans and removed plans without treating fixes as regressions", () => {
    const fixed = buildWorkflowRegressionReport({
      baseline: [report({ planId: "plan-a", ok: false, failedStep: "search results" })],
      candidate: [
        report({ planId: "plan-a", ok: true }),
        report({ planId: "plan-b", ok: true }),
      ],
    });
    expect(fixed.ok).toBe(true);
    expect(fixed.resolvedFailures).toEqual(["plan-a: previously failing checks now pass"]);
    expect(fixed.plans.find((p) => p.planId === "plan-a")!.status).toBe("fixed");
    expect(fixed.plans.find((p) => p.planId === "plan-b")!.status).toBe("new_plan");

    const removed = buildWorkflowRegressionReport({
      baseline: [report({ planId: "plan-a", ok: true })],
      candidate: [],
    });
    expect(removed.plans[0]!.status).toBe("removed_plan");
    expect(removed.ok).toBe(true);

    const newFailingPlan = buildWorkflowRegressionReport({
      baseline: [],
      candidate: [report({ planId: "plan-c", ok: false, failedStep: "login" })],
    });
    expect(newFailingPlan.ok).toBe(false);
    expect(newFailingPlan.plans[0]!.status).toBe("new_failure");
  });

  test("treats report-level failures as checks so an invalid candidate is not reported as fixed", () => {
    const baseline = report({
      planId: "plan-a",
      ok: false,
      failedStep: "search results",
    });
    const invalidCandidate: AppEvaluationReport = {
      evaluatorVersion: "app-evaluator-1",
      planId: "plan-a",
      planName: "Plan plan-a",
      planSha256: "sha-plan-a",
      versionId: 2,
      iterationId: null,
      experienceId: null,
      startedAt: new Date(0).toISOString(),
      finishedAt: new Date(0).toISOString(),
      durationMs: 1,
      ok: false,
      steps: [],
      dbAssertions: [],
      cleanup: [],
      failures: ["plan.steps must be a non-empty array"],
    };
    const regression = buildWorkflowRegressionReport({
      baseline: [baseline],
      candidate: [invalidCandidate],
    });
    expect(regression.regressionDetected).toBe(true);
    expect(regression.newFailures).toEqual([
      "plan-a: report:plan.steps must be a non-empty array",
    ]);
    expect(regression.plans[0]!.status).toBe("new_failure");
    expect(regression.plans[0]!.resolvedFailedChecks).toEqual([]);
    expect(regression.resolvedFailures).toEqual([]);
  });

  test("rejects duplicate plan ids instead of silently dropping reports", () => {
    const duplicate = report({ planId: "plan-a", ok: true });
    expect(() =>
      buildWorkflowRegressionReport({
        baseline: [duplicate, report({ planId: "plan-a", ok: false, failedStep: "x" })],
        candidate: [duplicate],
      })
    ).toThrow(/duplicate baseline workflow evaluation planId "plan-a"/);
  });

  test("parses stored single reports, bundles and arrays and tolerates legacy reports without dbAssertions", () => {
    const single = report({ planId: "plan-a", ok: true });
    expect(parseWorkflowEvaluationReports(single)).toEqual([single]);
    expect(parseWorkflowEvaluationReports({ reports: [single] })).toEqual([single]);
    expect(parseWorkflowEvaluationReports([single])).toEqual([single]);
    const legacy = { ...single } as Record<string, unknown>;
    delete legacy.dbAssertions;
    const [parsed] = parseWorkflowEvaluationReports(legacy);
    expect(parsed!.dbAssertions).toEqual([]);
    expect(summarizeWorkflowEvaluation(parsed!).failedChecks).toEqual([]);
    expect(() => parseWorkflowEvaluationReports({ nope: true })).toThrow(/unrecognized/);
  });
});
