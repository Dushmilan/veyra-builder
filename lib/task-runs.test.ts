import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, runMigrations } from "./db";
import {
  finishTaskRun,
  listTaskRuns,
  startTaskRun,
  taskRunIdsForAttempt,
  writeTaskArtifact,
} from "./task-runs";
import type { PlannedTask } from "./task-plan";

const TASK_TEST_DB = join(tmpdir(), `veyra-builder-task-runs-${process.pid}.db`);
const TASK_TEST_DATA = join(tmpdir(), `veyra-builder-task-runs-data-${process.pid}`);
process.env.BUILDER_DB_PATH = TASK_TEST_DB;
process.env.BUILDER_DATA_DIR = TASK_TEST_DATA;

beforeAll(() => {
  closeDb();
  rmSync(TASK_TEST_DB, { force: true });
  rmSync(TASK_TEST_DATA, { recursive: true, force: true });
  runMigrations();
  const db = getDb();
  db.prepare("INSERT INTO organizations (id, slug, name) VALUES (1, 'task-runs-test', 'Task Runs Test')").run();
  db.prepare(
    "INSERT INTO customization_iterations (id, organization_id, status) VALUES (7, 1, 'completed'), (8, 1, 'paused')"
  ).run();
});

afterAll(() => {
  closeDb();
  rmSync(TASK_TEST_DB, { force: true });
  rmSync(TASK_TEST_DATA, { recursive: true, force: true });
});

const TASK: PlannedTask = {
  id: "core-theme",
  title: "Core theme",
  objective: "Apply palette",
  ownedPaths: ["frontend/app/globals.css"],
  affectedPages: ["dashboard"],
  reuseComponents: ["Hero"],
  acceptanceCriteria: ["Accent applied"],
  testDescriptors: [{ kind: "typecheck", target: "frontend", expectation: "Clean tsc" }],
};

describe("task run telemetry and JSON artifacts", () => {
  test("stores per-task attempts with separate edit and mutation accounting", () => {
    const runId = startTaskRun({
      iterationId: 7,
      stageId: null,
      attempt: 0,
      taskId: "core-theme",
      taskIndex: 0,
      taskCount: 3,
      contextChars: 420,
      promptChars: 1200,
    });
    const artifact = writeTaskArtifact({
      iterationId: 7,
      slug: "task-org",
      kind: "iteration",
      attempt: 0,
      stageId: null,
      taskRunId: runId,
      task: TASK,
      contextChars: 420,
      promptChars: 1200,
      status: "success",
      commitSha: "a".repeat(40),
      durationMs: 1500,
      usage: { input: 100, output: 20, total: 120 },
      telemetry: {
        toolCalls: 6,
        editToolCalls: 1,
        effectiveEditCalls: 2,
        mutationEvents: 2,
        mutationPaths: ["frontend/app/globals.css", "frontend/app/layout.tsx"],
      },
    });
    finishTaskRun(runId, {
      status: "success",
      commitSha: "a".repeat(40),
      durationMs: 1500,
      usage: { input: 100, output: 20, total: 120 },
      telemetry: {
        toolCalls: 6,
        editToolCalls: 1,
        effectiveEditCalls: 2,
        mutationEvents: 2,
        mutationPaths: ["frontend/app/globals.css", "frontend/app/layout.tsx"],
      },
      artifactPath: artifact.path,
    });

    const rows = listTaskRuns(7, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: runId,
      taskId: "core-theme",
      taskIndex: 0,
      taskCount: 3,
      status: "success",
      commitSha: "a".repeat(40),
      contextChars: 420,
      promptChars: 1200,
      durationMs: 1500,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      toolCalls: 6,
      editToolCalls: 1,
      effectiveEditCalls: 2,
      mutationEvents: 2,
      mutationPaths: ["frontend/app/globals.css", "frontend/app/layout.tsx"],
      artifactPath: artifact.path,
    });
    expect(taskRunIdsForAttempt(7, 0)).toEqual([runId]);
    expect(existsSync(artifact.path)).toBe(true);
    const parsed = JSON.parse(readFileSync(artifact.path, "utf8"));
    expect(parsed).toMatchObject({
      iterationId: 7,
      attempt: 0,
      taskRunId: runId,
      status: "success",
      task: { id: "core-theme", testDescriptors: TASK.testDescriptors },
      telemetry: { editToolCalls: 1, mutationEvents: 2 },
    });
  });

  test("records failed task attempts and keeps attempts separate", () => {
    const failedId = startTaskRun({
      iterationId: 8,
      stageId: null,
      attempt: 1,
      taskId: "integration",
      taskIndex: 2,
      taskCount: 3,
      contextChars: 300,
      promptChars: 900,
    });
    finishTaskRun(failedId, {
      status: "failed",
      durationMs: 50,
      error: "agent failed: boom",
    });
    const rows = listTaskRuns(8);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "failed",
      taskId: "integration",
      error: "agent failed: boom",
      commitSha: null,
    });
    expect(listTaskRuns(8, 0)).toEqual([]);
  });
});
