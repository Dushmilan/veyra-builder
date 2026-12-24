import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDb, runMigrations } from "./db";
import { dataDir } from "./git";

/**
 * Agent execution trace contract (observability Phase 1-2).
 *
 * A trace spans one logical agent workflow; each model turn is an execution
 * linked to its parent execution and (when the turn ran through
 * worker/agent.ts) to the existing `agent_runs` telemetry row. Raw prompt and
 * response blobs are written under `data/traces/<trace_id>/` with hashes and
 * byte counts stored in SQLite; persistence is size-capped and can be disabled
 * with a single constant (`TRACE_BLOBS_ENABLED`).
 *
 * Every writer in this module is best-effort: telemetry failures are swallowed
 * and must never fail or alter an agent turn.
 */

/** Single switch to disable raw prompt/response blob persistence. */
export const TRACE_BLOBS_ENABLED = true;

/** Maximum bytes persisted per prompt/response blob (hashes cover full text). */
export const TRACE_BLOB_MAX_BYTES = 512 * 1024;

export const TRACE_KINDS = ["discovery", "generation"] as const;

export type TraceKind = (typeof TRACE_KINDS)[number];

export const TRACE_STATUSES = ["running", "success", "failed"] as const;

export type TraceStatus = (typeof TRACE_STATUSES)[number];

export const EXECUTION_STATUSES = ["running", "success", "failed"] as const;

export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

export const REPAIR_AUTH_STATUSES = ["authorized", "unauthorized"] as const;

export type RepairAuthStatus = (typeof REPAIR_AUTH_STATUSES)[number];

/** Prompt template identifiers and versions recorded on every execution. */
export const PROMPT_TEMPLATES = {
  discovery: { name: "discovery", version: "discovery-v2" },
  fidelityAudit: { name: "fidelity-audit", version: "fidelity-audit-v2" },
  fidelityRepair: { name: "fidelity-repair", version: "fidelity-repair-v2" },
} as const;

export interface PipelineTrace {
  id: string;
  kind: string;
  organizationId: number | null;
  status: TraceStatus;
  promptVersion: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
  metadata: Record<string, unknown>;
}

export interface AgentExecution {
  id: string;
  traceId: string;
  parentExecutionId: string | null;
  agentRunId: number | null;
  stage: string;
  turn: number;
  model: string | null;
  status: ExecutionStatus;
  promptTemplate: string | null;
  promptTemplateVersion: string | null;
  promptSha256: string | null;
  promptBytes: number | null;
  promptArtifact: string | null;
  promptTruncated: boolean;
  rawResponseSha256: string | null;
  rawResponseBytes: number | null;
  rawResponseArtifact: string | null;
  rawResponseTruncated: boolean;
  parsedSha256: string | null;
  normalizedSha256: string | null;
  validatedSha256: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  toolCallCount: number;
  editCallCount: number;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
  metadata: Record<string, unknown>;
}

export interface ToolCallTrace {
  executionId: string;
  toolCallId: string | null;
  name: string;
  isEdit: boolean;
  sequence: number;
  observedAt: string;
}

export interface FidelityFinding {
  issueId: string;
  kind: string;
  path: string;
  description: string;
  briefEvidence: string;
  recommendation: string;
}

export interface RepairApplication {
  traceId: string;
  auditExecutionId: string | null;
  repairExecutionId: string | null;
  repairTurn: number;
  findingIds: string[];
  beforeSha256: string;
  afterSha256: string;
  diff: unknown;
  authStatus: RepairAuthStatus;
  authDetails: unknown;
}

export function newTraceId(): string {
  return `trc_${randomUUID().replace(/-/g, "")}`;
}

