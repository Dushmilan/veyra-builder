import type { AppEvaluationReport } from "./app-evaluator";
import { canonicalJson, sha256Hex } from "./learning/util";

/**
 * Evaluation-only workflow regression comparison.
 *
 * Compares independent workflow evaluation reports (docs/evaluation/workflows)
 * between a baseline run and a candidate run (for example a feedback
 * iteration). It reports new failures and resolved failures; it never gates
 * pipeline stages or promotion on its own. This module is pure so it can be
 * used by CLI runners, tests, and the optional pipeline review hook alike.
 */

export const WORKFLOW_REGRESSION_SCHEMA = "workflow-regression-1";

export interface WorkflowEvaluationSummary {
  planId: string;
  planName: string;
  planSha256: string;
  ok: boolean;
  failedChecks: string[];
  failures: string[];
}

export function summarizeWorkflowEvaluation(report: AppEvaluationReport): WorkflowEvaluationSummary {
  const steps = Array.isArray(report.steps) ? report.steps : [];
  const dbAssertions = Array.isArray(report.dbAssertions) ? report.dbAssertions : [];
  const failedChecks = [
    ...steps.filter((step) => !step.ok).map((step) => `step:${step.index}:${step.label}`),
    ...dbAssertions
      .filter((assertion) => !assertion.ok)
      .map((assertion) => `db:${assertion.index}:${assertion.label}`),
  ];
  const failures = Array.isArray(report.failures) ? [...report.failures] : [];
  // Reports can fail without any failed step/db entry (validation early return,
  // missing probe, report-level error). Include those failures as checks so
  // they are compared instead of being silently treated as unchanged/fixed.
  if (!report.ok && failedChecks.length === 0) {
    for (const failure of failures) failedChecks.push(`report:${failure}`);
    if (failedChecks.length === 0) failedChecks.push("plan:failed");
  }
  return {
    planId: report.planId,
    planName: report.planName,
    planSha256: report.planSha256,
    ok: report.ok,
    failedChecks,
    failures,
  };
}

export type WorkflowPlanRegressionStatus =
  | "unchanged_pass"
  | "unchanged_failure"
  | "new_failure"
  | "fixed"
  | "new_plan"
  | "removed_plan";

export interface WorkflowPlanRegression {
  planId: string;
  planName: string;
  planSha256: string | null;
  baselineOk: boolean | null;
  candidateOk: boolean | null;
  status: WorkflowPlanRegressionStatus;
  baselineFailedChecks: string[];
  candidateFailedChecks: string[];
  newFailedChecks: string[];
  resolvedFailedChecks: string[];
  baselineFailures: string[];
  candidateFailures: string[];
}

export interface WorkflowRegressionReport {
  schema: typeof WORKFLOW_REGRESSION_SCHEMA;
  /** True when the candidate introduces no new failed plan; known failures do not flip it. */
  ok: boolean;
  regressionDetected: boolean;
  baseline: { label: string; versionIds: Array<number | null> };
  candidate: { label: string; versionIds: Array<number | null> };
  summary: {
    baselinePlans: number;
    candidatePlans: number;
    passed: number;
    failed: number;
    newFailures: number;
    resolvedFailures: number;
  };
  newFailures: string[];
  resolvedFailures: string[];
  plans: WorkflowPlanRegression[];
  reportDigest: string;
}

function uniqueVersionIds(reports: AppEvaluationReport[]): Array<number | null> {
  const ids = new Set<number | null>();
  for (const report of reports) ids.add(report.versionId ?? null);
  return [...ids];
}

