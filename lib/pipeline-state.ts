import { randomUUID } from "node:crypto";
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

interface CycleRow {
  id: number;
  cycle_id: string;
  iteration_id: number;
  cycle_number: number;
  trigger_kind: string;
  trigger_from_execution_id: string | null;
  spec_revision_id: number | null;
  status: string;
  reason: string | null;
}

export interface StageExecutionTrigger {
  triggerExecutionId?: string | null;
  triggerKind?: string | null;
  specRevisionId?: number | null;
  /** Allow non-canonical stage names such as `override`. */
  allowCustomStage?: boolean;
}

export interface GenerationCycle {
  id: number;
  cycleId: string;
  iterationId: number;
  cycleNumber: number;
  triggerKind: string;
  triggerFromExecutionId: string | null;
  specRevisionId: number | null;
  status: string;
}

function newCycleId(): string {
  return `gen_${randomUUID().replace(/-/g, "")}`;
}

function newStageExecutionId(): string {
  return `ste_${randomUUID().replace(/-/g, "")}`;
}

function mapCycle(row: CycleRow): GenerationCycle {
  return {
    id: row.id,
    cycleId: row.cycle_id,
    iterationId: row.iteration_id,
    cycleNumber: row.cycle_number,
    triggerKind: row.trigger_kind,
    triggerFromExecutionId: row.trigger_from_execution_id,
    specRevisionId: row.spec_revision_id,
    status: row.status,
  };
}

function cycleRowForIteration(db: Database.Database, iterationId: number): CycleRow | null {
  const iter = db
    .prepare("SELECT current_cycle_id FROM customization_iterations WHERE id = ?")
    .get(iterationId) as { current_cycle_id: number | null } | undefined;
  if (!iter || iter.current_cycle_id === null) return null;
  const row = db
    .prepare("SELECT * FROM generation_cycles WHERE id = ?")
    .get(iter.current_cycle_id) as CycleRow | undefined;
  return row ?? null;
}