export function newExecutionId(): string {
  return `exe_${randomUUID().replace(/-/g, "")}`;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string" || type === "boolean") return JSON.stringify(value);
  if (type === "number") return Number.isFinite(value as number) ? JSON.stringify(value) : "null";
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined ? "null" : stableStringify(item)))
      .join(",")}]`;
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => {
        const item = record[key];
        return item !== undefined && typeof item !== "function" && typeof item !== "symbol";
      })
      .sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return "null";
}

/** Deterministic JSON serialization (object keys sorted recursively). */
export function canonicalJson(value: unknown): string {
  return stableStringify(value);
}

/** SHA-256 of the canonical JSON form of a value. */
export function hashJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

function errorText(error: unknown): string | null {
  if (error === undefined || error === null) return null;
  return error instanceof Error ? error.message : String(error);
}

function metadataJson(metadata: Record<string, unknown> | undefined): string | null {
  if (metadata === undefined) return null;
  try {
    return JSON.stringify(metadata);
  } catch {
    return null;
  }
}

function mergeMetadataJson(
  table: "pipeline_traces" | "agent_executions",
  id: string,
  metadata: Record<string, unknown> | undefined
): string | null {
  if (metadata === undefined) return null;
  try {
    const row = getDb()
      .prepare(`SELECT metadata_json FROM ${table} WHERE id = ?`)
      .get(id) as { metadata_json?: string } | undefined;
    const parsed = row?.metadata_json ? (JSON.parse(row.metadata_json) as unknown) : {};
    const existing =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    return JSON.stringify({ ...existing, ...metadata });
  } catch {
    return metadataJson(metadata);
  }
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

export interface ArtifactWriteResult {
  /** Path relative to the Builder data dir, or null when not persisted. */
  path: string | null;
  truncated: boolean;
  /** Full content size in bytes (not the truncated size). */
  bytes: number;
}

/**
 * Persist one prompt/response blob under `data/traces/<traceId>/`.
 * Size-capped; never throws.
 */
export function writeTraceArtifact(
  traceId: string,
  executionId: string,
  kind: "prompt" | "response",
  content: string
): ArtifactWriteResult {
  const bytes = Buffer.byteLength(content, "utf8");
  if (!TRACE_BLOBS_ENABLED) return { path: null, truncated: false, bytes };
  try {
    const safeTrace = safeSegment(traceId);
    const safeExecution = safeSegment(executionId);
    const dir = join(dataDir(), "traces", safeTrace);
    mkdirSync(dir, { recursive: true });
    const raw = Buffer.from(content, "utf8");
    let stored = raw;
    let truncated = false;
    if (raw.byteLength > TRACE_BLOB_MAX_BYTES) {
      const omitted = raw.byteLength - TRACE_BLOB_MAX_BYTES;
      stored = Buffer.concat([
        raw.subarray(0, TRACE_BLOB_MAX_BYTES),
        Buffer.from(`\n[truncated: ${omitted} bytes omitted]`, "utf8"),
      ]);
      truncated = true;
    }
    const filename = `${safeExecution}.${kind}.txt`;
    writeFileSync(join(dir, filename), stored);
    return { path: `traces/${safeTrace}/${filename}`, truncated, bytes };
  } catch {
    return { path: null, truncated: false, bytes };
  }
}

export interface StartTraceArgs {
  kind: TraceKind | string;
  organizationId?: number | null;
  promptVersion?: string | null;
  metadata?: Record<string, unknown>;
}

/** Create a running trace row; returns its id or null when telemetry failed. */
export function startTrace(args: StartTraceArgs): string | null {
  try {
    runMigrations();
    const id = newTraceId();
    const startedAt = new Date().toISOString();
    getDb()
      .prepare(
        `INSERT INTO pipeline_traces
           (id, kind, organization_id, status, prompt_version, started_at, metadata_json)
         VALUES (?, ?, ?, 'running', ?, ?, ?)`
      )
      .run(
        id,
        args.kind,
        args.organizationId ?? null,
        args.promptVersion ?? null,
        startedAt,
        metadataJson(args.metadata) ?? "{}"
      );
    return id;
  } catch {
    return null;
  }
}

export function finishTrace(
  traceId: string | null,
  args: { status: TraceStatus; error?: unknown; metadata?: Record<string, unknown> }
): void {
  if (!traceId) return;
  try {
    const finishedAt = new Date().toISOString();
    getDb()
      .prepare(
        `UPDATE pipeline_traces
         SET status = ?,
             finished_at = ?,
             duration_ms = MAX(0, CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER)),
             error = ?,
             metadata_json = COALESCE(?, metadata_json)
         WHERE id = ?`
      )
      .run(
        args.status,
        finishedAt,
        finishedAt,
        errorText(args.error),
        mergeMetadataJson("pipeline_traces", traceId, args.metadata),
        traceId
      );
  } catch {
    // Best-effort telemetry.
  }
}

export interface StartExecutionArgs {
  stage: string;
  turn?: number;
  parentExecutionId?: string | null;
  agentRunId?: number | null;
  model?: string | null;
  promptTemplate?: string | null;
  promptTemplateVersion?: string | null;
  prompt?: string;
  metadata?: Record<string, unknown>;
}

/** Create a running execution row and persist its prompt blob (best-effort). */
export function startExecution(traceId: string, args: StartExecutionArgs): string | null {
  try {
    runMigrations();
    const id = newExecutionId();
    const startedAt = new Date().toISOString();
    const hasPrompt = typeof args.prompt === "string";
    const prompt = hasPrompt ? (args.prompt as string) : "";
    const promptBytes = hasPrompt ? Buffer.byteLength(prompt, "utf8") : null;
    const promptSha = hasPrompt ? sha256Hex(prompt) : null;
    const artifact = hasPrompt ? writeTraceArtifact(traceId, id, "prompt", prompt) : null;
    getDb()
      .prepare(
        `INSERT INTO agent_executions
           (id, trace_id, parent_execution_id, agent_run_id, stage, turn, model, status,
            prompt_template, prompt_template_version, prompt_sha256, prompt_bytes,
            prompt_artifact, prompt_truncated, started_at, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        traceId,
        args.parentExecutionId ?? null,
        args.agentRunId ?? null,
        args.stage,
        args.turn ?? 0,
        args.model ?? null,
        args.promptTemplate ?? null,
        args.promptTemplateVersion ?? null,
        promptSha,
        promptBytes,
        artifact?.path ?? null,
        artifact?.truncated ? 1 : 0,
        startedAt,
        metadataJson(args.metadata) ?? "{}"
      );
    return id;
  } catch {
    return null;
  }
}

