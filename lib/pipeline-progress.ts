import { getDb, runMigrations } from "./db";
import { agentTimeoutMs, type AgentRole } from "./models";
import { resumePoint } from "./pipeline-state";

/**
 * Live pipeline progress / pause-resume diagnostics (issue #5).
 *
 * Read-only derivation over the existing persistence:
 *  - `customization_iterations` (status/phase/attempt/version_id/error),
 *  - `iteration_stages` (write-ahead stage rows with started/finished/error),
 *  - `agent_runs` (per-turn stage/model/status/timeout/activity telemetry),
 *  - `preview_versions` (candidate lifecycle state).
 *
 * Everything is recomputed on read from SQLite (elapsed time is against the
 * caller's clock), so the status API reflects live progress while running
 * and naturally survives pause/resume/restart transitions without an
 * in-memory cache. Missing/older telemetry columns surface as null rather
 * than fabricated zeroes.
 */

export type PauseReasonCode =
  | "apply"
  | "plan"
  | "implement"
  | "gates"
  | "stage"
  | "capture"
  | "review"
  | "promote"
  | "override"
  | "restart"
  | "unknown";

export interface PipelineAgentActivity {
  runId: number | null;
  stage: string | null;
  model: string | null;
  attempt: number | null;
  status: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastActivityAt: string | null;
  durationMs: number | null;
  timeoutMs: number | null;
  toolCalls: number | null;
  editCalls: number | null;
  error: string | null;
}

export interface PipelineTiming {
  source: "agent" | "stage" | "none";
  startedAt: string | null;
  elapsedMs: number | null;
  timeoutMs: number | null;
  remainingMs: number | null;
  timeoutExceeded: boolean;
  timeoutAt: string | null;
}

export interface PipelinePause {
  paused: boolean;
  reason: PauseReasonCode | null;
  label: string | null;
  stage: string | null;
  attempt: number | null;
  detail: string | null;
  at: string | null;
}

export interface PipelineCandidate {
  versionId: number | null;
  state: string | null;
  awaitingPromotion: boolean;
  isActive: boolean;
  commitSha: string | null;
  createdAt: string | null;
  label: string;
}

export interface PipelineResume {
  available: boolean;
  fromStage: string | null;
  attempt: number | null;
  action: "resume" | null;
  label: string;
  blockedReason: string | null;
}

export interface PipelineProgress {
  currentStage: string | null;
  attempt: number;
  stageStatus: string | null;
  stageStartedAt: string | null;
  stageFinishedAt: string | null;
  lastActivityAt: string | null;
  lastActivitySource: "agent" | "stage" | null;
  elapsedMs: number | null;
  timeoutMs: number | null;
  remainingMs: number | null;
  timeoutAt: string | null;
  timeoutExceeded: boolean;
  timing: PipelineTiming;
  agent: PipelineAgentActivity;
  pause: PipelinePause;
  candidate: PipelineCandidate;
  resume: PipelineResume;
}

export interface ProgressIterationRow {
  id: number;
  status: string;
  phase: string | null;
  attempt: number;
  versionId: number | null;
  error: string | null;
  createdAt?: string | null;
}

interface StageDiagnosticRow {
  id: number;
  attempt: number;
  stage: string;
  status: string;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

interface AgentRunRow {
  id: number;
  stage: string | null;
  model: string | null;
  attempt: number | null;
  status: string | null;
  created_at: string | null;
  finished_at: string | null;
  last_activity_at: string | null;
  duration_ms: number | null;
  timeout_ms: number | null;
  tool_calls: number | null;
  edit_calls: number | null;
  error: string | null;
}

const DEFAULT_GENERATE_TIMEOUT_MS = 30 * 60_000;

const DEFAULT_PAUSE_LABELS: Record<PauseReasonCode, string> = {
  apply: "Paused while applying the App Spec",
  plan: "Paused during planning",
  implement: "Paused during implementation",
  gates: "Paused at validation gates",
  stage: "Paused while staging the candidate",
  capture: "Paused during capture",
  review: "Paused during review",
  promote: "Paused while promoting the candidate",
  override: "Paused while completing an override",
  restart: "Paused by a Builder restart",
  unknown: "Paused",
};

function parseTimeMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isoFromMs(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function latestTimestamp(
  rows: StageDiagnosticRow[],
  field: "started_at" | "finished_at"
): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const row of rows) {
    const value = row[field];
    const ms = parseTimeMs(value);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      best = value;
    }
  }
  return best;
}