/** Parse artifact JSON quickly without throwing on malformed legacy data. */
function parseArtifactForFailure(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * A stage row can be marked passed even when its artifact records a
 * correction trigger (gates ok=false, review blocking defects). Treat both
 * status=failed and those artifact failures as retry causes.
 */
export function stageArtifactIndicatesFailure(
  stage: string,
  artifact: Record<string, unknown> | null,
  status?: string
): boolean {
  if (status === "failed") return true;
  if (!artifact) return false;
  if (stage === "gates") {
    const failures = artifact.failures;
    return artifact.ok === false || (Array.isArray(failures) && failures.length > 0);
  }
  if (stage === "review") {
    const blocking = artifact.blockingDefectIds;
    return (
      artifact.acceptanceFailed === true ||
      artifact.verdict === "correction" ||
      (Array.isArray(blocking) && blocking.length > 0)
    );
  }
  return false;
}

export interface FailedStageExecution {
  stageId: number;
  executionId: string;
  stage: string;
  attempt: number;
  cycleId: number;
}

/**
 * Most recent failure stage execution for an iteration, optionally limited to
 * rows before a given attempts boundary/cycle. Used to link retries and fresh
 * cycles to the exact failure that caused them.
 */
export function findLatestFailureExecution(
  iterationId: number,
  opts: { beforeStageId?: number; cycleId?: number | null } = {}
): FailedStageExecution | null {
  runMigrations();
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, execution_id, stage, attempt, status, artifact_json, cycle_id
         FROM iteration_stages
        WHERE iteration_id = ?
          AND execution_id IS NOT NULL
          ${opts.cycleId !== undefined && opts.cycleId !== null ? "AND cycle_id = ?" : ""}
          ${opts.beforeStageId !== undefined ? "AND id < ?" : ""}
        ORDER BY id DESC`
    )
    .all(
      iterationId,
      ...(opts.cycleId !== undefined && opts.cycleId !== null ? [opts.cycleId] : []),
      ...(opts.beforeStageId !== undefined ? [opts.beforeStageId] : [])
    ) as Array<{
    id: number;
    execution_id: string;
    stage: string;
    attempt: number;
    status: string;
    artifact_json: string | null;
    cycle_id: number | null;
  }>;
  for (const row of rows) {
    const artifact = parseArtifactForFailure(row.artifact_json);
    if (stageArtifactIndicatesFailure(row.stage, artifact, row.status)) {
      return {
        stageId: row.id,
        executionId: row.execution_id,
        stage: row.stage,
        attempt: row.attempt,
        cycleId: row.cycle_id ?? 0,
      };
    }
  }
  return null;
}

export function getCurrentGenerationCycle(iterationId: number): GenerationCycle | null {
  runMigrations();
  const row = cycleRowForIteration(getDb(), iterationId);
  return row ? mapCycle(row) : null;
}

/**
 * Create a fresh generation cycle (retryEscalated / operator retry). Attempt
 * numbers can legally restart at 0 because every stage row also carries this
 * cycle identity.
 */
export function startGenerationCycle(
  iterationId: number,
  opts: {
    triggerKind?: string;
    triggerFromExecutionId?: string | null;
    specRevisionId?: number | null;
    reason?: string | null;
  } = {}
): GenerationCycle {
  runMigrations();
  if (!getIterationRow(iterationId)) throw new Error(`unknown iteration id ${iterationId}`);
  const db = getDb();
  const create = db.transaction((): GenerationCycle => {
    const max = db
      .prepare("SELECT MAX(cycle_number) AS n FROM generation_cycles WHERE iteration_id = ?")
      .get(iterationId) as { n: number | null };
    const cycleNumber = (max.n ?? 0) + 1;
    const cycleId = newCycleId();
    const inserted = db
      .prepare(
        `INSERT INTO generation_cycles
           (cycle_id, iteration_id, cycle_number, trigger_kind, trigger_from_execution_id, spec_revision_id, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING *`
      )
      .get(
        cycleId,
        iterationId,
        cycleNumber,
        opts.triggerKind ?? "retry",
        opts.triggerFromExecutionId ?? null,
        opts.specRevisionId ?? null,
        opts.reason ?? null
      ) as CycleRow;
    db.prepare("UPDATE customization_iterations SET current_cycle_id = ? WHERE id = ?").run(
      inserted.id,
      iterationId
    );
    return mapCycle(inserted);
  });
  return create();
}

function ensureCycleForStage(
  db: Database.Database,
  iterationId: number,
  opts: StageExecutionTrigger
): CycleRow {
  const existing = cycleRowForIteration(db, iterationId);
  if (existing) return existing;
  // Legacy iterations only get a cycle lazily when their next stage starts.
  const max = db
    .prepare("SELECT MAX(cycle_number) AS n FROM generation_cycles WHERE iteration_id = ?")
    .get(iterationId) as { n: number | null };
  const cycleNumber = (max.n ?? 0) + 1;
  const cycleId = newCycleId();
  const inserted = db
    .prepare(
      `INSERT INTO generation_cycles
         (cycle_id, iteration_id, cycle_number, trigger_kind, trigger_from_execution_id, spec_revision_id)
       VALUES (?, ?, ?, ?, ?, ?)
       RETURNING *`
    )
    .get(
      cycleId,
      iterationId,
      cycleNumber,
      opts.triggerKind ?? "initial",
      opts.triggerExecutionId ?? null,
      opts.specRevisionId ?? null
    ) as CycleRow;
  db.prepare("UPDATE customization_iterations SET current_cycle_id = ? WHERE id = ?").run(
    inserted.id,
    iterationId
  );
  return inserted;
}

export function recordStageExecutionEdge(args: {
  fromStageId?: number | null;
  toStageId?: number | null;
  fromExecutionId: string;
  toExecutionId: string;
  relation: string;
}): void {
  try {
    runMigrations();
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO stage_execution_edges
           (from_stage_id, to_stage_id, from_execution_id, to_execution_id, relation)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        args.fromStageId ?? null,
        args.toStageId ?? null,
        args.fromExecutionId,
        args.toExecutionId,
        args.relation
      );
  } catch {
    // Lineage is best-effort after the stage row itself; never block a stage.
  }
}

/** Populate iteration_stages.run_id for an agent turn that ran this stage. */
export function linkStageAgentRun(stageId: number, agentRunId: number): void {
  try {
    runMigrations();
    getDb()
      .prepare("UPDATE iteration_stages SET run_id = ? WHERE id = ?")
      .run(agentRunId, stageId);
  } catch {
    // Telemetry link is best-effort.
  }
}

export function getStageExecutionId(stageId: number): string | null {
  runMigrations();
  const row = getDb()
    .prepare("SELECT execution_id FROM iteration_stages WHERE id = ?")
    .get(stageId) as { execution_id?: string | null } | undefined;
  return row?.execution_id ?? null;
}

/**
 * Open a stage: insert its `running` write-ahead row and point the
 * iteration's `phase`/`attempt` at it. Returns the stage row id.
 *
 * Also assigns a globally unique execution_id and cycle_id, and records
 * explicit causal edges: retries link to the latest failed gates/review
 * execution; consecutive stages in the same attempt get a `follows_stage`
 * edge; fresh cycles link back to the causing failure.
 */
export function startStage(
  iterationId: number,
  attempt: number,
  stage: string,
  opts: StageExecutionTrigger = {}
): number {
  checkAttempt(attempt);
  if (
    !(ITERATION_STAGES as readonly string[]).includes(stage) &&
    !opts.allowCustomStage
  ) {
    throw new Error(`unknown iteration stage ${JSON.stringify(stage)}`);
  }
  if (!getIterationRow(iterationId)) throw new Error(`unknown iteration id ${iterationId}`);
  const db = getDb();
  const insert = db.transaction((): number => {
    const cycle = ensureCycleForStage(db, iterationId, opts);
    const executionId = newStageExecutionId();
    const failure = findLatestFailureExecution(iterationId, { cycleId: cycle.id });
    const cycleTrigger =
      cycle.trigger_from_execution_id && stage === "plan" && attempt === 0
        ? cycle.trigger_from_execution_id
        : null;
    const triggerExecutionId =
      opts.triggerExecutionId ?? cycleTrigger ?? failure?.executionId ?? null;
    const triggerKind =
      opts.triggerKind ??
      (cycleTrigger
        ? cycle.trigger_kind
        : failure && attempt > 0
          ? "caused_retry"
          : null);
    const previous = db
      .prepare(
        `SELECT id, execution_id, stage FROM iteration_stages
          WHERE iteration_id = ? AND cycle_id = ? AND attempt = ?
          ORDER BY id DESC LIMIT 1`
      )
      .get(iterationId, cycle.id, attempt) as
      | { id: number; execution_id: string | null; stage: string }
      | undefined;
    const row = db
      .prepare(
        `INSERT INTO iteration_stages
           (iteration_id, attempt, stage, status, execution_id, cycle_id,
            trigger_execution_id, trigger_kind)
         VALUES (?, ?, ?, 'running', ?, ?, ?, ?)
         RETURNING id`
      )
      .get(
        iterationId,
        attempt,
        stage,
        executionId,
        cycle.id,
        triggerExecutionId,
        triggerKind
      ) as { id: number };
    if (triggerExecutionId && triggerExecutionId !== executionId) {
      const triggerRow = db
        .prepare("SELECT id FROM iteration_stages WHERE execution_id = ?")
        .get(triggerExecutionId) as { id: number } | undefined;
      const relation = cycleTrigger
        ? "fresh_cycle_after_escalation"
        : "caused_retry";
      recordStageExecutionEdge({
        fromStageId: triggerRow?.id ?? null,
        toStageId: row.id,
        fromExecutionId: triggerExecutionId,
        toExecutionId: executionId,
        relation,
      });
    }
    if (previous?.execution_id && previous.stage !== stage) {
      recordStageExecutionEdge({
        fromStageId: previous.id,
        toStageId: row.id,
        fromExecutionId: previous.execution_id,
        toExecutionId: executionId,
        relation: "follows_stage",
      });
    }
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
  // Newer DBs have a current generation cycle; restrict resume lookup to it
  // so a fresh cycle that reset attempt=0 never inherits old-cycle stages.
  const cycle = getDb()
    .prepare("SELECT current_cycle_id FROM customization_iterations WHERE id = ?")
    .get(iterationId) as { current_cycle_id?: number | null } | undefined;
  const currentAttempt = typeof iteration.attempt === "number" ? iteration.attempt : 0;
  const cycleFilter =
    cycle?.current_cycle_id !== null && cycle?.current_cycle_id !== undefined
      ? "cycle_id = ?"
      : "cycle_id IS NULL";
  const rows = getDb()
    .prepare(
      `SELECT stage, status FROM iteration_stages
        WHERE iteration_id = ? AND attempt = ? AND ${cycleFilter}
        ORDER BY id ASC`
    )
    .all(
      ...(cycle?.current_cycle_id !== null && cycle?.current_cycle_id !== undefined
        ? [iterationId, currentAttempt, cycle.current_cycle_id]
        : [iterationId, currentAttempt])
    ) as { stage: string; status: string }[];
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