/** Record the full raw response text hash and (size-capped) blob for an execution. */
export function recordRawResponse(executionId: string | null | undefined, text: string): void {
  if (!executionId) return;
  try {
    const db = getDb();
    const row = db
      .prepare("SELECT trace_id FROM agent_executions WHERE id = ?")
      .get(executionId) as { trace_id: string } | undefined;
    if (!row) return;
    const bytes = Buffer.byteLength(text, "utf8");
    const hash = sha256Hex(text);
    const artifact = writeTraceArtifact(row.trace_id, executionId, "response", text);
    db.prepare(
      `UPDATE agent_executions
       SET raw_response_sha256 = ?, raw_response_bytes = ?,
           raw_response_artifact = ?, raw_response_truncated = ?
       WHERE id = ?`
    ).run(hash, bytes, artifact.path, artifact.truncated ? 1 : 0, executionId);
  } catch {
    // Best-effort telemetry.
  }
}

export interface ExecutionHashes {
  parsed?: unknown;
  normalized?: unknown;
  validated?: unknown;
}

/** Record canonical JSON hashes for the parse → normalize → validate chain. */
export function recordExecutionHashes(
  executionId: string | null | undefined,
  hashes: ExecutionHashes
): void {
  if (!executionId) return;
  try {
    const assignments: string[] = [];
    const values: unknown[] = [];
    const fields: Array<[keyof ExecutionHashes, string]> = [
      ["parsed", "parsed_sha256"],
      ["normalized", "normalized_sha256"],
      ["validated", "validated_sha256"],
    ];
    for (const [field, column] of fields) {
      if (hashes[field] !== undefined) {
        assignments.push(`${column} = ?`);
        values.push(hashJson(hashes[field]));
      }
    }
    if (assignments.length === 0) return;
    values.push(executionId);
    getDb()
      .prepare(`UPDATE agent_executions SET ${assignments.join(", ")} WHERE id = ?`)
      .run(...values);
  } catch {
    // Best-effort telemetry.
  }
}