function isAgentRole(stage: string | null): stage is AgentRole {
  return stage === "plan" || stage === "implement" || stage === "review";
}

function defaultTimeoutForStage(
  stage: string | null,
  generateKind: boolean
): number | null {
  if (!isAgentRole(stage)) return null;
  if (generateKind) return DEFAULT_GENERATE_TIMEOUT_MS;
  return agentTimeoutMs(stage);
}

function hasFeedbackLinks(iterationId: number): boolean {
  const row = getDb()
    .prepare("SELECT EXISTS(SELECT 1 FROM iteration_feedback WHERE iteration_id = ?) AS present")
    .get(iterationId) as { present: number } | undefined;
  return row?.present === 1;
}

function loadStages(iterationId: number, attempt: number): StageDiagnosticRow[] {
  return getDb()
    .prepare(
      `SELECT id, attempt, stage, status, error, started_at, finished_at
       FROM iteration_stages
       WHERE iteration_id = ? AND attempt = ?
       ORDER BY id ASC`
    )
    .all(iterationId, attempt) as StageDiagnosticRow[];
}

function loadAgentRuns(iterationId: number): AgentRunRow[] {
  return getDb()
    .prepare(
      `SELECT id, stage, model, attempt, status, created_at, finished_at,
              last_activity_at, duration_ms, timeout_ms, tool_calls, edit_calls, error
       FROM agent_runs
       WHERE iteration_id = ?
       ORDER BY id DESC
       LIMIT 50`
    )
    .all(iterationId) as AgentRunRow[];
}

function toAgentActivity(run: AgentRunRow | null): PipelineAgentActivity {
  if (!run) {
    return {
      runId: null,
      stage: null,
      model: null,
      attempt: null,
      status: null,
      startedAt: null,
      finishedAt: null,
      lastActivityAt: null,
      durationMs: null,
      timeoutMs: null,
      toolCalls: null,
      editCalls: null,
      error: null,
    };
  }
  const lastActivityAt = run.last_activity_at ?? run.finished_at ?? run.created_at ?? null;
  return {
    runId: run.id,
    stage: run.stage,
    model: run.model,
    attempt: typeof run.attempt === "number" ? run.attempt : null,
    status: run.status,
    startedAt: run.created_at,
    finishedAt: run.finished_at,
    lastActivityAt,
    durationMs: typeof run.duration_ms === "number" ? run.duration_ms : null,
    timeoutMs: typeof run.timeout_ms === "number" ? run.timeout_ms : null,
    toolCalls: typeof run.tool_calls === "number" ? run.tool_calls : null,
    editCalls: typeof run.edit_calls === "number" ? run.edit_calls : null,
    error: run.error,
  };
}

function failRowFor(stages: StageDiagnosticRow[]): StageDiagnosticRow | null {
  for (let i = stages.length - 1; i >= 0; i--) {
    if (stages[i].status === "failed") return stages[i];
  }
  return null;
}

function runningRowFor(stages: StageDiagnosticRow[]): StageDiagnosticRow | null {
  for (let i = stages.length - 1; i >= 0; i--) {
    if (stages[i].status === "running") return stages[i];
  }
  return null;
}

function latestOverrideRow(stages: StageDiagnosticRow[]): StageDiagnosticRow | null {
  for (let i = stages.length - 1; i >= 0; i--) {
    if (stages[i].stage === "override") return stages[i];
  }
  return null;
}

