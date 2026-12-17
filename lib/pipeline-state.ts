import type Database from "better-sqlite3";
import { getDb, runMigrations } from "./db";

/**
 * Multi-agent pipeline persistence: the iteration status machine and the
 * write-ahead `iteration_stages` rows (migration 000009, spec §Persistence).
 *
 * Status machine: queued → running → paused|escalated|completed|failed,
 * paused → running (explicit resume), escalated → running (operator
 * retry). Terminal: completed, failed. The transition table here is the
 * enforcement point — same convention as lib/specs.ts / lib/feedback.ts
 * (no CHECK constraint; illegal transitions throw).
 *
 * Stages are write-ahead: `startStage` inserts a `running` row before the
 * stage runs, `passStage`/`failStage` finish it. Resume = the first stage
 * (canonical pipeline order plan → … → promote) in the current attempt
 * whose latest row is missing or not `passed` (a never-started stage is
 * non-passed, so a between-stages pause still resumes); a rerun inserts a
 * fresh row, so the latest row per stage is the stage's current state.
 * The iteration's `attempt` column is authoritative for "current attempt".
 */

export const ITERATION_STATUSES = ["queued", "running", "paused", "escalated", "completed", "failed"] as const;

export type IterationStatus = (typeof ITERATION_STATUSES)[number];

/** Legal transitions out of each status (terminal: none). */
export const ITERATION_TRANSITIONS: Record<IterationStatus, IterationStatus[]> = {
  queued: ["running", "failed"],
  running: ["paused", "escalated", "completed", "failed"],
  paused: ["running", "failed"],
  escalated: ["running"],
  completed: [],
  failed: [],
};

export function isIterationStatus(value: unknown): value is IterationStatus {
  return (ITERATION_STATUSES as readonly unknown[]).includes(value);
}

/** True when `to` is a legal move out of `from`. */
export function canTransitionIteration(from: IterationStatus, to: IterationStatus): boolean {
  const allowed = (ITERATION_TRANSITIONS as Record<string, IterationStatus[]>)[from];
  return allowed ? allowed.includes(to) : false;
}

/** Pipeline stages in canonical execution order (spec §Pipeline). */
export const ITERATION_STAGES = ["plan", "implement", "gates", "stage", "capture", "review", "promote"] as const;

export type IterationStage = (typeof ITERATION_STAGES)[number];

type JsonPatchValue = string | Record<string, unknown> | unknown[] | null;

/**
 * Columns a transition may set alongside the status change. Both camelCase
 * (house style for JS inputs) and snake_case (column names) keys are
 * accepted; any other key throws rather than being silently dropped.
 */
export interface IterationPatch {
  phase?: string | null;
  attempt?: number;
  plannerSpecJson?: JsonPatchValue;
  planner_spec_json?: JsonPatchValue;
  reviewJson?: JsonPatchValue;
  review_json?: JsonPatchValue;
  error?: string | null;
  versionId?: number | null;
  version_id?: number | null;
}

interface IterationRow {
  id: number;
  status: string;
  phase: string | null;
  attempt: number;
  planner_spec_json: string | null;
  review_json: string | null;
  error: string | null;
  version_id: number | null;
}

function getIterationRow(id: number): IterationRow | null {
  runMigrations();
  const row = getDb().prepare("SELECT * FROM customization_iterations WHERE id = ?").get(id) as
    | IterationRow
    | undefined;
  return row ?? null;
}

function toArtifactJson(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  const json = JSON.stringify(value);
  return json === undefined ? null : json;
}

function checkAttempt(attempt: unknown): number {
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 0) {
    throw new Error(`attempt must be a non-negative integer, got ${JSON.stringify(attempt)}`);
  }
  return attempt;
}

