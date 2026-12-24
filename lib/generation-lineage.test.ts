import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, getDb, runMigrations } from "./db";
import {
  findLatestFailureExecution,
  linkStageAgentRun,
  passStage,
  resumePoint,
  startGenerationCycle,
  startStage,
} from "./pipeline-state";

const DB = join(tmpdir(), `veyra-lineage-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-lineage-data-${process.pid}`);
process.env.BUILDER_DB_PATH = DB;
process.env.BUILDER_DATA_DIR = DATA;

beforeAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
  runMigrations();
});

afterAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
});

let seq = 0;
function seedIteration(): number {
  seq += 1;
  const org = getDb()
    .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
    .get(`lineage-${seq}`, `Lineage ${seq}`) as { id: number };
  const row = getDb()
    .prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'running') RETURNING id")
    .get(org.id) as { id: number };
  return row.id;
}

function stage(id: number) {
  return getDb().prepare("SELECT * FROM iteration_stages WHERE id = ?").get(id) as {
    id: number;
    execution_id: string;
    cycle_id: number;
    attempt: number;
    stage: string;
    trigger_execution_id: string | null;
    trigger_kind: string | null;
    run_id: number | null;
  };
}

function edges() {
  return getDb()
    .prepare("SELECT * FROM stage_execution_edges ORDER BY id")
    .all() as Array<{
    from_stage_id: number;
    to_stage_id: number;
    from_execution_id: string;
    to_execution_id: string;
    relation: string;
  }>;
}

describe("explicit generation lineage", () => {
  test("links retries to the exact failed gates/review execution and tracks fresh cycles separately", () => {
    const iterationId = seedIteration();
    const plan0 = startStage(iterationId, 0, "plan");
    passStage(plan0, { contract: true });
    const impl0 = startStage(iterationId, 0, "implement");
    passStage(impl0, { commitSha: "a".repeat(40) });
    const gates0 = startStage(iterationId, 0, "gates");
    const gates0Artifact = {
      ok: false,
      failures: ["seed-sync: [SETUP_QUESTION_KEY_MISMATCH] setupData keys do not match"],
      seedDiagnostics: [{ code: "SETUP_QUESTION_KEY_MISMATCH", path: "setupData", message: "mismatch" }],
    };
    passStage(gates0, gates0Artifact);

    const impl1 = startStage(iterationId, 1, "implement");
    const gatesExec = stage(gates0);
    const impl1Row = stage(impl1);
    expect(impl1Row.trigger_execution_id).toBe(gatesExec.execution_id);
    expect(impl1Row.trigger_kind).toBe("caused_retry");
    expect(impl1Row.cycle_id).toBe(gatesExec.cycle_id);
    const retryEdge = edges().find(
      (edge) => edge.to_execution_id === impl1Row.execution_id && edge.relation === "caused_retry"
    );
    expect(retryEdge?.from_execution_id).toBe(gatesExec.execution_id);

    passStage(impl1, { commitSha: "b".repeat(40) });
    const gates1 = startStage(iterationId, 1, "gates");
    passStage(gates1, { ok: true, failures: [] });
    const review1 = startStage(iterationId, 1, "review");
    passStage(review1, {
      verdict: "correction",
      blockingDefectIds: ["D1"],
      report: { verdict: "correction", defects: [{ id: "D1" }] },
    });

    const impl2 = startStage(iterationId, 2, "implement");
    const reviewExec = stage(review1);
    expect(stage(impl2).trigger_execution_id).toBe(reviewExec.execution_id);
    expect(
      edges().some(
        (edge) =>
          edge.from_execution_id === reviewExec.execution_id &&
          edge.to_execution_id === stage(impl2).execution_id &&
          edge.relation === "caused_retry"
      )
    ).toBe(true);

    const failure = findLatestFailureExecution(iterationId);
    expect(failure?.executionId).toBe(reviewExec.execution_id);
    expect(failure?.stage).toBe("review");

    // Fresh cycle after escalation: attempt resets to 0 but cycle identity and
    // an explicit fresh_cycle_after_escalation edge preserve causality.
    const cycle = startGenerationCycle(iterationId, {
      triggerKind: "retry_escalated",
      triggerFromExecutionId: failure!.executionId,
      reason: "operator retried",
    });
    const planFresh = startStage(iterationId, 0, "plan");
    const planFreshRow = stage(planFresh);
    expect(planFreshRow.cycle_id).toBe(cycle.id);
    expect(planFreshRow.cycle_id).not.toBe(gatesExec.cycle_id);
    expect(planFreshRow.trigger_execution_id).toBe(reviewExec.execution_id);
    expect(planFreshRow.trigger_kind).toBe("retry_escalated");
    expect(
      edges().some(
        (edge) =>
          edge.from_execution_id === reviewExec.execution_id &&
          edge.to_execution_id === planFreshRow.execution_id &&
          edge.relation === "fresh_cycle_after_escalation"
      )
    ).toBe(true);

    // Attempt 0 exists in both cycles with globally unique execution ids.
    const allStages = getDb()
      .prepare("SELECT execution_id, attempt, cycle_id FROM iteration_stages WHERE iteration_id = ?")
      .all(iterationId) as Array<{ execution_id: string; attempt: number; cycle_id: number }>;
    expect(allStages.every((row) => typeof row.execution_id === "string" && row.execution_id.startsWith("ste_"))).toBe(true);
    expect(new Set(allStages.map((row) => row.execution_id)).size).toBe(allStages.length);
    expect(allStages.filter((row) => row.attempt === 0).length).toBeGreaterThan(2);

    // resumePoint reads only the current cycle: not confused by old attempt 0.
    expect(resumePoint(iterationId)).toEqual({ attempt: 0, stage: "plan" });
  });

  test("links stage rows to agent_runs via run_id", () => {
    const iterationId = seedIteration();
    const iteration = getDb()
      .prepare("SELECT organization_id FROM customization_iterations WHERE id = ?")
      .get(iterationId) as { organization_id: number };
    const project = getDb()
      .prepare(
        "INSERT INTO customization_projects (organization_id, name) VALUES (?, 'Lineage') RETURNING id"
      )
      .get(iteration.organization_id) as { id: number };
    const session = getDb()
      .prepare(
        "INSERT INTO customization_sessions (project_id, token_budget) VALUES (?, 100000) RETURNING id"
      )
      .get(project.id) as { id: number };
    const run = getDb()
      .prepare(
        "INSERT INTO agent_runs (session_id, stage, model, attempt, iteration_id) VALUES (?, 'plan', 'm', 0, ?) RETURNING id"
      )
      .get(session.id, iterationId) as { id: number };
    const stageRow = startStage(iterationId, 0, "plan");
    expect(stage(stageRow).run_id).toBeNull();
    linkStageAgentRun(stageRow, run.id);
    expect(stage(stageRow).run_id).toBe(run.id);
    expect(stage(stageRow).execution_id).toMatch(/^ste_/);
  });
});
