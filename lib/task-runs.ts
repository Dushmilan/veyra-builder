import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDb, runMigrations } from "./db";
import { dataDir } from "./git";
import type { PlannedTask, TestDescriptor } from "./task-plan";
import type { NormalizedUsage } from "./tokens";

/**
 * Per-task implement telemetry plus JSON task artifacts (P1).
 *
 * SQLite `iteration_task_runs` holds queryable attempt state (status, commit,
 * duration, tokens, tool/edit/mutation counts) tied to the iteration, attempt
 * and write-ahead implement stage row. A bounded JSON artifact per task turn
 * is written under `data/task-runs/` for full prompt/context metadata and
 * structured test descriptors. DB writes are authoritative; artifact writes
 * are best-effort and reported back as a path.
 */

export interface TaskRunStartInput {
  iterationId: number;
  stageId: number | null;
  attempt: number;
  taskId: string;
  taskIndex: number;
  taskCount: number;
  contextChars: number;
  promptChars: number;
}

export interface TaskRunTelemetry {
  toolCalls?: number;
  /** Raw edit-tool event count (edit/write/patch tool names). */
  editToolCalls?: number;
  /** Effective edit count: observed mutations win over edit-tool events. */
  effectiveEditCalls?: number;
  mutationEvents?: number;
  mutationPaths?: string[];
}

export interface TaskRunFinishInput {
  status: "success" | "failed";
  commitSha?: string | null;
  durationMs?: number | null;
  usage?: NormalizedUsage | null;
  telemetry?: TaskRunTelemetry | null;
  artifactPath?: string | null;
  error?: string | null;
}

