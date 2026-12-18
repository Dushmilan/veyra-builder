import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { getDb } from "./db";
import { evaluateLatencySlo, formatLatencySlo } from "./latency-slo";

/**
 * P3 observability: read-only latency/quality aggregation from the Builder
 * SQLite database.
 *
 * The reader is deliberately schema-tolerant: other agents may add nullable
 * telemetry columns to `agent_runs` (duration_ms, finished_at, status,
 * tool_calls, edit_calls, first_edit_ms, error) and validation check
 * entries may gain `durationMs`. We inspect `PRAGMA table_info` and only
 * use columns that actually exist; unavailable metrics are reported as
 * `null`, never fabricated as zero.
 */

export const CANONICAL_STAGE_ORDER = [
  "plan",
  "implement",
  "gates",
  "stage",
  "capture",
  "review",
  "promote",
] as const;

const ACTIVE_STATUSES = new Set(["queued", "running", "paused", "escalated"]);

type Row = Record<string, unknown>;

export interface StageAggregate {
  stage: string;
  runs: number;
  passed: number;
  failed: number;
  running: number;
  other: number;
  /** Sum of known stage durations; null when no stage timestamp was usable. */
  totalMs: number | null;
  /** Sum of durations of `passed` rows; null when there were none/duration unknown. */
  passedMs: number | null;
  /** Sum of durations of `failed` rows; null when there were none/duration unknown. */
  failedMs: number | null;
  /** Mean duration over rows that had a usable duration; null when unavailable. */
  avgMs: number | null;
}

export interface ReviewPerf {
  verdict: string | null;
  defects: number | null;
  blockingDefects: number | null;
  bySeverity: { critical: number; high: number; medium: number; low: number } | null;
  stageRuns: number;
  verdictMismatch: boolean | null;
}

export interface CapturesPerf {
  count: number;
  candidate: number;
  reference: number;
  other: number;
  versions: number[];
  /** Earliest to latest capture row timestamp across the iteration's versions. */
  timingMs: number | null;
  firstAt: string | null;
  lastAt: string | null;
}

export interface FirstEditStats {
  count: number;
  avgMs: number;
  minMs: number;
  maxMs: number;
}

export interface ModelAgentStats {
  runs: number;
  durationMs: number | null;
  avgDurationMs: number | null;
  toolCalls: number | null;
  editCalls: number | null;
  firstEditAvgMs: number | null;
}

export interface AgentTokenTotals {
  input: number;
  output: number;
  total: number;
}

export interface AgentRunsPerf {
  count: number;
  byStage: Record<string, number>;
  byModel: Record<string, ModelAgentStats>;
  byStatus: Record<string, number>;
  /** Runs with a usable duration (known, never fabricated for missing rows). */
  runsWithDuration: number;
  runsMissingDuration: number;
  /** Runs with parseable non-empty usage_json telemetry. */
  runsWithUsage: number;
  runsMissingUsage: number;
  /** Runs with persisted tool/edit counts (coverage for activity metrics). */
  runsWithToolCalls: number;
  runsMissingToolCalls: number;
  runsWithEditCalls: number;
  runsMissingEditCalls: number;
  durationMs: number | null;
  avgDurationMs: number | null;
  toolCalls: number | null;
  editCalls: number | null;
  toolCallsPerEdit: number | null;
  firstEdit: FirstEditStats | null;
  tokens: AgentTokenTotals | null;
  /**
   * Failed/timed-out/stagnant runs are kept in the totals above and also
   * broken out here so their cost/time is visible rather than lost inside
   * mixed averages. Missing telemetry stays null (runsWithUsage shows how
   * many failed runs actually contributed token data).
   */
  failedRuns: number;
  failedByStatus: Record<string, number>;
  failedRunsWithUsage: number;
  failedDurationMs: number | null;
  failedAvgDurationMs: number | null;
  failedToolCalls: number | null;
  failedEditCalls: number | null;
  failedTokens: AgentTokenTotals | null;
  /** Successful runs broken out separately for non-distorted averages. */
  succeededRuns: number;
  succeededRunsWithUsage: number;
  succeededDurationMs: number | null;
  succeededAvgDurationMs: number | null;
  succeededToolCalls: number | null;
  succeededEditCalls: number | null;
  succeededTokens: AgentTokenTotals | null;
  /** Rows whose status is missing/unrecognized (e.g. legacy/active rows). */
  otherStatusRuns: number;
}

export interface ValidationCheckPerf {
  name: string;
  runs: number;
  passed: number;
  failed: number;
  durationCount: number;
  totalDurationMs: number | null;
  avgDurationMs: number | null;
}

export interface ValidationPerf {
  runs: number;
  latestOk: boolean | null;
  totalChecks: number;
  checksPassed: number;
  checksFailed: number;
  checksWithDuration: number;
  totalCheckDurationMs: number | null;
  avgCheckDurationMs: number | null;
  runDurationMs: number | null;
  byCheck: ValidationCheckPerf[];
}

export interface TimeBreakdown {
  queueMs: number | null;
  totalWallMs: number | null;
  stageSumMs: number | null;
  agentMs: number | null;
  /** stageSumMs - agentMs when both are available (orchestration/capture/validation). */
  nonAgentMs: number | null;
  /** No schema field splits model inference time from tool execution time. */
  modelMs: null;
  /** Tool time is not separately recorded; tool call counts are in agentRuns. */
  toolMs: null;
}

export interface IterationPerf {
  id: number;
  slug: string | null;
  status: string;
  /** Current attempt index (0 = original, 1.. = corrections). */
  attempt: number;
  /** Total attempts = max stage/iteration attempt + 1. */
  attemptCount: number;
  corrections: number;
  corrected: boolean;
  retries: number;
  failedStages: number;
  firstStageStartedAt: string | null;
  lastStageFinishedAt: string | null;
  totalWallMs: number | null;
  timeToApprovalMs: number | null;
  queueMs: number | null;
  stages: StageAggregate[];
  review: ReviewPerf | null;
  captures: CapturesPerf | null;
  agentRuns: AgentRunsPerf;
  validation: ValidationPerf | null;
  timeBreakdown: TimeBreakdown;
  error: string | null;
  createdAt: string | null;
}

export interface ReviewSummary {
  iterationsWithReview: number;
  pass: number;
  correction: number;
  otherVerdicts: number;
  defects: number | null;
  blockingDefects: number | null;
  bySeverity: { critical: number; high: number; medium: number; low: number } | null;
}

export interface CapturesSummary {
  total: number;
  candidate: number;
  reference: number;
  iterationsWithCaptures: number;
  avgSpanMs: number | null;
}

export interface PerfSummary {
  iterationCount: number;
  statusCounts: Record<string, number>;
  completedCount: number;
  correctedIterations: number;
  correctionSuccesses: number;
  correctionSuccessRate: number | null;
  avgTotalWallMs: number | null;
  avgTimeToApprovalMs: number | null;
  avgQueueMs: number | null;
  avgStageSumMs: number | null;
  avgOrchestrationOverheadMs: number | null;
  avgCorrections: number | null;
  stageStats: StageAggregate[];
  avgStageTimesMs: Record<string, number | null>;
  review: ReviewSummary;
  captures: CapturesSummary;
  agentRuns: AgentRunsPerf;
  validation: ValidationPerf | null;
  timeBreakdown: {
    queueAvgMs: number | null;
    stageSumAvgMs: number | null;
    agentDurationAvgMs: number | null;
    orchestrationOverheadAvgMs: number | null;
    modelMs: null;
    toolMs: null;
  };
}

export interface PerfReport {
  generatedAt: string;
  summary: PerfSummary;
  iterations: IterationPerf[];
}

export interface PerfQueryOptions {
  /** Read this SQLite file instead of the default lib/db getDb() handle. */
  dbPath?: string;
  /** Existing handle (used by tests); takes precedence over dbPath. */
  db?: Database.Database;
  /** Fixed "now" for deterministic reports/tests. */
  now?: number | string | Date;
  /** Restrict the report to one iteration id. */
  iterationId?: number;
}

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