/** Validate a patch into `[column, value]` pairs before anything is written. */
function patchAssignments(patch: IterationPatch): [string, unknown][] {
  const allowed = new Set([
    "phase",
    "attempt",
    "plannerSpecJson",
    "planner_spec_json",
    "reviewJson",
    "review_json",
    "error",
    "versionId",
    "version_id",
  ]);
  for (const key of Object.keys(patch)) {
    if (!allowed.has(key)) throw new Error(`unknown iteration patch field ${JSON.stringify(key)}`);
  }
  const out: [string, unknown][] = [];
  if (patch.phase !== undefined) {
    if (patch.phase !== null && typeof patch.phase !== "string") {
      throw new Error("iteration phase must be a string or null");
    }
    out.push(["phase", patch.phase]);
  }
  if (patch.attempt !== undefined) out.push(["attempt", checkAttempt(patch.attempt)]);
  const planner = patch.planner_spec_json !== undefined ? patch.planner_spec_json : patch.plannerSpecJson;
  if (planner !== undefined) out.push(["planner_spec_json", toArtifactJson(planner)]);
  const review = patch.review_json !== undefined ? patch.review_json : patch.reviewJson;
  if (review !== undefined) out.push(["review_json", toArtifactJson(review)]);
  if (patch.error !== undefined) {
    if (patch.error !== null && typeof patch.error !== "string") {
      throw new Error("iteration error must be a string or null");
    }
    out.push(["error", patch.error]);
  }
  const versionId = patch.version_id !== undefined ? patch.version_id : patch.versionId;
  if (versionId !== undefined) {
    if (versionId !== null && (typeof versionId !== "number" || !Number.isInteger(versionId) || versionId < 0)) {
      throw new Error(`versionId must be a non-negative integer or null, got ${JSON.stringify(versionId)}`);
    }
    out.push(["version_id", versionId]);
  }
  return out;
}

const NOW = "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";

/**
 * Close every still-running `iteration_stages` row for one iteration with a
 * terminal `failed` status, a `finished_at`, and a closure note appended to
 * any original error. `artifact_json` and existing error text are preserved.
 * Returns the affected (or, under dryRun, would-be-affected) stage ids.
 * Idempotent: already-closed rows never match again.
 */
function closeOpenStageRows(
  db: Database.Database,
  iterationId: number,
  note: string,
  dryRun: boolean
): number[] {
  const rows = db
    .prepare(
      "SELECT id FROM iteration_stages WHERE iteration_id = ? AND status = 'running' ORDER BY id"
    )
    .all(iterationId) as { id: number }[];
  const ids = rows.map((row) => row.id);
  if (dryRun || ids.length === 0) return ids;
  db.prepare(
    `UPDATE iteration_stages
        SET status = 'failed',
            finished_at = ${NOW},
            error = CASE
              WHEN error IS NULL OR trim(error) = '' THEN ?
              WHEN instr(error, ?) > 0 THEN error
              ELSE error || '; ' || ?
            END
      WHERE iteration_id = ? AND status = 'running'`
  ).run(note, note, note, iterationId);
  return ids;
}

/**
 * Public stale-stage cleanup seam used by boot recovery. Appends `note` to
 * every open stage's existing error (preserving original details/artifacts),
 * marks it failed, and stamps finished_at. `dryRun` only reports ids.
 */
export function closeOpenStages(
  iterationId: number,
  note: string,
  opts: { dryRun?: boolean } = {}
): number[] {
  const trimmed = typeof note === "string" ? note.trim() : "";
  if (!trimmed) throw new Error("closeOpenStages requires a non-empty note");
  if (!getIterationRow(iterationId)) throw new Error(`unknown iteration id ${iterationId}`);
  const db = getDb();
  return db.transaction(() =>
    closeOpenStageRows(db, iterationId, trimmed, opts.dryRun ?? false)
  )();
}

function stageClosureNote(to: IterationStatus, patch: IterationPatch): string {
  const reason =
    typeof patch.error === "string" && patch.error.trim().length > 0
      ? patch.error.trim()
      : null;
  return reason
    ? `iteration transitioned to ${to}: ${reason}`
    : `iteration transitioned to ${to} before the stage finished`;
}

/**
 * Move one iteration through the status machine, optionally patching
 * pipeline columns in the same UPDATE. Throws on an unknown id, an
 * unknown target status, an illegal transition, or an invalid patch —
 * in every failure case the row is left unchanged. Leaving `running`
 * (pause/escalate/complete/cancel/fail outside a stage helper) also
 * closes any still-running child stages for the iteration.
 */
export function transitionIteration(id: number, to: IterationStatus, patch: IterationPatch = {}): void {
  if (!isIterationStatus(to)) {
    throw new Error(`unknown iteration status ${JSON.stringify(to)}`);
  }
  const current = getIterationRow(id);
  if (!current) throw new Error(`unknown iteration id ${id}`);
  if (!isIterationStatus(current.status)) {
    throw new Error(`iteration ${id} has unknown status ${JSON.stringify(current.status)}`);
  }
  if (!canTransitionIteration(current.status, to)) {
    throw new Error(`illegal iteration transition ${current.status} -> ${to}`);
  }
  const assignments = patchAssignments(patch);
  const sets = ["status = ?", ...assignments.map(([col]) => `${col} = ?`)];
  runMigrations();
  const db = getDb();
  const apply = db.transaction(() => {
    db.prepare(`UPDATE customization_iterations SET ${sets.join(", ")} WHERE id = ?`).run(
      to,
      ...assignments.map(([, value]) => value),
      id
    );
    if (to !== "running") {
      closeOpenStageRows(db, id, stageClosureNote(to, patch), false);
    }
  });
  apply();
}