/** Link an execution to its agent_runs ledger row (when runAgent executed it). */
export function linkExecutionAgentRun(
  executionId: string | null | undefined,
  args: { agentRunId: number; model?: string | null }
): void {
  if (!executionId) return;
  try {
    getDb()
      .prepare(
        "UPDATE agent_executions SET agent_run_id = ?, model = COALESCE(?, model) WHERE id = ?"
      )
      .run(args.agentRunId, args.model ?? null, executionId);
  } catch {
    // Best-effort telemetry.
  }
}

export interface RecordToolCallArgs {
  toolCallId?: string | null;
  name: string;
  isEdit: boolean;
  sequence: number;
  observedAt?: string;
}

/**
 * Attach observed filesystem mutation evidence to the tool call that was
 * active when the mutation was observed. Best-effort; sequence is the last
 * observed tool call sequence (or null when no tool call row exists yet).
 */
export function recordToolCallMutation(
  executionId: string | null | undefined,
  sequence: number | null,
  paths: string[]
): void {
  if (!executionId || paths.length === 0) return;
  try {
    const db = getDb();
    const row =
      sequence !== null
        ? (db
            .prepare(
              "SELECT id FROM tool_calls WHERE execution_id = ? AND sequence = ? ORDER BY id DESC LIMIT 1"
            )
            .get(executionId, sequence) as { id: number } | undefined)
        : (db
            .prepare(
              "SELECT id FROM tool_calls WHERE execution_id = ? ORDER BY sequence DESC, id DESC LIMIT 1"
            )
            .get(executionId) as { id: number } | undefined);
    if (!row) return;
    db.prepare(
      `UPDATE tool_calls
          SET has_mutation = 1,
              mutation_paths_json = ?
        WHERE id = ?`
    ).run(JSON.stringify(paths), row.id);
  } catch {
    // Best-effort telemetry.
  }
}

export interface RecordExecutionMutationsArgs {
  mutationEvents: number;
  paths: string[];
}

/** Persist observed filesystem mutation counts/paths on a trace execution. */
export function recordExecutionMutations(
  executionId: string | null | undefined,
  args: RecordExecutionMutationsArgs
): void {
  if (!executionId) return;
  try {
    getDb()
      .prepare(
        `UPDATE agent_executions
            SET mutation_events = ?,
                mutation_paths_json = ?
          WHERE id = ?`
      )
      .run(args.mutationEvents, JSON.stringify(args.paths), executionId);
  } catch {
    // Best-effort telemetry.
  }
}