function pauseReasonFor(
  row: ProgressIterationRow,
  failed: StageDiagnosticRow | null,
  running: StageDiagnosticRow | null
): PauseReasonCode {
  const error = row.error ?? failed?.error ?? running?.error ?? "";
  // Apply failures happen inside the stage/capture steps but describe a
  // distinct operator cause ("apply" vs generic staging/capture tooling).
  if (/apply app spec failed|apply candidate app spec/i.test(error)) return "apply";
  // Recovery appends this note to a stranded running iteration on boot and
  // never auto-resumes it. Prefer it only when no stage failed.
  if (
    !failed &&
    /builder restart|paused on boot|previous builder process died/i.test(error)
  ) {
    return "restart";
  }
  const stage = failed?.stage ?? running?.stage ?? null;
  if (stage && Object.prototype.hasOwnProperty.call(DEFAULT_PAUSE_LABELS, stage)) {
    return stage as PauseReasonCode;
  }
  if (
    /builder restart|paused on boot|previous builder process died/i.test(error)
  ) {
    return "restart";
  }
  return "unknown";
}

function derivePause(
  row: ProgressIterationRow,
  attempt: number,
  stages: StageDiagnosticRow[]
): PipelinePause {
  if (row.status !== "paused") {
    return {
      paused: false,
      reason: null,
      label: null,
      stage: null,
      attempt: null,
      detail: null,
      at: null,
    };
  }
  const failed = failRowFor(stages);
  const running = failed ? null : runningRowFor(stages);
  const reason = pauseReasonFor(row, failed, running);
  const stage = failed?.stage ?? running?.stage ?? row.phase ?? null;
  const detail = row.error ?? failed?.error ?? running?.error ?? null;
  const at = failed?.finished_at ?? running?.started_at ?? null;
  return {
    paused: true,
    reason,
    label: DEFAULT_PAUSE_LABELS[reason],
    stage,
    attempt: failed?.attempt ?? running?.attempt ?? attempt,
    detail,
    at,
  };
}

function deriveCandidate(row: ProgressIterationRow): PipelineCandidate {
  if (row.versionId === null || row.versionId === undefined) {
    return {
      versionId: null,
      state: null,
      awaitingPromotion: false,
      isActive: false,
      commitSha: null,
      createdAt: null,
      label: "No candidate version yet",
    };
  }
  const version = getDb()
    .prepare(
      `SELECT id, state, is_active AS isActive, commit_sha AS commitSha, created_at AS createdAt
       FROM preview_versions WHERE id = ?`
    )
    .get(row.versionId) as
    | {
        id: number;
        state: string | null;
        isActive: number;
        commitSha: string | null;
        createdAt: string | null;
      }
    | undefined;
  if (!version) {
    return {
      versionId: row.versionId,
      state: null,
      awaitingPromotion: false,
      isActive: false,
      commitSha: null,
      createdAt: null,
      label: `Version #${row.versionId} is missing`,
    };
  }
  const state = version.state ?? null;
  const awaitingPromotion = state === "candidate";
  const isActive = version.isActive === 1 || state === "active";
  const label = awaitingPromotion
    ? `Version #${version.id} · candidate awaiting promotion`
    : `Version #${version.id} · ${state ?? "unknown"}`;
  return {
    versionId: version.id,
    state,
    awaitingPromotion,
    isActive,
    commitSha: version.commitSha,
    createdAt: version.createdAt,
    label,
  };
}