/**
 * Open a stage: insert its `running` write-ahead row and point the
 * iteration's `phase`/`attempt` at it. Returns the stage row id.
 */
export function startStage(iterationId: number, attempt: number, stage: string): number {
  checkAttempt(attempt);
  if (!(ITERATION_STAGES as readonly string[]).includes(stage)) {
    throw new Error(`unknown iteration stage ${JSON.stringify(stage)}`);
  }
  if (!getIterationRow(iterationId)) throw new Error(`unknown iteration id ${iterationId}`);
  const db = getDb();
  const insert = db.transaction((): number => {
    const row = db
      .prepare(
        "INSERT INTO iteration_stages (iteration_id, attempt, stage, status) VALUES (?, ?, ?, 'running') RETURNING id"
      )
      .get(iterationId, attempt, stage) as { id: number };
    db.prepare("UPDATE customization_iterations SET phase = ?, attempt = ? WHERE id = ?").run(
      stage,
      attempt,
      iterationId
    );
    return row.id;
  });
  return insert();
}

interface StageRow {
  id: number;
  iteration_id: number;
  attempt: number;
  stage: string;
  status: string;
}

function getStageRow(stageId: number): StageRow {
  runMigrations();
  const row = getDb().prepare("SELECT * FROM iteration_stages WHERE id = ?").get(stageId) as
    | StageRow
    | undefined;
  if (!row) throw new Error(`unknown iteration stage id ${stageId}`);
  return row;
}

/** Mark a stage passed, storing its artifact (objects are JSON-encoded). */
export function passStage(stageId: number, artifact?: unknown): void {
  getStageRow(stageId);
  runMigrations();
  getDb()
    .prepare(`UPDATE iteration_stages SET status = 'passed', artifact_json = ?, finished_at = ${NOW} WHERE id = ?`)
    .run(toArtifactJson(artifact), stageId);
}

/**
 * Mark a stage failed, recording the error text and (when provided) a
 * failure artifact such as a preserved-worktree snapshot reference. When
 * `artifact` is omitted the row's artifact_json is left untouched.
 */
export function failStage(stageId: number, error: string, artifact?: unknown): void {
  getStageRow(stageId);
  const raw: unknown = error;
  const message =
    raw instanceof Error ? raw.message : typeof raw === "string" ? raw : String(raw ?? "");
  runMigrations();
  if (artifact === undefined) {
    getDb()
      .prepare(`UPDATE iteration_stages SET status = 'failed', error = ?, finished_at = ${NOW} WHERE id = ?`)
      .run(message, stageId);
  } else {
    getDb()
      .prepare(
        `UPDATE iteration_stages SET status = 'failed', error = ?, artifact_json = ?, finished_at = ${NOW} WHERE id = ?`
      )
      .run(message, toArtifactJson(artifact), stageId);
  }
}

/**
 * The stage an explicit resume should rerun: in the iteration's current
 * attempt (`iteration.attempt`, authoritative), the first stage in
 * canonical order whose latest row is missing or not `passed`. Null only
 * for an unknown iteration or when all seven stages passed.
 */
export function resumePoint(iterationId: number): { attempt: number; stage: string } | null {
  const iteration = getIterationRow(iterationId);
  if (!iteration) return null;
  const currentAttempt = typeof iteration.attempt === "number" ? iteration.attempt : 0;
  const rows = getDb()
    .prepare(
      "SELECT stage, status FROM iteration_stages WHERE iteration_id = ? AND attempt = ? ORDER BY id ASC"
    )
    .all(iterationId, currentAttempt) as { stage: string; status: string }[];
  // Latest row per stage wins: a rerun supersedes its earlier failed row.
  const latestStatusByStage = new Map<string, string>();
  for (const row of rows) latestStatusByStage.set(row.stage, row.status);
  for (const stage of ITERATION_STAGES) {
    // Corrections never write a plan row: they reuse attempt 0's validated
    // contract. A persisted contract is therefore the implicit passed-plan
    // artifact for attempts 1–2; without this credit resume restarts at plan
    // and reruns implement plus every downstream stage.
    if (stage === "plan" && currentAttempt > 0 && iteration.planner_spec_json) continue;
    if (latestStatusByStage.get(stage) !== "passed") return { attempt: currentAttempt, stage };
  }
  return null;
}