export function buildWorkflowRegressionReport(input: {
  baseline: AppEvaluationReport[];
  candidate: AppEvaluationReport[];
  baselineLabel?: string;
  candidateLabel?: string;
}): WorkflowRegressionReport {
  const baselineLabel = input.baselineLabel ?? "baseline";
  const candidateLabel = input.candidateLabel ?? "candidate";
  const indexReports = (
    reports: AppEvaluationReport[],
    side: string
  ): Map<string, WorkflowEvaluationSummary> => {
    const byPlan = new Map<string, WorkflowEvaluationSummary>();
    for (const report of reports) {
      const summary = summarizeWorkflowEvaluation(report);
      if (byPlan.has(summary.planId)) {
        throw new Error(`duplicate ${side} workflow evaluation planId ${JSON.stringify(summary.planId)}`);
      }
      byPlan.set(summary.planId, summary);
    }
    return byPlan;
  };
  const baselineByPlan = indexReports(input.baseline, "baseline");
  const candidateByPlan = indexReports(input.candidate, "candidate");
  const planIds = [...new Set([...baselineByPlan.keys(), ...candidateByPlan.keys()])].sort();
  const plans: WorkflowPlanRegression[] = [];
  const newFailures: string[] = [];
  const resolvedFailures: string[] = [];

  for (const planId of planIds) {
    const before = baselineByPlan.get(planId);
    const after = candidateByPlan.get(planId);
    const beforeChecks = before ? before.failedChecks : [];
    const afterChecks = after ? after.failedChecks : [];
    const newChecks = afterChecks.filter((check) => !beforeChecks.includes(check));
    const reportOnlyFailure = Boolean(
      after && !after.ok && afterChecks.length > 0 && afterChecks.every((check) => check.startsWith("report:"))
    );
    const fixedChecks = before
      ? after
        ? reportOnlyFailure
          ? []
          : beforeChecks.filter((check) => !afterChecks.includes(check))
        : [...beforeChecks]
      : [];
    const beforeOk = before ? before.ok : null;
    const afterOk = after ? after.ok : null;
    let status: WorkflowPlanRegressionStatus;
    if (!before && after) {
      status = after.ok ? "new_plan" : "new_failure";
      if (!after.ok) {
        newFailures.push(`${planId}: new plan failed (${after.failures[0] ?? "no failure detail"})`);
      }
    } else if (before && !after) {
      status = "removed_plan";
    } else if (beforeOk === true && afterOk === false) {
      status = "new_failure";
      newFailures.push(
        ...(afterChecks.length > 0
          ? afterChecks.map((check) => `${planId}: ${check}`)
          : [`${planId}: ${after?.failures[0] ?? "failed"}`])
      );
    } else if (beforeOk === false && afterOk === true) {
      status = "fixed";
      resolvedFailures.push(`${planId}: previously failing checks now pass`);
    } else if (beforeOk === false && afterOk === false) {
      status = newChecks.length > 0 ? "new_failure" : "unchanged_failure";
      newFailures.push(...newChecks.map((check) => `${planId}: ${check}`));
      resolvedFailures.push(...fixedChecks.map((check) => `${planId}: ${check}`));
    } else if (beforeOk === true && afterOk === true) {
      status = "unchanged_pass";
    } else {
      status = afterOk ? "new_plan" : "new_failure";
    }
    plans.push({
      planId,
      planName: after?.planName ?? before?.planName ?? planId,
      planSha256: after?.planSha256 ?? before?.planSha256 ?? null,
      baselineOk: beforeOk,
      candidateOk: afterOk,
      status,
      baselineFailedChecks: beforeChecks,
      candidateFailedChecks: afterChecks,
      newFailedChecks: newChecks,
      resolvedFailedChecks: fixedChecks,
      baselineFailures: before?.failures ?? [],
      candidateFailures: after?.failures ?? [],
    });
  }

  const summary = {
    baselinePlans: baselineByPlan.size,
    candidatePlans: candidateByPlan.size,
    passed: plans.filter((plan) => plan.candidateOk === true).length,
    failed: plans.filter((plan) => plan.candidateOk === false).length,
    newFailures: newFailures.length,
    resolvedFailures: resolvedFailures.length,
  };
  const base: Omit<WorkflowRegressionReport, "reportDigest"> = {
    schema: WORKFLOW_REGRESSION_SCHEMA,
    ok: newFailures.length === 0,
    regressionDetected: newFailures.length > 0,
    baseline: { label: baselineLabel, versionIds: uniqueVersionIds(input.baseline) },
    candidate: { label: candidateLabel, versionIds: uniqueVersionIds(input.candidate) },
    summary,
    newFailures,
    resolvedFailures,
    plans,
  };
  const reportDigest = sha256Hex(
    canonicalJson({
      schema: base.schema,
      baseline: base.baseline,
      candidate: base.candidate,
      summary: base.summary,
      newFailures: base.newFailures,
      resolvedFailures: base.resolvedFailures,
      plans: base.plans,
    })
  );
  return { ...base, reportDigest };
}

/**
 * Extract AppEvaluationReports from a stored evaluator output file. Accepts a
 * single report, a workflow run bundle (`reports: [...]`), or an array.
 */
export function parseWorkflowEvaluationReports(input: unknown): AppEvaluationReport[] {
  const normalize = (raw: unknown): AppEvaluationReport => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("unrecognized workflow evaluation report shape");
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.planId !== "string" || !Array.isArray(record.steps)) {
      throw new Error("unrecognized workflow evaluation report shape");
    }
    return {
      ...(record as unknown as AppEvaluationReport),
      steps: record.steps as AppEvaluationReport["steps"],
      dbAssertions: Array.isArray(record.dbAssertions)
        ? (record.dbAssertions as AppEvaluationReport["dbAssertions"])
        : [],
      cleanup: Array.isArray(record.cleanup) ? (record.cleanup as AppEvaluationReport["cleanup"]) : [],
      failures: Array.isArray(record.failures) ? (record.failures as string[]) : [],
    };
  };
  if (Array.isArray(input)) return input.map(normalize);
  if (input !== null && typeof input === "object") {
    const record = input as Record<string, unknown>;
    if (Array.isArray(record.reports)) return record.reports.map(normalize);
    if (typeof record.planId === "string" && Array.isArray(record.steps)) {
      return [normalize(input)];
    }
  }
  throw new Error("unrecognized workflow evaluation report shape");
}