function hasTable(db: Database.Database, table: string): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { name?: string } | undefined;
    return row?.name === table;
  } catch {
    return false;
  }
}

function tableColumns(db: Database.Database, table: string): Set<string> {
  if (!hasTable(db, table)) return new Set();
  try {
    const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
    return new Set(rows.map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

function loadRows(db: Database.Database, table: string): Row[] {
  if (!hasTable(db, table)) return [];
  try {
    return db.prepare(`SELECT * FROM "${table}"`).all() as Row[];
  } catch {
    return [];
  }
}

function parseTimestamp(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    if (value.trim() === "") return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toInteger(value: unknown): number | null {
  const n = toFiniteNumber(value);
  if (n === null || !Number.isFinite(n)) return null;
  return Math.trunc(n);
}

function roundMs(n: number): number {
  return Math.round(n);
}

function roundRatio(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function parseJsonObject(raw: unknown): Row | null {
  const parsed = parseJsonValue(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Row;
  return null;
}

function stageSortIndex(stage: string): number {
  const idx = (CANONICAL_STAGE_ORDER as readonly string[]).indexOf(stage);
  return idx === -1 ? CANONICAL_STAGE_ORDER.length : idx;
}

function compareStageNames(a: string, b: string): number {
  const ai = stageSortIndex(a);
  const bi = stageSortIndex(b);
  if (ai !== bi) return ai - bi;
  return a.localeCompare(b);
}

function sortedRecord(counts: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of [...counts.keys()].sort((a, b) => a.localeCompare(b))) {
    out[key] = counts.get(key) as number;
  }
  return out;
}

function average(values: number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((a, b) => a + b, 0);
  return roundMs(sum / values.length);
}

function sumNullable(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0);
}

// ---------------------------------------------------------------------------
// Stage normalization
// ---------------------------------------------------------------------------

interface NormalizedStage {
  id: number;
  iterationId: number;
  attempt: number;
  stage: string;
  status: string;
  /** True only when the stage is running and its parent iteration is running. */
  activeRunning: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  error: string | null;
  artifact: Row | null;
}

function normalizeStageRow(row: Row, iterationStatus: string, nowMs: number): NormalizedStage {
  const id = toInteger(row.id) ?? 0;
  const iterationId = toInteger(row.iteration_id) ?? 0;
  const attempt = Math.max(0, toInteger(row.attempt) ?? 0);
  const stage = typeof row.stage === "string" && row.stage.length > 0 ? row.stage : "unknown";
  const status = typeof row.status === "string" && row.status.length > 0 ? row.status : "unknown";
  const startedAt = parseTimestamp(row.started_at);
  const finishedAt = parseTimestamp(row.finished_at);
  // A `running` stage row whose parent iteration is not running is stale
  // (e.g. a pre-recovery orphan or a still-open row on a paused/failed
  // iteration): never compute live elapsed time or report it as active.
  const activeRunning = status === "running" && iterationStatus === "running";
  let durationMs: number | null = null;
  if (startedAt !== null) {
    if (finishedAt !== null) {
      durationMs = Math.max(0, finishedAt - startedAt);
    } else if (activeRunning) {
      durationMs = Math.max(0, nowMs - startedAt);
    }
  }
  return {
    id,
    iterationId,
    attempt,
    stage,
    status,
    activeRunning,
    startedAt,
    finishedAt,
    durationMs,
    error: typeof row.error === "string" ? row.error : null,
    artifact: parseJsonObject(row.artifact_json),
  };
}

function aggregateStages(rows: NormalizedStage[]): StageAggregate[] {
  const groups = new Map<
    string,
    {
      stage: string;
      runs: number;
      passed: number;
      failed: number;
      running: number;
      other: number;
      durations: number[];
      passedDurations: number[];
      failedDurations: number[];
    }
  >();
  for (const row of rows) {
    let g = groups.get(row.stage);
    if (!g) {
      g = {
        stage: row.stage,
        runs: 0,
        passed: 0,
        failed: 0,
        running: 0,
        other: 0,
        durations: [],
        passedDurations: [],
        failedDurations: [],
      };
      groups.set(row.stage, g);
    }
    g.runs += 1;
    if (row.status === "passed") g.passed += 1;
    else if (row.status === "failed") g.failed += 1;
    else if (row.activeRunning) g.running += 1;
    else g.other += 1;
    if (row.durationMs !== null) {
      g.durations.push(row.durationMs);
      if (row.status === "passed") g.passedDurations.push(row.durationMs);
      if (row.status === "failed") g.failedDurations.push(row.durationMs);
    }
  }
  return [...groups.values()]
    .sort((a, b) => compareStageNames(a.stage, b.stage))
    .map((g) => ({
      stage: g.stage,
      runs: g.runs,
      passed: g.passed,
      failed: g.failed,
      running: g.running,
      other: g.other,
      totalMs: sumNullable(g.durations),
      passedMs: sumNullable(g.passedDurations),
      failedMs: sumNullable(g.failedDurations),
      avgMs: average(g.durations),
    }));
}

// ---------------------------------------------------------------------------
// Agent runs
// ---------------------------------------------------------------------------

function runDuration(row: Row, cols: Set<string>): number | null {
  if (cols.has("duration_ms")) {
    const direct = toFiniteNumber(row.duration_ms);
    if (direct !== null) return Math.max(0, direct);
  }
  if (cols.has("finished_at") && cols.has("created_at")) {
    const start = parseTimestamp(row.created_at);
    const end = parseTimestamp(row.finished_at);
    if (start !== null && end !== null) return Math.max(0, end - start);
  }
  return null;
}

function sumOptionalMetric(rows: Row[], cols: Set<string>, column: string): number | null {
  if (!cols.has(column)) return null;
  let any = false;
  let total = 0;
  for (const row of rows) {
    const v = toFiniteNumber(row[column]);
    if (v !== null) {
      any = true;
      total += v;
    }
  }
  return any ? total : null;
}

function firstEditValues(rows: Row[], cols: Set<string>): number[] {
  if (!cols.has("first_edit_ms")) return [];
  const out: number[] = [];
  for (const row of rows) {
    const v = toFiniteNumber(row.first_edit_ms);
    if (v !== null) out.push(v);
  }
  return out;
}

function emptyAgentRuns(): AgentRunsPerf {
  return {
    count: 0,
    byStage: {},
    byModel: {},
    byStatus: {},
    runsWithDuration: 0,
    runsMissingDuration: 0,
    runsWithUsage: 0,
    runsMissingUsage: 0,
    runsWithToolCalls: 0,
    runsMissingToolCalls: 0,
    runsWithEditCalls: 0,
    runsMissingEditCalls: 0,
    durationMs: null,
    avgDurationMs: null,
    toolCalls: null,
    editCalls: null,
    toolCallsPerEdit: null,
    firstEdit: null,
    tokens: null,
    failedRuns: 0,
    failedByStatus: {},
    failedRunsWithUsage: 0,
    failedDurationMs: null,
    failedAvgDurationMs: null,
    failedToolCalls: null,
    failedEditCalls: null,
    failedTokens: null,
    succeededRuns: 0,
    succeededRunsWithUsage: 0,
    succeededDurationMs: null,
    succeededAvgDurationMs: null,
    succeededToolCalls: null,
    succeededEditCalls: null,
    succeededTokens: null,
    otherStatusRuns: 0,
  };
}

const FAILED_RUN_STATUSES = new Set([
  "failed",
  "timeout",
  "timed_out",
  "stagnation",
  "stagnant",
  "error",
  "cancelled",
  "canceled",
]);
const SUCCEEDED_RUN_STATUSES = new Set(["success", "ok", "passed", "completed"]);

function normalizedRunStatus(row: Row, cols: Set<string>): string | null {
  if (!cols.has("status")) return null;
  const raw = row.status;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function countFiniteMetric(rows: Row[], cols: Set<string>, column: string): number {
  if (!cols.has(column)) return 0;
  let count = 0;
  for (const row of rows) {
    if (toFiniteNumber(row[column]) !== null) count += 1;
  }
  return count;
}

function summarizeTokenUsage(
  rows: Row[],
  cols: Set<string>
): { tokens: AgentTokenTotals | null; runsWithUsage: number } {
  if (!cols.has("usage_json")) return { tokens: null, runsWithUsage: 0 };
  let input = 0;
  let output = 0;
  let total = 0;
  let runsWithUsage = 0;
  for (const row of rows) {
    const usage = parseJsonObject(row.usage_json);
    if (!usage) continue;
    const i = toFiniteNumber(usage.input);
    const o = toFiniteNumber(usage.output);
    const t = toFiniteNumber(usage.total);
    if (i === null && o === null && t === null) continue;
    runsWithUsage += 1;
    input += i ?? 0;
    output += o ?? 0;
    total += t ?? (i ?? 0) + (o ?? 0);
  }
  return {
    tokens: runsWithUsage > 0 ? { input, output, total } : null,
    runsWithUsage,
  };
}

function summarizeRunOutcome(
  rows: Row[],
  cols: Set<string>
): {
  runs: number;
  runsWithUsage: number;
  durationMs: number | null;
  avgDurationMs: number | null;
  toolCalls: number | null;
  editCalls: number | null;
  tokens: AgentTokenTotals | null;
} {
  const durations: number[] = [];
  for (const row of rows) {
    const d = runDuration(row, cols);
    if (d !== null) durations.push(d);
  }
  const tokenSummary = summarizeTokenUsage(rows, cols);
  return {
    runs: rows.length,
    runsWithUsage: tokenSummary.runsWithUsage,
    durationMs: sumNullable(durations),
    avgDurationMs: average(durations),
    toolCalls: sumOptionalMetric(rows, cols, "tool_calls"),
    editCalls: sumOptionalMetric(rows, cols, "edit_calls"),
    tokens: tokenSummary.tokens,
  };
}

function modelStats(rows: Row[], cols: Set<string>): ModelAgentStats {
  const durations: number[] = [];
  for (const row of rows) {
    const d = runDuration(row, cols);
    if (d !== null) durations.push(d);
  }
  const toolCalls = sumOptionalMetric(rows, cols, "tool_calls");
  const editCalls = sumOptionalMetric(rows, cols, "edit_calls");
  const firstEdits = firstEditValues(rows, cols);
  return {
    runs: rows.length,
    durationMs: sumNullable(durations),
    avgDurationMs: average(durations),
    toolCalls,
    editCalls,
    firstEditAvgMs: average(firstEdits),
  };
}

function summarizeAgentRuns(rows: Row[], cols: Set<string>): AgentRunsPerf {
  if (rows.length === 0) return emptyAgentRuns();
  const sorted = [...rows].sort((a, b) => (toInteger(a.id) ?? 0) - (toInteger(b.id) ?? 0));
  const durations: number[] = [];
  for (const row of sorted) {
    const d = runDuration(row, cols);
    if (d !== null) durations.push(d);
  }
  const stageCounts = new Map<string, number>();
  if (cols.has("stage")) {
    for (const row of sorted) {
      const key = typeof row.stage === "string" && row.stage.length > 0 ? row.stage : "unknown";
      stageCounts.set(key, (stageCounts.get(key) ?? 0) + 1);
    }
  }
  const statusCounts = new Map<string, number>();
  if (cols.has("status")) {
    for (const row of sorted) {
      const key = typeof row.status === "string" && row.status.length > 0 ? row.status : "unknown";
      statusCounts.set(key, (statusCounts.get(key) ?? 0) + 1);
    }
  }
  const byModel: Record<string, ModelAgentStats> = {};
  if (cols.has("model")) {
    const modelGroups = new Map<string, Row[]>();
    for (const row of sorted) {
      const key = typeof row.model === "string" && row.model.length > 0 ? row.model : "unknown";
      const list = modelGroups.get(key);
      if (list) list.push(row);
      else modelGroups.set(key, [row]);
    }
    for (const key of [...modelGroups.keys()].sort((a, b) => a.localeCompare(b))) {
      byModel[key] = modelStats(modelGroups.get(key) as Row[], cols);
    }
  }
  const toolCalls = sumOptionalMetric(sorted, cols, "tool_calls");
  const editCalls = sumOptionalMetric(sorted, cols, "edit_calls");
  const toolCallsPerEdit =
    toolCalls !== null && editCalls !== null && editCalls > 0
      ? roundRatio(toolCalls / editCalls)
      : null;
  const firstEditList = firstEditValues(sorted, cols);
  const firstEdit: FirstEditStats | null =
    firstEditList.length > 0
      ? {
          count: firstEditList.length,
          avgMs: average(firstEditList) as number,
          minMs: Math.min(...firstEditList),
          maxMs: Math.max(...firstEditList),
        }
      : null;

  const tokenSummary = summarizeTokenUsage(sorted, cols);
  const runsWithToolCalls = countFiniteMetric(sorted, cols, "tool_calls");
  const runsWithEditCalls = countFiniteMetric(sorted, cols, "edit_calls");

  const failedRows: Row[] = [];
  const succeededRows: Row[] = [];
  const failedStatusCounts = new Map<string, number>();
  for (const row of sorted) {
    const status = normalizedRunStatus(row, cols);
    if (!status) continue;
    const key = status.toLowerCase();
    if (FAILED_RUN_STATUSES.has(key)) {
      failedRows.push(row);
      failedStatusCounts.set(status, (failedStatusCounts.get(status) ?? 0) + 1);
    } else if (SUCCEEDED_RUN_STATUSES.has(key)) {
      succeededRows.push(row);
    }
  }
  const failed = summarizeRunOutcome(failedRows, cols);
  const succeeded = summarizeRunOutcome(succeededRows, cols);

  return {
    count: sorted.length,
    byStage: sortedRecord(stageCounts),
    byModel,
    byStatus: sortedRecord(statusCounts),
    runsWithDuration: durations.length,
    runsMissingDuration: sorted.length - durations.length,
    runsWithUsage: tokenSummary.runsWithUsage,
    runsMissingUsage: sorted.length - tokenSummary.runsWithUsage,
    runsWithToolCalls,
    runsMissingToolCalls: sorted.length - runsWithToolCalls,
    runsWithEditCalls,
    runsMissingEditCalls: sorted.length - runsWithEditCalls,
    durationMs: sumNullable(durations),
    avgDurationMs: average(durations),
    toolCalls,
    editCalls,
    toolCallsPerEdit,
    firstEdit,
    tokens: tokenSummary.tokens,
    failedRuns: failed.runs,
    failedByStatus: sortedRecord(failedStatusCounts),
    failedRunsWithUsage: failed.runsWithUsage,
    failedDurationMs: failed.durationMs,
    failedAvgDurationMs: failed.avgDurationMs,
    failedToolCalls: failed.toolCalls,
    failedEditCalls: failed.editCalls,
    failedTokens: failed.tokens,
    succeededRuns: succeeded.runs,
    succeededRunsWithUsage: succeeded.runsWithUsage,
    succeededDurationMs: succeeded.durationMs,
    succeededAvgDurationMs: succeeded.avgDurationMs,
    succeededToolCalls: succeeded.toolCalls,
    succeededEditCalls: succeeded.editCalls,
    succeededTokens: succeeded.tokens,
    otherStatusRuns: sorted.length - failed.runs - succeeded.runs,
  };
}

// ---------------------------------------------------------------------------
// Validation runs
// ---------------------------------------------------------------------------

function checkDurationMs(check: Row): number | null {
  const camel = toFiniteNumber(check.durationMs);
  if (camel !== null) return Math.max(0, camel);
  const snake = toFiniteNumber(check.duration_ms);
  if (snake !== null) return Math.max(0, snake);
  return null;
}

function emptyValidation(runs: number): ValidationPerf {
  return {
    runs,
    latestOk: null,
    totalChecks: 0,
    checksPassed: 0,
    checksFailed: 0,
    checksWithDuration: 0,
    totalCheckDurationMs: null,
    avgCheckDurationMs: null,
    runDurationMs: null,
    byCheck: [],
  };
}

function summarizeValidation(rows: Row[], cols: Set<string>): ValidationPerf | null {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => (toInteger(a.id) ?? 0) - (toInteger(b.id) ?? 0));
  let totalChecks = 0;
  let checksPassed = 0;
  let checksFailed = 0;
  let checksWithDuration = 0;
  let totalCheckDurationMs = 0;
  let anyCheckDuration = false;
  let runDurationMs = 0;
  let anyRunDuration = false;
  const checkGroups = new Map<
    string,
    { name: string; runs: number; passed: number; failed: number; durations: number[] }
  >();

  for (const row of sorted) {
    if (cols.has("duration_ms")) {
      const d = toFiniteNumber(row.duration_ms);
      if (d !== null) {
        anyRunDuration = true;
        runDurationMs += Math.max(0, d);
      }
    }
    if (cols.has("durationMs")) {
      const d = toFiniteNumber(row.durationMs);
      if (d !== null) {
        anyRunDuration = true;
        runDurationMs += Math.max(0, d);
      }
    }
    const parsed = parseJsonValue(row.checks_json);
    if (!Array.isArray(parsed)) continue;
    for (const rawCheck of parsed) {
      if (!rawCheck || typeof rawCheck !== "object" || Array.isArray(rawCheck)) continue;
      const check = rawCheck as Row;
      const name =
        typeof check.name === "string" && check.name.length > 0 ? check.name : "unknown";
      const ok = check.ok === true || check.ok === 1;
      totalChecks += 1;
      if (ok) checksPassed += 1;
      else checksFailed += 1;
      let group = checkGroups.get(name);
      if (!group) {
        group = { name, runs: 0, passed: 0, failed: 0, durations: [] };
        checkGroups.set(name, group);
      }
      group.runs += 1;
      if (ok) group.passed += 1;
      else group.failed += 1;
      const d = checkDurationMs(check);
      if (d !== null) {
        checksWithDuration += 1;
        anyCheckDuration = true;
        totalCheckDurationMs += d;
        group.durations.push(d);
      }
    }
  }

  const latest = sorted[sorted.length - 1];
  const latestOk =
    cols.has("ok") && latest && latest.ok !== undefined && latest.ok !== null
      ? latest.ok === true || latest.ok === 1
      : null;

  const byCheck = [...checkGroups.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((g) => ({
      name: g.name,
      runs: g.runs,
      passed: g.passed,
      failed: g.failed,
      durationCount: g.durations.length,
      totalDurationMs: sumNullable(g.durations),
      avgDurationMs: average(g.durations),
    }));

  return {
    runs: sorted.length,
    latestOk,
    totalChecks,
    checksPassed,
    checksFailed,
    checksWithDuration,
    totalCheckDurationMs: anyCheckDuration ? totalCheckDurationMs : null,
    avgCheckDurationMs:
      anyCheckDuration && checksWithDuration > 0
        ? roundMs(totalCheckDurationMs / checksWithDuration)
        : null,
    runDurationMs: anyRunDuration ? runDurationMs : null,
    byCheck,
  };
}

// ---------------------------------------------------------------------------
// Review artifacts
// ---------------------------------------------------------------------------

interface ParsedReview {
  verdict: string | null;
  defects: Row[] | null;
  blockingDefectIds: number | null;
}

function parseReviewReport(source: Row): ParsedReview | null {
  const nested = source.report;
  let report: Row | null = null;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    report = nested as Row;
  } else if (source.verdict !== undefined || source.defects !== undefined) {
    report = source;
  }
  if (!report) return null;
  const verdict = typeof report.verdict === "string" ? report.verdict : null;
  let defects: Row[] | null = null;
  if (Array.isArray(report.defects)) {
    defects = report.defects
      .filter((d): d is Row => !!d && typeof d === "object" && !Array.isArray(d))
      .map((d) => d as Row);
  }
  let blockingDefectIds: number | null = null;
  if (Array.isArray(source.blockingDefectIds)) {
    blockingDefectIds = source.blockingDefectIds.length;
  }
  if (verdict === null && defects === null && blockingDefectIds === null) return null;
  return { verdict, defects, blockingDefectIds };
}

function summarizeReview(
  reviewRows: NormalizedStage[],
  iterationRow: Row
): ReviewPerf | null {
  const sorted = [...reviewRows].sort((a, b) => a.id - b.id);
  let latest: ParsedReview | null = null;
  let latestArtifact: Row | null = null;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const row = sorted[i];
    if (!row.artifact) continue;
    const parsed = parseReviewReport(row.artifact);
    if (parsed) {
      latest = parsed;
      latestArtifact = row.artifact;
      break;
    }
  }
  const fallbackObj = parseJsonObject(iterationRow.review_json);
  const fallback = fallbackObj ? parseReviewReport(fallbackObj) : null;
  if (!latest) {
    if (fallback) {
      latest = fallback;
      latestArtifact = null;
    }
  } else if (latest.defects === null && fallback && fallback.defects !== null) {
    // Older stage artifacts may carry only a verdict; prefer the richer
    // persisted review_json report for defect counts.
    latest = {
      ...latest,
      verdict: latest.verdict ?? fallback.verdict,
      defects: fallback.defects,
      blockingDefectIds: latest.blockingDefectIds ?? fallback.blockingDefectIds,
    };
  }
  const hasReviewData = sorted.length > 0 || (iterationRow.review_json !== undefined && iterationRow.review_json !== null);
  if (!latest && !hasReviewData) return null;

  let bySeverity: ReviewPerf["bySeverity"] = null;
  let defects: number | null = null;
  let blockingFromDefects: number | null = null;
  if (latest?.defects) {
    const counts = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const d of latest.defects) {
      const severity = typeof d.severity === "string" ? d.severity : "";
      if (severity === "critical") counts.critical += 1;
      else if (severity === "high") counts.high += 1;
      else if (severity === "medium") counts.medium += 1;
      else if (severity === "low") counts.low += 1;
    }
    bySeverity = counts;
    defects = latest.defects.length;
    blockingFromDefects = counts.critical + counts.high;
  }
  const blockingDefects = blockingFromDefects ?? latest?.blockingDefectIds ?? null;
  const verdictMismatch =
    latestArtifact && typeof latestArtifact.verdictMismatch === "boolean"
      ? latestArtifact.verdictMismatch
      : null;
  return {
    verdict: latest?.verdict ?? null,
    defects,
    blockingDefects,
    bySeverity,
    stageRuns: sorted.length,
    verdictMismatch,
  };
}

// ---------------------------------------------------------------------------
// Captures
// ---------------------------------------------------------------------------

function summarizeCaptures(rows: Row[]): CapturesPerf | null {
  if (rows.length === 0) return null;
  let candidate = 0;
  let reference = 0;
  let other = 0;
  const versions = new Set<number>();
  const timestamps: number[] = [];
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  let firstTs: number | null = null;
  let lastTs: number | null = null;
  for (const row of rows) {
    const kind = typeof row.kind === "string" ? row.kind : "";
    if (kind === "candidate") candidate += 1;
    else if (kind === "reference") reference += 1;
    else other += 1;
    const versionId = toInteger(row.version_id);
    if (versionId !== null && versionId > 0) versions.add(versionId);
    const ts = parseTimestamp(row.created_at);
    if (ts !== null) {
      timestamps.push(ts);
      if (firstTs === null || ts < firstTs) {
        firstTs = ts;
        firstAt = typeof row.created_at === "string" ? row.created_at : new Date(ts).toISOString();
      }
      if (lastTs === null || ts > lastTs) {
        lastTs = ts;
        lastAt = typeof row.created_at === "string" ? row.created_at : new Date(ts).toISOString();
      }
    }
  }
  return {
    count: rows.length,
    candidate,
    reference,
    other,
    versions: [...versions].sort((a, b) => a - b),
    timingMs:
      timestamps.length > 0 && firstTs !== null && lastTs !== null
        ? Math.max(0, lastTs - firstTs)
        : null,
    firstAt,
    lastAt,
  };
}

// ---------------------------------------------------------------------------
// Main aggregation
// ---------------------------------------------------------------------------

function emptySummary(): PerfSummary {
  return {
    iterationCount: 0,
    statusCounts: {},
    completedCount: 0,
    correctedIterations: 0,
    correctionSuccesses: 0,
    correctionSuccessRate: null,
    avgTotalWallMs: null,
    avgTimeToApprovalMs: null,
    avgQueueMs: null,
    avgStageSumMs: null,
    avgOrchestrationOverheadMs: null,
    avgCorrections: null,
    stageStats: [],
    avgStageTimesMs: {},
    review: {
      iterationsWithReview: 0,
      pass: 0,
      correction: 0,
      otherVerdicts: 0,
      defects: null,
      blockingDefects: null,
      bySeverity: null,
    },
    captures: { total: 0, candidate: 0, reference: 0, iterationsWithCaptures: 0, avgSpanMs: null },
    agentRuns: emptyAgentRuns(),
    validation: null,
    timeBreakdown: {
      queueAvgMs: null,
      stageSumAvgMs: null,
      agentDurationAvgMs: null,
      orchestrationOverheadAvgMs: null,
      modelMs: null,
      toolMs: null,
    },
  };
}

/** Compute per-iteration performance and the aggregate campaign summary. */
export function computeIterationPerf(opts: PerfQueryOptions = {}): PerfReport {
  const nowMs =
    opts.now === undefined
      ? Date.now()
      : typeof opts.now === "number"
        ? opts.now
        : opts.now instanceof Date
          ? opts.now.getTime()
          : parseTimestamp(opts.now) ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  let ownedDb: Database.Database | null = null;
  let db: Database.Database;
  if (opts.db) {
    db = opts.db;
  } else if (opts.dbPath !== undefined) {
    if (opts.dbPath !== ":memory:" && !existsSync(opts.dbPath)) {
      throw new Error(`perf: database not found at ${opts.dbPath}`);
    }
    ownedDb = new Database(opts.dbPath, { readonly: opts.dbPath !== ":memory:" });
    db = ownedDb;
  } else {
    db = getDb();
  }

  try {
    if (!hasTable(db, "customization_iterations")) {
      return { generatedAt: nowIso, summary: emptySummary(), iterations: [] };
    }

    const iterationCols = tableColumns(db, "customization_iterations");
    const stageCols = tableColumns(db, "iteration_stages");
    const agentCols = tableColumns(db, "agent_runs");
    const validationCols = tableColumns(db, "validation_runs");
    const captureCols = tableColumns(db, "review_captures");
    const orgCols = tableColumns(db, "organizations");

    const orgSlugById = new Map<number, string>();
    if (orgCols.has("id") && orgCols.has("slug")) {
      for (const org of loadRows(db, "organizations")) {
        const id = toInteger(org.id);
        if (id !== null && typeof org.slug === "string") orgSlugById.set(id, org.slug);
      }
    }

    let iterationRows = loadRows(db, "customization_iterations");
    iterationRows = iterationRows
      .filter((row) => {
        if (opts.iterationId === undefined) return true;
        return toInteger(row.id) === opts.iterationId;
      })
      .sort((a, b) => (toInteger(a.id) ?? 0) - (toInteger(b.id) ?? 0));

    const iterationIds = new Set<number>();
    for (const row of iterationRows) {
      const id = toInteger(row.id);
      if (id !== null) iterationIds.add(id);
    }

    const stagesByIteration = new Map<number, NormalizedStage[]>();
    const stageRowsRaw =
      stageCols.has("iteration_id") && iterationIds.size > 0
        ? loadRows(db, "iteration_stages").filter((row) => {
            const id = toInteger(row.iteration_id);
            return id !== null && iterationIds.has(id);
          })
        : [];
    // Iteration status is needed to decide whether an unfinished stage is
    // actively running (elapsed now) or stale (duration unavailable).
    const statusById = new Map<number, string>();
    for (const row of iterationRows) {
      const id = toInteger(row.id);
      if (id !== null) statusById.set(id, String(row.status ?? "unknown"));
    }
    for (const raw of stageRowsRaw) {
      const iterId = toInteger(raw.iteration_id);
      if (iterId === null) continue;
      const normalized = normalizeStageRow(raw, statusById.get(iterId) ?? "unknown", nowMs);
      const list = stagesByIteration.get(iterId);
      if (list) list.push(normalized);
      else stagesByIteration.set(iterId, [normalized]);
    }
    for (const list of stagesByIteration.values()) list.sort((a, b) => a.id - b.id);

    const agentRowsByIteration = new Map<number, Row[]>();
    if (agentCols.has("iteration_id") && iterationIds.size > 0) {
      for (const row of loadRows(db, "agent_runs")) {
        const iterId = toInteger(row.iteration_id);
        if (iterId === null || !iterationIds.has(iterId)) continue;
        const list = agentRowsByIteration.get(iterId);
        if (list) list.push(row);
        else agentRowsByIteration.set(iterId, [row]);
      }
    }

    const validationRowsAll = loadRows(db, "validation_runs");
    const capturesAll = loadRows(db, "review_captures");

    const iterations: IterationPerf[] = [];
    const allStages: NormalizedStage[] = [];
    const allAgentRows: Row[] = [];
    const allValidationRows: Row[] = [];
    const seenValidationRows = new Set<Row>();

    for (const row of iterationRows) {
      const id = toInteger(row.id);
      if (id === null) continue;
      const status = typeof row.status === "string" && row.status.length > 0 ? row.status : "unknown";
      const orgId = toInteger(row.organization_id);
      const slug = orgId !== null ? orgSlugById.get(orgId) ?? null : null;
      const stageRows = stagesByIteration.get(id) ?? [];
      allStages.push(...stageRows);

      const versions = new Set<number>();
      const versionFromRow = toInteger(row.version_id);
      if (versionFromRow !== null && versionFromRow > 0) versions.add(versionFromRow);
      for (const stage of stageRows) {
        const artifact = stage.artifact;
        if (!artifact) continue;
        for (const key of ["versionId", "discardedVersionId", "version_id"]) {
          const v = toInteger(artifact[key]);
          if (v !== null && v > 0) versions.add(v);
        }
      }
      const versionIds = [...versions].sort((a, b) => a - b);
      const captureRows =
        captureCols.has("version_id") && versionIds.length > 0
          ? capturesAll.filter((c) => {
              const v = toInteger(c.version_id);
              return v !== null && versions.has(v);
            })
          : [];
      const captures = summarizeCaptures(captureRows);

      const agentRows = agentRowsByIteration.get(id) ?? [];
      allAgentRows.push(...agentRows);
      const agentRuns = summarizeAgentRuns(agentRows, agentCols);

      const commitShas = new Set<string>();
      for (const run of agentRows) {
        if (typeof run.commit_sha === "string" && run.commit_sha.length > 0) commitShas.add(run.commit_sha);
      }
      for (const stage of stageRows) {
        const artifact = stage.artifact;
        if (artifact && typeof artifact.commitSha === "string" && artifact.commitSha.length > 0) {
          commitShas.add(artifact.commitSha);
        }
      }
      const validationRows =
        validationCols.has("commit_sha") && commitShas.size > 0
          ? validationRowsAll.filter((v) => {
              if (typeof v.commit_sha !== "string") return false;
              return commitShas.has(v.commit_sha);
            })
          : [];
      for (const v of validationRows) {
        if (!seenValidationRows.has(v)) {
          seenValidationRows.add(v);
          allValidationRows.push(v);
        }
      }
      const validation = summarizeValidation(validationRows, validationCols);

      const stageAggregates = aggregateStages(stageRows);
      const stageSumMs = sumNullable(
        stageRows.map((s) => s.durationMs).filter((d): d is number => d !== null)
      );

      const stageStarts = stageRows
        .map((s) => s.startedAt)
        .filter((t): t is number => t !== null);
      const stageEnds = stageRows
        .map((s) => s.finishedAt)
        .filter((t): t is number => t !== null);
      const firstStarted = stageStarts.length > 0 ? Math.min(...stageStarts) : null;
      const lastFinished = stageEnds.length > 0 ? Math.max(...stageEnds) : null;
      let wallEnd: number | null = null;
      if (firstStarted !== null) {
        if (status === "running") wallEnd = nowMs;
        else if (lastFinished !== null) wallEnd = lastFinished;
        else if (ACTIVE_STATUSES.has(status)) wallEnd = nowMs;
      }
      const totalWallMs =
        firstStarted !== null && wallEnd !== null ? Math.max(0, wallEnd - firstStarted) : null;
      const timeToApprovalMs = status === "completed" ? totalWallMs : null;

      const createdAtRaw = typeof row.created_at === "string" ? row.created_at : null;
      const createdAtMs = parseTimestamp(row.created_at);
      let queueMs: number | null = null;
      if (createdAtMs !== null) {
        if (firstStarted !== null) queueMs = Math.max(0, firstStarted - createdAtMs);
        else if (status === "queued") queueMs = Math.max(0, nowMs - createdAtMs);
      }

      const iterationAttempt = Math.max(0, toInteger(row.attempt) ?? 0);
      const maxStageAttempt = stageRows.reduce((m, s) => Math.max(m, s.attempt), 0);
      const maxAttempt = Math.max(iterationAttempt, maxStageAttempt);
      const corrections = maxAttempt;
      const attemptCount = maxAttempt + 1;

      const stageReruns = new Map<string, number>();
      for (const stage of stageRows) {
        const key = `${stage.attempt}\u0000${stage.stage}`;
        stageReruns.set(key, (stageReruns.get(key) ?? 0) + 1);
      }
      let retries = 0;
      for (const count of stageReruns.values()) retries += Math.max(0, count - 1);
      const failedStages = stageRows.filter((s) => s.status === "failed").length;

      const reviewRows = stageRows.filter((s) => s.stage === "review");
      const review = summarizeReview(reviewRows, row);

      const agentMs = agentRuns.durationMs;
      const nonAgentMs =
        agentMs !== null && stageSumMs !== null ? Math.max(0, stageSumMs - agentMs) : null;

      iterations.push({
        id,
        slug,
        status,
        attempt: iterationAttempt,
        attemptCount,
        corrections,
        corrected: corrections > 0,
        retries,
        failedStages,
        firstStageStartedAt: firstStarted !== null ? new Date(firstStarted).toISOString() : null,
        lastStageFinishedAt: lastFinished !== null ? new Date(lastFinished).toISOString() : null,
        totalWallMs,
        timeToApprovalMs,
        queueMs,
        stages: stageAggregates,
        review,
        captures,
        agentRuns,
        validation,
        timeBreakdown: {
          queueMs,
          totalWallMs,
          stageSumMs,
          agentMs,
          nonAgentMs,
          modelMs: null,
          toolMs: null,
        },
        error: typeof row.error === "string" && row.error.length > 0 ? row.error : null,
        createdAt: createdAtRaw,
      });
    }

    // ---- aggregate summary ----
    const statusCounts = new Map<string, number>();
    for (const it of iterations) statusCounts.set(it.status, (statusCounts.get(it.status) ?? 0) + 1);
    const completed = iterations.filter((it) => it.status === "completed");
    const correctedIterations = iterations.filter((it) => it.corrected);
    const correctionSuccesses = correctedIterations.filter((it) => it.status === "completed").length;
    const correctionSuccessRate =
      correctedIterations.length > 0 ? roundRatio(correctionSuccesses / correctedIterations.length) : null;

    const wallValues = iterations
      .map((it) => it.totalWallMs)
      .filter((v): v is number => v !== null);
    const approvalValues = completed
      .map((it) => it.timeToApprovalMs)
      .filter((v): v is number => v !== null);
    const queueValues = iterations.map((it) => it.queueMs).filter((v): v is number => v !== null);
    const stageSumValues = iterations
      .map((it) => it.timeBreakdown.stageSumMs)
      .filter((v): v is number => v !== null);
    const overheadValues = iterations
      .map((it) => it.timeBreakdown.nonAgentMs)
      .filter((v): v is number => v !== null);
    const agentDurationValues = iterations
      .map((it) => it.agentRuns.durationMs)
      .filter((v): v is number => v !== null);

    const stageStats = aggregateStages(allStages);
    const avgStageTimesMs: Record<string, number | null> = {};
    for (const stat of stageStats) avgStageTimesMs[stat.stage] = stat.avgMs;

    const reviewSummary: ReviewSummary = {
      iterationsWithReview: 0,
      pass: 0,
      correction: 0,
      otherVerdicts: 0,
      defects: null,
      blockingDefects: null,
      bySeverity: null,
    };
    let defectsTotal = 0;
    let anyDefects = false;
    let blockingTotal = 0;
    let anyBlocking = false;
    const severityTotals = { critical: 0, high: 0, medium: 0, low: 0 };
    let anySeverity = false;
    for (const it of iterations) {
      const r = it.review;
      if (!r) continue;
      reviewSummary.iterationsWithReview += 1;
      if (r.verdict === "pass") reviewSummary.pass += 1;
      else if (r.verdict === "correction") reviewSummary.correction += 1;
      else reviewSummary.otherVerdicts += 1;
      if (r.defects !== null) {
        defectsTotal += r.defects;
        anyDefects = true;
      }
      if (r.blockingDefects !== null) {
        blockingTotal += r.blockingDefects;
        anyBlocking = true;
      }
      if (r.bySeverity) {
        anySeverity = true;
        severityTotals.critical += r.bySeverity.critical;
        severityTotals.high += r.bySeverity.high;
        severityTotals.medium += r.bySeverity.medium;
        severityTotals.low += r.bySeverity.low;
      }
    }
    reviewSummary.defects = anyDefects ? defectsTotal : null;
    reviewSummary.blockingDefects = anyBlocking ? blockingTotal : null;
    reviewSummary.bySeverity = anySeverity ? severityTotals : null;

    const captureSummary: CapturesSummary = {
      total: 0,
      candidate: 0,
      reference: 0,
      iterationsWithCaptures: 0,
      avgSpanMs: null,
    };
    const spanValues: number[] = [];
    for (const it of iterations) {
      if (!it.captures) continue;
      captureSummary.iterationsWithCaptures += 1;
      captureSummary.total += it.captures.count;
      captureSummary.candidate += it.captures.candidate;
      captureSummary.reference += it.captures.reference;
      if (it.captures.timingMs !== null) spanValues.push(it.captures.timingMs);
    }
    captureSummary.avgSpanMs = average(spanValues);

    const summaryAgentRuns = summarizeAgentRuns(allAgentRows, agentCols);
    const summaryValidation = summarizeValidation(allValidationRows, validationCols);
    const avgQueueMs = average(queueValues);
    const avgStageSumMs = average(stageSumValues);
    const avgOrchestrationOverheadMs = average(overheadValues);
    const agentDurationAvgMs = average(agentDurationValues);

    const summary: PerfSummary = {
      iterationCount: iterations.length,
      statusCounts: sortedRecord(statusCounts),
      completedCount: completed.length,
      correctedIterations: correctedIterations.length,
      correctionSuccesses,
      correctionSuccessRate,
      avgTotalWallMs: average(wallValues),
      avgTimeToApprovalMs: average(approvalValues),
      avgQueueMs,
      avgStageSumMs,
      avgOrchestrationOverheadMs,
      avgCorrections:
        iterations.length > 0
          ? roundRatio(
              iterations.reduce((sum, it) => sum + it.corrections, 0) / iterations.length
            )
          : null,
      stageStats,
      avgStageTimesMs,
      review: reviewSummary,
      captures: captureSummary,
      agentRuns: summaryAgentRuns,
      validation: summaryValidation,
      timeBreakdown: {
        queueAvgMs: avgQueueMs,
        stageSumAvgMs: avgStageSumMs,
        agentDurationAvgMs,
        orchestrationOverheadAvgMs: avgOrchestrationOverheadMs,
        modelMs: null,
        toolMs: null,
      },
    };

    return { generatedAt: nowIso, summary, iterations };
  } finally {
    if (ownedDb) ownedDb.close();
  }
}

// ---------------------------------------------------------------------------
// Markdown formatting
// ---------------------------------------------------------------------------

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "null";
  const n = Math.max(0, ms);
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(2)}s`;
}

function fmtNumber(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined) return "null";
  return Number.isInteger(n) ? String(n) : n.toFixed(digits);
}

function fmtRecord(counts: Record<string, number>): string {
  const keys = Object.keys(counts).sort((a, b) => a.localeCompare(b));
  if (keys.length === 0) return "null";
  return keys.map((k) => `${k}=${counts[k]}`).join(", ");
}

function fmtReview(review: ReviewPerf | null): string {
  if (!review) return "null";
  const verdict = review.verdict ?? "null";
  if (review.defects === null) return `${verdict}, defects null`;
  const sev = review.bySeverity
    ? `c${review.bySeverity.critical}/h${review.bySeverity.high}/m${review.bySeverity.medium}/l${review.bySeverity.low}`
    : "severity null";
  return `${verdict}, defects ${review.defects} (${sev}), blocking ${review.blockingDefects ?? "null"}`;
}

function fmtStageList(stages: StageAggregate[]): string {
  if (stages.length === 0) return "none";
  return stages
    .map((s) => {
      const counts = [`${s.passed}p`, `${s.failed}f`];
      if (s.running > 0) counts.push(`${s.running}r`);
      if (s.other > 0) counts.push(`${s.other}o`);
      return `${s.stage} ${fmtMs(s.totalMs)} (${counts.join("/")})`;
    })
    .join("; ");
}

function fmtValidation(validation: ValidationPerf | null): string {
  if (!validation) return "null";
  const checks = validation.byCheck
    .map(
      (c) =>
        `${c.name} ${fmtMs(c.avgDurationMs)} avg (${c.runs} runs, ${c.passed}p/${c.failed}f)`
    )
    .join(", ");
  return `${validation.runs} run(s), ${validation.totalChecks} check(s) (${validation.checksPassed}p/${validation.checksFailed}f), avg check ${fmtMs(
    validation.avgCheckDurationMs
  )}${checks ? ` [${checks}]` : ""}`;
}

function fmtTokens(tokens: AgentTokenTotals | null): string {
  if (!tokens) return "null";
  return `${tokens.total} total (in ${tokens.input}, out ${tokens.output})`;
}

function fmtOutcomeCost(
  runs: number,
  runsWithUsage: number,
  durationMs: number | null,
  avgDurationMs: number | null,
  toolCalls: number | null,
  editCalls: number | null,
  tokens: AgentTokenTotals | null
): string {
  return `${runs} run(s): duration ${fmtMs(durationMs)} (avg ${fmtMs(
    avgDurationMs
  )}), tools ${fmtNumber(toolCalls, 0)}, edits ${fmtNumber(
    editCalls,
    0
  )}, tokens ${fmtTokens(tokens)} (usage ${runsWithUsage}/${runs})`;
}

function fmtAgentCoverage(agent: AgentRunsPerf): string {
  return `duration ${agent.runsWithDuration}/${agent.count} (missing ${agent.runsMissingDuration}), usage ${agent.runsWithUsage}/${agent.count} (missing ${agent.runsMissingUsage}), tools ${agent.runsWithToolCalls}/${agent.count} (missing ${agent.runsMissingToolCalls}), edits ${agent.runsWithEditCalls}/${agent.count} (missing ${agent.runsMissingEditCalls})`;
}

function fmtAgentRuns(agent: AgentRunsPerf): string {
  const models =
    Object.keys(agent.byModel).length > 0
      ? Object.entries(agent.byModel)
          .map(([m, s]) => `${m} ${fmtMs(s.durationMs)}/${s.runs}r`)
          .join(", ")
      : "null";
  const stages = fmtRecord(agent.byStage);
  const tools =
    agent.toolCalls === null && agent.editCalls === null
      ? "tool/edit null"
      : `tool calls ${fmtNumber(agent.toolCalls, 0)}, edit calls ${fmtNumber(
          agent.editCalls,
          0
        )}, per edit ${fmtNumber(agent.toolCallsPerEdit)}`;
  const firstEdit = agent.firstEdit
    ? `${fmtMs(agent.firstEdit.avgMs)} avg (min ${fmtMs(agent.firstEdit.minMs)}, max ${fmtMs(
        agent.firstEdit.maxMs
      )}, n=${agent.firstEdit.count})`
    : "null";
  return `${agent.count} run(s), duration ${fmtMs(agent.durationMs)} (avg ${fmtMs(
    agent.avgDurationMs
  )}); stages ${stages}; models ${models}; ${tools}; first edit ${firstEdit}; tokens ${fmtTokens(
    agent.tokens
  )}; failed ${agent.failedRuns} (${fmtRecord(
    agent.failedByStatus
  )}): duration ${fmtMs(agent.failedDurationMs)} (avg ${fmtMs(
    agent.failedAvgDurationMs
  )}), tools ${fmtNumber(agent.failedToolCalls, 0)}, edits ${fmtNumber(
    agent.failedEditCalls,
    0
  )}, tokens ${fmtTokens(agent.failedTokens)} (usage ${agent.failedRunsWithUsage}/${
    agent.failedRuns
  }); succeeded ${agent.succeededRuns} (avg ${fmtMs(
    agent.succeededAvgDurationMs
  )}, tokens ${fmtTokens(agent.succeededTokens)}); other status ${agent.otherStatusRuns}; coverage ${fmtAgentCoverage(agent)}`;
}

/** Format a computed report as compact markdown tables + per-iteration bullets. */
export function formatPerfReport(report: PerfReport): string {
  const lines: string[] = [];
  lines.push("# Iteration Performance Report");
  lines.push("");
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  const s = report.summary;
  lines.push(`| Iterations | ${s.iterationCount} |`);
  lines.push(`| Status counts | ${fmtRecord(s.statusCounts)} |`);
  lines.push(`| Completed | ${s.completedCount} |`);
  lines.push(`| Corrected iterations | ${s.correctedIterations} |`);
  lines.push(
    `| Correction success rate | ${
      s.correctionSuccessRate === null ? "null" : `${(s.correctionSuccessRate * 100).toFixed(2)}% (${s.correctionSuccesses}/${s.correctedIterations})`
    } |`
  );
  lines.push(`| Avg corrections | ${fmtNumber(s.avgCorrections)} |`);
  lines.push(`| Avg total wall time | ${fmtMs(s.avgTotalWallMs)} |`);
  lines.push(`| Avg time to approval | ${fmtMs(s.avgTimeToApprovalMs)} |`);
  lines.push(`| Avg queue time | ${fmtMs(s.avgQueueMs)} |`);
  lines.push(`| Avg stage sum | ${fmtMs(s.avgStageSumMs)} |`);
  lines.push(
    `| Avg orchestration/non-agent | ${fmtMs(s.avgOrchestrationOverheadMs)} |`
  );
  lines.push(
    `| Review verdicts | ${s.review.iterationsWithReview} reviewed, pass ${s.review.pass}, correction ${s.review.correction}, other ${s.review.otherVerdicts} |`
  );
  lines.push(
    `| Review defects | total ${fmtNumber(s.review.defects, 0)}, blocking ${fmtNumber(
      s.review.blockingDefects,
      0
    )}, by severity ${
      s.review.bySeverity
        ? `c${s.review.bySeverity.critical}/h${s.review.bySeverity.high}/m${s.review.bySeverity.medium}/l${s.review.bySeverity.low}`
        : "null"
    } |`
  );
  lines.push(
    `| Captures | total ${s.captures.total}, candidate ${s.captures.candidate}, reference ${s.captures.reference}, avg span ${fmtMs(
      s.captures.avgSpanMs
    )} |`
  );
  lines.push(`| Agent runs | ${s.agentRuns.count} |`);
  lines.push(`| Agent run outcomes | succeeded ${s.agentRuns.succeededRuns}, failed ${s.agentRuns.failedRuns} (${fmtRecord(s.agentRuns.failedByStatus)}), other status ${s.agentRuns.otherStatusRuns} |`);
  lines.push(`| Agent duration | ${fmtMs(s.agentRuns.durationMs)} (avg ${fmtMs(s.agentRuns.avgDurationMs)}) |`);
  lines.push(
    `| Agent telemetry coverage | ${fmtAgentCoverage(s.agentRuns)} |`
  );
  lines.push(
    `| Failed agent run cost/time | ${fmtOutcomeCost(
      s.agentRuns.failedRuns,
      s.agentRuns.failedRunsWithUsage,
      s.agentRuns.failedDurationMs,
      s.agentRuns.failedAvgDurationMs,
      s.agentRuns.failedToolCalls,
      s.agentRuns.failedEditCalls,
      s.agentRuns.failedTokens
    )} |`
  );
  lines.push(
    `| Succeeded agent run cost/time | ${fmtOutcomeCost(
      s.agentRuns.succeededRuns,
      s.agentRuns.succeededRunsWithUsage,
      s.agentRuns.succeededDurationMs,
      s.agentRuns.succeededAvgDurationMs,
      s.agentRuns.succeededToolCalls,
      s.agentRuns.succeededEditCalls,
      s.agentRuns.succeededTokens
    )} |`
  );
  lines.push(
    `| Tool calls / edit | ${fmtNumber(s.agentRuns.toolCallsPerEdit)} (tools ${fmtNumber(
      s.agentRuns.toolCalls,
      0
    )}, edits ${fmtNumber(s.agentRuns.editCalls, 0)}, tokens ${fmtTokens(s.agentRuns.tokens)}) |`
  );
  lines.push(
    `| First edit | ${
      s.agentRuns.firstEdit
        ? `avg ${fmtMs(s.agentRuns.firstEdit.avgMs)} (min ${fmtMs(
            s.agentRuns.firstEdit.minMs
          )}, max ${fmtMs(s.agentRuns.firstEdit.maxMs)})`
        : "null"
    } |`
  );
  lines.push(
    `| Validation | ${
      s.validation
        ? `${s.validation.runs} run(s), ${s.validation.totalChecks} check(s), avg check ${fmtMs(
            s.validation.avgCheckDurationMs
          )}`
        : "null"
    } |`
  );
  lines.push(`| Time: model / tool | ${s.timeBreakdown.modelMs ?? "null"} / ${s.timeBreakdown.toolMs ?? "null"} |`);

  if (Object.keys(s.agentRuns.byModel).length > 0) {
    lines.push("");
    lines.push("### Agent runs by model");
    lines.push("");
    lines.push("| Model | Runs | Duration | Tool calls | Edit calls | First edit avg |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const [model, m] of Object.entries(s.agentRuns.byModel)) {
      lines.push(
        `| ${model} | ${m.runs} | ${fmtMs(m.durationMs)} | ${fmtNumber(
          m.toolCalls,
          0
        )} | ${fmtNumber(m.editCalls, 0)} | ${fmtMs(m.firstEditAvgMs)} |`
      );
    }
  }

  const slo = formatLatencySlo(evaluateLatencySlo(report));
  if (slo) {
    lines.push("");
    lines.push(slo);
  }

  if (s.stageStats.length > 0) {
    lines.push("");
    lines.push("## Stage timings");
    lines.push("");
    lines.push("| Stage | Runs | Passed | Failed | Running | Total | Avg | Passed total | Failed total |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const st of s.stageStats) {
      lines.push(
        `| ${st.stage} | ${st.runs} | ${st.passed} | ${st.failed} | ${st.running} | ${fmtMs(
          st.totalMs
        )} | ${fmtMs(st.avgMs)} | ${fmtMs(st.passedMs)} | ${fmtMs(st.failedMs)} |`
      );
    }
  }

  if (s.validation && s.validation.byCheck.length > 0) {
    lines.push("");
    lines.push("## Validation checks");
    lines.push("");
    lines.push("| Check | Runs | Passed | Failed | Avg duration | Total duration |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const c of s.validation.byCheck) {
      lines.push(
        `| ${c.name} | ${c.runs} | ${c.passed} | ${c.failed} | ${fmtMs(c.avgDurationMs)} | ${fmtMs(
          c.totalDurationMs
        )} |`
      );
    }
  }

  lines.push("");
  lines.push("## Iterations");
  lines.push("");
  if (report.iterations.length === 0) {
    lines.push("No iterations found.");
    return `${lines.join("\n")}\n`;
  }
  lines.push("| ID | Slug | Status | Attempts | Corrections | Retries | Wall | Approval | Queue | Review | Defects | Captures | Agent runs |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const it of report.iterations) {
    lines.push(
      `| ${it.id} | ${it.slug ?? "null"} | ${it.status} | ${it.attemptCount} | ${
        it.corrections
      } | ${it.retries} | ${fmtMs(it.totalWallMs)} | ${fmtMs(it.timeToApprovalMs)} | ${fmtMs(
        it.queueMs
      )} | ${it.review?.verdict ?? "null"} | ${fmtNumber(it.review?.defects, 0)} | ${
        it.captures?.count ?? "null"
      } | ${it.agentRuns.count} |`
    );
  }
  lines.push("");
  lines.push("### Details");
  for (const it of report.iterations) {
    lines.push("");
    lines.push(`#### Iteration ${it.id} — ${it.slug ?? "unknown"} (${it.status})`);
    lines.push(
      `- Wall: ${fmtMs(it.totalWallMs)} (approval ${fmtMs(it.timeToApprovalMs)}); queue: ${fmtMs(
        it.queueMs
      )}; attempts: ${it.attemptCount} (corrections ${it.corrections}, retries ${
        it.retries
      }, failed stages ${it.failedStages})`
    );
    lines.push(`- Stages: ${fmtStageList(it.stages)}`);
    lines.push(`- Review: ${fmtReview(it.review)}`);
    lines.push(`- Agent runs: ${fmtAgentRuns(it.agentRuns)}`);
    lines.push(
      `- Time breakdown: queue ${fmtMs(it.timeBreakdown.queueMs)}; stage sum ${fmtMs(
        it.timeBreakdown.stageSumMs
      )}; agent ${fmtMs(it.timeBreakdown.agentMs)}; non-agent ${fmtMs(
        it.timeBreakdown.nonAgentMs
      )}; model ${it.timeBreakdown.modelMs ?? "null"}; tool ${it.timeBreakdown.toolMs ?? "null"}`
    );
    lines.push(`- Validation: ${fmtValidation(it.validation)}`);
    lines.push(
      `- Captures: ${
        it.captures
          ? `${it.captures.count} (candidate ${it.captures.candidate}, reference ${
              it.captures.reference
            }, other ${it.captures.other}); span ${fmtMs(it.captures.timingMs)}; versions ${it.captures.versions.join(
              ","
            ) || "null"}`
          : "null"
      }`
    );
    if (it.error) lines.push(`- Error: ${it.error}`);
  }
  return `${lines.join("\n")}\n`;
}