export function recordToolCall(
  executionId: string | null | undefined,
  call: RecordToolCallArgs
): void {
  if (!executionId) return;
  try {
    getDb()
      .prepare(
        `INSERT INTO tool_calls
           (execution_id, tool_call_id, name, is_edit, sequence, observed_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        executionId,
        call.toolCallId ?? null,
        call.name,
        call.isEdit ? 1 : 0,
        call.sequence,
        call.observedAt ?? new Date().toISOString()
      );
  } catch {
    // Best-effort telemetry.
  }
}

export interface RecordExecutionUsageArgs {
  input?: number | null;
  output?: number | null;
  total?: number | null;
  toolCallCount?: number;
  editCallCount?: number;
  model?: string | null;
}

export function recordExecutionUsage(
  executionId: string | null | undefined,
  usage: RecordExecutionUsageArgs
): void {
  if (!executionId) return;
  try {
    getDb()
      .prepare(
        `UPDATE agent_executions
         SET input_tokens = COALESCE(?, input_tokens),
             output_tokens = COALESCE(?, output_tokens),
             total_tokens = COALESCE(?, total_tokens),
             tool_call_count = COALESCE(?, tool_call_count),
             edit_call_count = COALESCE(?, edit_call_count),
             model = COALESCE(?, model)
         WHERE id = ?`
      )
      .run(
        usage.input ?? null,
        usage.output ?? null,
        usage.total ?? null,
        usage.toolCallCount ?? null,
        usage.editCallCount ?? null,
        usage.model ?? null,
        executionId
      );
  } catch {
    // Best-effort telemetry.
  }
}

export function finishExecution(
  executionId: string | null | undefined,
  args: { status: ExecutionStatus; error?: unknown; metadata?: Record<string, unknown> }
): void {
  if (!executionId) return;
  try {
    const finishedAt = new Date().toISOString();
    getDb()
      .prepare(
        `UPDATE agent_executions
         SET status = ?,
             finished_at = ?,
             duration_ms = MAX(0, CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER)),
             error = ?,
             metadata_json = COALESCE(?, metadata_json)
         WHERE id = ?`
      )
      .run(
        args.status,
        finishedAt,
        finishedAt,
        errorText(args.error),
        mergeMetadataJson("agent_executions", executionId, args.metadata),
        executionId
      );
  } catch {
    // Best-effort telemetry.
  }
}

export interface RecordFindingsArgs {
  traceId: string | null;
  executionId: string | null;
  auditTurn: number;
  verdict: string;
  issues: Array<{
    id: string;
    kind: string;
    path: string;
    description: string;
    briefEvidence: string;
    recommendation: string;
    assumptionClass?: string;
    provenanceOrigin?: string;
  }>;
}

/** Persist the issue rows from one audit execution (best-effort). */
export function recordFidelityFindings(args: RecordFindingsArgs): void {
  if (!args.traceId || !args.executionId || args.issues.length === 0) return;
  try {
    const now = new Date().toISOString();
    const db = getDb();
    const insert = db.prepare(
      `INSERT OR IGNORE INTO fidelity_findings
         (trace_id, execution_id, audit_turn, issue_id, kind, path,
          description, brief_evidence, recommendation, verdict, created_at,
          assumption_class, provenance_origin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const tx = db.transaction(() => {
      for (const issue of args.issues) {
        insert.run(
          args.traceId,
          args.executionId,
          args.auditTurn,
          issue.id,
          issue.kind,
          issue.path,
          issue.description,
          issue.briefEvidence,
          issue.recommendation,
          args.verdict,
          now,
          issue.assumptionClass ?? null,
          issue.provenanceOrigin ?? null
        );
      }
    });
    tx();
  } catch {
    // Best-effort telemetry.
  }
}

export interface RecordRepairApplicationArgs {
  traceId: string | null;
  auditExecutionId: string | null;
  repairExecutionId: string | null;
  repairTurn: number;
  findingIds: string[];
  beforeSha256: string;
  afterSha256: string;
  diff: unknown;
  authStatus: RepairAuthStatus;
  authDetails: unknown;
}

/** Persist one repair turn's before/after hashes, structural diff, and auth result. */
export function recordRepairApplication(args: RecordRepairApplicationArgs): void {
  if (!args.traceId) return;
  try {
    getDb()
      .prepare(
        `INSERT INTO repair_applications
           (trace_id, audit_execution_id, repair_execution_id, repair_turn,
            finding_ids_json, before_sha256, after_sha256, diff_json,
            auth_status, auth_details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        args.traceId,
        args.auditExecutionId,
        args.repairExecutionId,
        args.repairTurn,
        JSON.stringify(args.findingIds),
        args.beforeSha256,
        args.afterSha256,
        JSON.stringify(args.diff ?? {}),
        args.authStatus,
        JSON.stringify(args.authDetails ?? {}),
        new Date().toISOString()
      );
  } catch {
    // Best-effort telemetry.
  }
}