function deriveResume(
  row: ProgressIterationRow,
  attempt: number,
  overrideRow: StageDiagnosticRow | null
): PipelineResume {
  if (row.status !== "paused") {
    const label =
      row.status === "running"
        ? "Iteration is running"
        : row.status === "escalated"
          ? "Escalated — use Retry or Override"
          : row.status === "completed"
            ? "Completed"
            : row.status === "failed"
              ? "Failed — nothing to resume"
              : `Iteration is ${row.status}`;
    const blockedReason =
      row.status === "running"
        ? "iteration is already running"
        : row.status === "escalated"
          ? "escalated iterations require retry or override, not resume"
          : `iteration status is ${row.status}`;
    return {
      available: false,
      fromStage: null,
      attempt,
      action: null,
      label,
      blockedReason,
    };
  }

  if (overrideRow && overrideRow.status !== "passed") {
    return {
      available: true,
      fromStage: "override",
      attempt: overrideRow.attempt,
      action: "resume",
      label: `Resume override (attempt ${overrideRow.attempt})`,
      blockedReason: null,
    };
  }

  const point = resumePoint(row.id);
  if (point) {
    return {
      available: true,
      fromStage: point.stage,
      attempt: point.attempt,
      action: "resume",
      label: `Resume from ${point.stage} (attempt ${point.attempt})`,
      blockedReason: null,
    };
  }
  if (row.versionId !== null && row.versionId !== undefined) {
    return {
      available: true,
      fromStage: null,
      attempt,
      action: "resume",
      label: "Resume to finalize promotion",
      blockedReason: null,
    };
  }
  return {
    available: false,
    fromStage: null,
    attempt,
    action: null,
    label: "Cannot resume",
    blockedReason: "no remaining stage and no candidate version to finalize",
  };
}

function buildTiming(args: {
  nowMs: number;
  iterationStatus: string;
  currentStage: string | null;
  attempt: number;
  stageRow: StageDiagnosticRow | null;
  agentRun: AgentRunRow | null;
  lastActivityMs: number | null;
  generateKind: boolean;
}): PipelineTiming {
  const {
    nowMs,
    iterationStatus,
    stageRow,
    agentRun,
    currentStage,
    attempt,
    lastActivityMs,
    generateKind,
  } = args;
  // A crash can leave an agent_runs row in `running` after recovery paused
  // the iteration; only treat it as live while the iteration itself runs.
  const activeAgent =
    iterationStatus === "running" && agentRun && agentRun.status === "running" ? agentRun : null;

  let source: PipelineTiming["source"] = "none";
  let startedAt: string | null = null;
  let timeoutMs: number | null = null;

  if (activeAgent) {
    source = "agent";
    startedAt = activeAgent.created_at;
    timeoutMs =
      (typeof activeAgent.timeout_ms === "number" ? activeAgent.timeout_ms : null) ??
      defaultTimeoutForStage(activeAgent.stage ?? currentStage, generateKind);
  } else if (stageRow) {
    source = "stage";
    startedAt = stageRow.started_at;
    const matchingRun = agentRun && agentRun.stage === currentStage && agentRun.attempt === attempt
      ? agentRun
      : null;
    timeoutMs =
      matchingRun && typeof matchingRun.timeout_ms === "number"
        ? matchingRun.timeout_ms
        : defaultTimeoutForStage(currentStage, generateKind);
  }

  if (!startedAt) {
    return {
      source: "none",
      startedAt: null,
      elapsedMs: null,
      timeoutMs: null,
      remainingMs: null,
      timeoutExceeded: false,
      timeoutAt: null,
    };
  }

  const startedMs = parseTimeMs(startedAt);
  if (startedMs === null) {
    return {
      source,
      startedAt,
      elapsedMs: null,
      timeoutMs,
      remainingMs: null,
      timeoutExceeded: false,
      timeoutAt: null,
    };
  }

  let elapsedMs: number;
  if (source === "agent" && activeAgent) {
    elapsedMs = Math.max(0, nowMs - startedMs);
  } else if (stageRow?.finished_at) {
    const finishedMs = parseTimeMs(stageRow.finished_at);
    elapsedMs = finishedMs === null ? Math.max(0, nowMs - startedMs) : Math.max(0, finishedMs - startedMs);
  } else if (iterationStatus !== "running" && lastActivityMs !== null) {
    // Paused/terminal with no finish stamp (e.g. boot recovery of a
    // stranded running stage): freeze elapsed at the last known event.
    elapsedMs = Math.max(0, lastActivityMs - startedMs);
  } else {
    elapsedMs = Math.max(0, nowMs - startedMs);
  }

  const remainingMs = timeoutMs === null ? null : timeoutMs - elapsedMs;
  const timeoutExceeded = remainingMs !== null && remainingMs < 0;
  return {
    source,
    startedAt,
    elapsedMs,
    timeoutMs,
    remainingMs,
    timeoutExceeded,
    timeoutAt: timeoutMs === null ? null : isoFromMs(startedMs + timeoutMs),
  };
}

