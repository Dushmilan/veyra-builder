import type { AppEvaluationReport } from "../app-evaluator";
import { getDb, runMigrations } from "../db";
import { recordAppEvaluation, type AppEvaluationRow } from "./app-evaluation-store";
import {
  finishExperience,
  isCaptureEnabled,
  recordExperienceEvent,
  startExperience,
} from "./experience";
import type { WorkflowRegressionReport } from "../workflow-regression";

/**
 * Minimal measured-failure feed for independent workflow evaluations.
 *
 * Decision (M5): workflow evaluation evidence is stored as (a) an
 * `app_evaluations` row with its report artifact and (b) a deterministic
 * `experience_runs` row (`stage: workflow_evaluation`, `agent:
 * application_evaluator`) carrying the failed step/db-assertion labels and
 * optional regression summary. It intentionally does NOT auto-create
 * knowledge entries, strategy proposals, or prompt changes: workflow failures
 * are product defects measured against independent fixtures, not agent
 * environment/contract failures, and promotion/review gating stays separate.
 * Operators can inspect the experience rows/metrics like any other telemetry.
 */

export interface WorkflowEvaluationEvidenceInput {
  report: AppEvaluationReport;
  organizationId?: number | null;
  slug?: string | null;
  iterationId?: number | null;
  versionId?: number | null;
  regression?: WorkflowRegressionReport | null;
  metadata?: Record<string, unknown>;
}

export interface WorkflowEvaluationEvidenceResult {
  evaluation: AppEvaluationRow;
  experienceId: string | null;
}

function resolveOrganizationId(
  organizationId: number | null | undefined,
  slug: string | null | undefined
): number | null {
  if (organizationId !== undefined && organizationId !== null) return organizationId;
  if (!slug) return null;
  try {
    runMigrations();
    const row = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as
      | { id: number }
      | undefined;
    return row?.id ?? null;
  } catch {
    return null;
  }
}

function failedLabels(report: AppEvaluationReport): { failedSteps: string[]; failedDbAssertions: string[] } {
  const steps = Array.isArray(report.steps) ? report.steps : [];
  const dbAssertions = Array.isArray(report.dbAssertions) ? report.dbAssertions : [];
  return {
    failedSteps: steps.filter((step) => !step.ok).map((step) => `step ${step.index}: ${step.label}`),
    failedDbAssertions: dbAssertions
      .filter((assertion) => !assertion.ok)
      .map((assertion) => `db ${assertion.index}: ${assertion.label}`),
  };
}

export function recordWorkflowEvaluationEvidence(
  input: WorkflowEvaluationEvidenceInput
): WorkflowEvaluationEvidenceResult {
  const report = input.report;
  const organizationId = resolveOrganizationId(input.organizationId, input.slug);
  const iterationId = report.iterationId ?? input.iterationId ?? null;
  const versionId = report.versionId ?? input.versionId ?? null;
  const reportForStore: AppEvaluationReport =
    report.versionId === versionId && report.iterationId === iterationId
      ? report
      : { ...report, versionId, iterationId };
  const labels = failedLabels(reportForStore);
  const regressionSummary = input.regression
    ? {
        reportDigest: input.regression.reportDigest,
        regressionDetected: input.regression.regressionDetected,
        newFailures: input.regression.newFailures,
        resolvedFailures: input.regression.resolvedFailures,
      }
    : null;

  let experienceId: string | null = null;
  if (isCaptureEnabled()) {
    try {
      experienceId = startExperience({
        slug: input.slug ?? null,
        organizationId,
        iterationId,
        stage: "workflow_evaluation",
        role: "evaluator",
        agent: "application_evaluator",
        taskType: "e2e_workflow",
        objective: `workflow fixture ${reportForStore.planId}`,
        metadata: {
          planId: reportForStore.planId,
          planSha256: reportForStore.planSha256,
          evaluatorVersion: reportForStore.evaluatorVersion,
          versionId,
          ok: reportForStore.ok,
          failureCount: reportForStore.failures.length,
          ...labels,
          regression: regressionSummary,
          ...(input.metadata ?? {}),
        },
      });
    } catch {
      experienceId = null;
    }
  }

  let evaluation: AppEvaluationRow;
  try {
    evaluation = recordAppEvaluation(reportForStore, {
      organizationId,
      experienceId,
    });
  } catch (err) {
    if (experienceId) {
      try {
        finishExperience(experienceId, {
          status: "failed",
          outcome: "evaluation_record_failed",
          error: err instanceof Error ? err.message : String(err),
          metadata: { evaluationId: null, recordError: err instanceof Error ? err.message : String(err) },
        });
      } catch {
        // Best-effort cleanup of the in-flight experience row.
      }
    }
    throw err;
  }

  if (experienceId) {
    try {
      finishExperience(experienceId, {
        status: reportForStore.ok ? "success" : "failed",
        outcome: reportForStore.ok ? "workflow_passed" : "workflow_failures",
        metadata: {
          evaluationId: evaluation.id,
          reportArtifactSha256: evaluation.report_artifact_sha256,
          ...labels,
          regression: regressionSummary,
        },
      });
      recordExperienceEvent(experienceId, "workflow_evaluation", {
        evaluationId: evaluation.id,
        planId: reportForStore.planId,
        ok: reportForStore.ok,
        failures: reportForStore.failures,
        dbAssertions: (reportForStore.dbAssertions ?? []).map((assertion) => ({
          label: assertion.label,
          ok: assertion.ok,
          ...(assertion.message ? { message: assertion.message } : {}),
        })),
        regression: regressionSummary,
      });
    } catch {
      // Best-effort telemetry; the evaluation row is already durable.
    }
  }

  return { evaluation, experienceId };
}
