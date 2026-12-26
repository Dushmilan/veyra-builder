import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvaluationReport } from "../app-evaluator";
import { closeDb, getDb, runMigrations } from "../db";
import { recordWorkflowEvaluationEvidence } from "./workflow-evaluation";
import { getExperienceRun, listExperienceRuns } from "./experience";
import { listKnowledgeEntries } from "./knowledge";
import { listAppEvaluations } from "./app-evaluation-store";

const TEST_DB = join(tmpdir(), `veyra-workflow-eval-${process.pid}.db`);
const TEST_DATA = join(tmpdir(), `veyra-workflow-eval-data-${process.pid}`);

function evaluationReport(ok: boolean): AppEvaluationReport {
  const now = new Date(0).toISOString();
  return {
    evaluatorVersion: "app-evaluator-1",
    planId: "workflow-plan",
    planName: "Workflow plan",
    planSha256: "abc123",
    versionId: null,
    iterationId: null,
    experienceId: null,
    startedAt: now,
    finishedAt: now,
    durationMs: 5,
    ok,
    steps: [
      { index: 0, label: "open home", action: "goto", ok: true, durationMs: 1 },
      {
        index: 1,
        label: "search filters rows",
        action: "expectText",
        ok,
        durationMs: 1,
        ...(ok ? {} : { message: 'expected page text to contain "1 matching customer"' }),
      },
    ],
    dbAssertions: [
      {
        index: 0,
        label: "seeded rows persisted",
        action: "evaluate",
        ok,
        durationMs: 1,
        ...(ok ? {} : { message: "expected 3 row(s), got 2" }),
      },
    ],
    cleanup: [],
    failures: ok ? [] : ["step 1 (search filters rows): expected page text to contain \"1 matching customer\""],
  };
}

beforeAll(() => {
  process.env.BUILDER_DB_PATH = TEST_DB;
  process.env.BUILDER_DATA_DIR = TEST_DATA;
  process.env.BUILDER_LEARNING_CAPTURE = "on";
  closeDb();
  rmSync(TEST_DB, { force: true });
  rmSync(TEST_DATA, { recursive: true, force: true });
  runMigrations();
  const db = getDb();
  db.prepare("INSERT INTO organizations (id, slug, name) VALUES (1, 'org-eval', 'Eval')").run();
  db.prepare("INSERT INTO preview_environments (id, organization_id, kind, host) VALUES (5, 1, 'preview', 'localhost')").run();
  db.prepare("INSERT INTO preview_versions (id, environment_id, commit_sha, is_active, state) VALUES (9, 5, ?, 0, 'candidate')").run(
    "b".repeat(40)
  );
});

afterAll(() => {
  closeDb();
  rmSync(TEST_DB, { force: true });
  rmSync(TEST_DATA, { recursive: true, force: true });
});

describe("measured workflow evaluation learning feed", () => {
  test("records failed workflow evidence as an app evaluation and deterministic experience row only", () => {
    const beforeKnowledge = listKnowledgeEntries({ limit: 100 }).length;
    const result = recordWorkflowEvaluationEvidence({
      report: evaluationReport(false),
      slug: "org-eval",
      versionId: 9,
      iterationId: 4,
    });
    expect(result.evaluation.ok).toBe(0);
    expect(result.evaluation.version_id).toBe(9);
    expect(result.evaluation.iteration_id).toBe(4);
    expect(result.evaluation.failure_count).toBe(1);
    expect(result.evaluation.report_artifact_sha256).toBeTruthy();
    expect(result.experienceId).toBeTruthy();
    const experience = getExperienceRun(result.experienceId!)!;
    expect(experience).toMatchObject({
      stage: "workflow_evaluation",
      role: "evaluator",
      agent: "application_evaluator",
      task_type: "e2e_workflow",
      status: "failed",
      outcome: "workflow_failures",
    });
    const metadata = JSON.parse(experience.metadata_json) as Record<string, unknown>;
    expect(metadata.planId).toBe("workflow-plan");
    expect(metadata.evaluationId).toBe(result.evaluation.id);
    expect(metadata.failedSteps).toEqual(["step 1: search filters rows"]);
    expect(metadata.failedDbAssertions).toEqual(["db 0: seeded rows persisted"]);
    expect(listAppEvaluations({ organizationId: 1, versionId: 9 }).some((row) => row.id === result.evaluation.id)).toBe(true);
    // Minimal feed decision: no knowledge entry is manufactured from workflow evidence.
    expect(listKnowledgeEntries({ limit: 100 }).length).toBe(beforeKnowledge);
  });

  test("records passing workflow evaluations as success telemetry", () => {
    const result = recordWorkflowEvaluationEvidence({ report: evaluationReport(true), organizationId: 1, versionId: 9 });
    expect(result.evaluation.ok).toBe(1);
    const experience = getExperienceRun(result.experienceId!)!;
    expect(experience.status).toBe("success");
    expect(experience.outcome).toBe("workflow_passed");
    const rows = listExperienceRuns({ agent: "application_evaluator", limit: 10 });
    expect(rows.map((row) => row.status)).toContain("success");
  });

  test("keeps storing the evaluation row when learning capture is disabled", () => {
    const previous = process.env.BUILDER_LEARNING_CAPTURE;
    process.env.BUILDER_LEARNING_CAPTURE = "off";
    try {
      const result = recordWorkflowEvaluationEvidence({ report: evaluationReport(true), organizationId: 1, versionId: 9 });
      expect(result.experienceId).toBeNull();
      expect(result.evaluation.ok).toBe(1);
    } finally {
      process.env.BUILDER_LEARNING_CAPTURE = previous ?? "on";
    }
  });
});