/**
 * Build the diagnostics view for one iteration row. `nowMs` is injectable
 * for deterministic tests; production readers use the wall clock.
 */
export function buildIterationProgress(
  row: ProgressIterationRow,
  nowMs: number = Date.now()
): PipelineProgress {
  runMigrations();
  const attempt = typeof row.attempt === "number" ? row.attempt : 0;
  const stages = loadStages(row.id, attempt);
  const agentRuns = loadAgentRuns(row.id);
  const latestAgentRun = agentRuns[0] ?? null;
  const agent = toAgentActivity(latestAgentRun);

  const latestByStage = new Map<string, StageDiagnosticRow>();
  for (const stageRow of stages) latestByStage.set(stageRow.stage, stageRow);

  const currentStage = row.phase ?? stages[stages.length - 1]?.stage ?? null;
  const currentStageRow = currentStage ? latestByStage.get(currentStage) ?? null : null;
  const failedRow = failRowFor(stages);
  const runningRow = failedRow ? null : runningRowFor(stages);
  const stageRow = currentStageRow ?? runningRow ?? failedRow ?? null;

  const generateKind = !hasFeedbackLinks(row.id);
  const stageEventAt =
    latestTimestamp(stages, "finished_at") ?? latestTimestamp(stages, "started_at");
  let lastActivityAt: string | null = null;
  let lastActivitySource: PipelineProgress["lastActivitySource"] = null;
  const agentActivityMs = parseTimeMs(agent.lastActivityAt);
  const stageEventMs = parseTimeMs(stageEventAt);
  if (agentActivityMs !== null && stageEventMs !== null) {
    if (agentActivityMs >= stageEventMs) {
      lastActivityAt = agent.lastActivityAt;
      lastActivitySource = "agent";
    } else {
      lastActivityAt = stageEventAt;
      lastActivitySource = "stage";
    }
  } else if (agentActivityMs !== null) {
    lastActivityAt = agent.lastActivityAt;
    lastActivitySource = "agent";
  } else if (stageEventMs !== null) {
    lastActivityAt = stageEventAt;
    lastActivitySource = "stage";
  }

  const timing = buildTiming({
    nowMs,
    iterationStatus: row.status,
    currentStage,
    attempt,
    stageRow,
    agentRun: latestAgentRun,
    lastActivityMs: parseTimeMs(lastActivityAt),
    generateKind,
  });

  return {
    currentStage,
    attempt,
    stageStatus: stageRow?.status ?? null,
    stageStartedAt: stageRow?.started_at ?? null,
    stageFinishedAt: stageRow?.finished_at ?? null,
    lastActivityAt,
    lastActivitySource,
    elapsedMs: timing.elapsedMs,
    timeoutMs: timing.timeoutMs,
    remainingMs: timing.remainingMs,
    timeoutAt: timing.timeoutAt,
    timeoutExceeded: timing.timeoutExceeded,
    timing,
    agent,
    pause: derivePause(row, attempt, stages),
    candidate: deriveCandidate(row),
    resume: deriveResume(row, attempt, latestOverrideRow(stages)),
  };
}