export interface TaskRunRow {
  id: number;
  iterationId: number;
  stageId: number | null;
  attempt: number;
  taskId: string;
  taskIndex: number;
  taskCount: number;
  status: string;
  commitSha: string | null;
  contextChars: number | null;
  promptChars: number | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  toolCalls: number | null;
  editToolCalls: number | null;
  effectiveEditCalls: number | null;
  mutationEvents: number | null;
  mutationPaths: string[];
  artifactPath: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

interface TaskRunDbRow {
  id: number;
  iteration_id: number;
  stage_id: number | null;
  attempt: number;
  task_id: string;
  task_index: number;
  task_count: number;
  status: string;
  commit_sha: string | null;
  context_chars: number | null;
  prompt_chars: number | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  tool_calls: number | null;
  edit_tool_calls: number | null;
  effective_edit_calls: number | null;
  mutation_events: number | null;
  mutation_paths_json: string | null;
  artifact_path: string | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

function parsePaths(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function mapRow(row: TaskRunDbRow): TaskRunRow {
  return {
    id: row.id,
    iterationId: row.iteration_id,
    stageId: row.stage_id,
    attempt: row.attempt,
    taskId: row.task_id,
    taskIndex: row.task_index,
    taskCount: row.task_count,
    status: row.status,
    commitSha: row.commit_sha,
    contextChars: row.context_chars,
    promptChars: row.prompt_chars,
    durationMs: row.duration_ms,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    totalTokens: row.total_tokens,
    toolCalls: row.tool_calls,
    editToolCalls: row.edit_tool_calls,
    effectiveEditCalls: row.effective_edit_calls,
    mutationEvents: row.mutation_events,
    mutationPaths: parsePaths(row.mutation_paths_json),
    artifactPath: row.artifact_path,
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function startTaskRun(input: TaskRunStartInput): number {
  runMigrations();
  const row = getDb()
    .prepare(
      `INSERT INTO iteration_task_runs
         (iteration_id, stage_id, attempt, task_id, task_index, task_count,
          status, context_chars, prompt_chars, started_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)
       RETURNING id`
    )
    .get(
      input.iterationId,
      input.stageId,
      input.attempt,
      input.taskId,
      input.taskIndex,
      input.taskCount,
      input.contextChars,
      input.promptChars,
      new Date().toISOString()
    ) as { id: number };
  return row.id;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
}

export function finishTaskRun(id: number, input: TaskRunFinishInput): void {
  runMigrations();
  const telemetry = input.telemetry ?? null;
  const usage = input.usage ?? null;
  getDb()
    .prepare(
      `UPDATE iteration_task_runs SET
         status = ?,
         commit_sha = ?,
         duration_ms = ?,
         input_tokens = ?,
         output_tokens = ?,
         total_tokens = ?,
         tool_calls = ?,
         edit_tool_calls = ?,
         effective_edit_calls = ?,
         mutation_events = ?,
         mutation_paths_json = ?,
         artifact_path = ?,
         error = ?,
         finished_at = ?
       WHERE id = ?`
    )
    .run(
      input.status,
      input.commitSha ?? null,
      finiteOrNull(input.durationMs),
      finiteOrNull(usage?.input),
      finiteOrNull(usage?.output),
      finiteOrNull(usage?.total),
      finiteOrNull(telemetry?.toolCalls),
      finiteOrNull(telemetry?.editToolCalls),
      finiteOrNull(telemetry?.effectiveEditCalls),
      finiteOrNull(telemetry?.mutationEvents),
      JSON.stringify(telemetry?.mutationPaths ?? []),
      input.artifactPath ?? null,
      input.error ? String(input.error).slice(0, 4000) : null,
      new Date().toISOString(),
      id
    );
}

export function listTaskRuns(iterationId: number, attempt?: number): TaskRunRow[] {
  runMigrations();
  const rows = (
    attempt === undefined
      ? getDb()
          .prepare(
            `SELECT * FROM iteration_task_runs
             WHERE iteration_id = ?
             ORDER BY attempt, task_index, id`
          )
          .all(iterationId)
      : getDb()
          .prepare(
            `SELECT * FROM iteration_task_runs
             WHERE iteration_id = ? AND attempt = ?
             ORDER BY task_index, id`
          )
          .all(iterationId, attempt)
  ) as TaskRunDbRow[];
  return rows.map(mapRow);
}

export function taskRunIdsForAttempt(iterationId: number, attempt: number): number[] {
  return listTaskRuns(iterationId, attempt).map((row) => row.id);
}

export interface TaskArtifactInput {
  iterationId: number;
  slug: string;
  kind: string;
  attempt: number;
  stageId: number | null;
  taskRunId: number;
  task: PlannedTask;
  contextChars: number;
  promptChars: number;
  status: "success" | "failed";
  commitSha?: string | null;
  durationMs?: number | null;
  usage?: NormalizedUsage | null;
  telemetry?: TaskRunTelemetry | null;
  error?: string | null;
  contextPacketSha256?: string | null;
  promptSha256?: string | null;
}

export interface TaskArtifactResult {
  path: string;
  sha256: string;
}

function safeFileToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "task";
}

/**
 * Write one bounded JSON task artifact and return its path + content hash.
 * Callers wrap this best-effort: a failed artifact write never fails a stage.
 */
export function writeTaskArtifact(input: TaskArtifactInput): TaskArtifactResult {
  const dir = join(dataDir(), "task-runs", String(input.iterationId), `attempt-${input.attempt}`);
  mkdirSync(dir, { recursive: true });
  const filename = `${String(input.taskRunId).padStart(3, "0")}-${safeFileToken(input.task.id)}.json`;
  const path = join(dir, filename);
  const body = {
    schemaVersion: 1,
    recordedAt: new Date().toISOString(),
    iterationId: input.iterationId,
    slug: input.slug,
    kind: input.kind,
    attempt: input.attempt,
    stageId: input.stageId,
    taskRunId: input.taskRunId,
    task: {
      id: input.task.id,
      title: input.task.title,
      objective: input.task.objective,
      ownedPaths: input.task.ownedPaths,
      affectedPages: input.task.affectedPages,
      reuseComponents: input.task.reuseComponents,
      acceptanceCriteria: input.task.acceptanceCriteria,
      testDescriptors: input.task.testDescriptors as TestDescriptor[],
    },
    status: input.status,
    commitSha: input.commitSha ?? null,
    contextChars: input.contextChars,
    promptChars: input.promptChars,
    contextPacketSha256: input.contextPacketSha256 ?? null,
    promptSha256: input.promptSha256 ?? null,
    durationMs: finiteOrNull(input.durationMs),
    usage: input.usage ?? null,
    telemetry: input.telemetry ?? null,
    error: input.error ?? null,
  };
  const json = JSON.stringify(body, null, 2);
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, json, "utf8");
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
  const sha256 = createHash("sha256").update(json, "utf8").digest("hex");
  return { path, sha256 };
}
