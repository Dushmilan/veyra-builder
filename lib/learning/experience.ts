import { randomUUID } from "node:crypto";
import { getDb, runMigrations } from "../db";
import { canonicalJson, sha256Hex } from "./util";
import { putArtifact, readArtifact, verifyArtifact } from "./artifacts";
import { redactValue } from "./redact";
import { classifyFailure } from "./classify";

/**
 * Durable, append-only experience store.
 *
 * Capture is best-effort: callers wrap these functions so a storage failure
 * can never alter an agent turn or pipeline outcome. Raw prompts/responses
 * are content-addressed under data/learning/artifacts; experience_runs holds
 * normalized metadata and links to existing agent_runs/iteration tables.
 */

export const EXPERIENCE_STATUSES = ["running", "success", "failed", "timeout", "stagnation", "cancelled"] as const;
export type ExperienceStatus = (typeof EXPERIENCE_STATUSES)[number];

export interface ExperienceRunInput {
  slug?: string | null;
  organizationId?: number | null;
  iterationId?: number | null;
  stage: string;
  role: string;
  agent: string;
  taskType?: string | null;
  strategyVersion?: string | null;
  model?: string | null;
  provider?: string | null;
  objective?: string | null;
  inputRefs?: unknown[];
  knowledgeRefs?: unknown[];
  metadata?: Record<string, unknown>;
}

export interface ExperienceRun {
  id: string;
  organization_id: number | null;
  slug: string | null;
  iteration_id: number | null;
  stage: string;
  role: string;
  agent: string;
  task_type: string | null;
  strategy_version: string | null;
  model: string | null;
  provider: string | null;
  objective: string | null;
  input_refs_json: string;
  knowledge_refs_json: string;
  agent_run_id: number | null;
  status: ExperienceStatus;
  outcome: string | null;
  failure_class: string | null;
  failure_code: string | null;
  error_message: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  tool_calls: number | null;
  edit_calls: number | null;
  mutation_events: number | null;
  first_edit_ms: number | null;
  first_mutation_ms: number | null;
  metadata_json: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
}

export interface ExperienceFinishPatch {
  status: Exclude<ExperienceStatus, "running">;
  outcome?: string | null;
  failureClass?: string | null;
  failureCode?: string | null;
  errorMessage?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  toolCalls?: number | null;
  editCalls?: number | null;
  mutationEvents?: number | null;
  firstEditMs?: number | null;
  firstMutationMs?: number | null;
  agentRunId?: number | null;
  strategyVersion?: string | null;
  durationMs?: number | null;
  error?: unknown;
  metadata?: Record<string, unknown>;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function isLearningEnabled(env: Partial<NodeJS.ProcessEnv> = process.env): boolean {
  const raw = String(env.BUILDER_LEARNING ?? "").trim().toLowerCase();
  return !(raw === "0" || raw === "off" || raw === "false" || raw === "disabled");
}

export function isCaptureEnabled(env: Partial<NodeJS.ProcessEnv> = process.env): boolean {
  if (!isLearningEnabled(env)) return false;
  const raw = String(env.BUILDER_LEARNING_CAPTURE ?? "").trim().toLowerCase();
  return !(raw === "0" || raw === "off" || raw === "false" || raw === "disabled");
}

function orgIdForSlug(slug: string | null | undefined): number | null {
  if (!slug) return null;
  try {
    const row = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as { id: number } | undefined;
    return row?.id ?? null;
  } catch {
    return null;
  }
}

export function newExperienceId(): string {
  return `exp_${randomUUID().replace(/-/g, "")}`;
}

export function startExperience(input: ExperienceRunInput): string | null {
  try {
    runMigrations();
    const id = newExperienceId();
    const orgId = input.organizationId ?? orgIdForSlug(input.slug);
    const provider = input.provider ?? (input.model && input.model.includes("/") ? input.model.split("/")[0]! : null);
    const metadata = input.metadata ? (redactValue(input.metadata) as Record<string, unknown>) : {};
    getDb()
      .prepare(
        `INSERT INTO experience_runs
          (id, organization_id, slug, iteration_id, stage, role, agent, task_type,
           strategy_version, model, provider, objective, input_refs_json,
           knowledge_refs_json, metadata_json, started_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`
      )
      .run(
        id,
        orgId,
        input.slug ?? null,
        input.iterationId ?? null,
        input.stage,
        input.role,
        input.agent,
        input.taskType ?? null,
        input.strategyVersion ?? null,
        input.model ?? null,
        provider,
        input.objective ?? null,
        canonicalJson(input.inputRefs ?? []),
        canonicalJson(input.knowledgeRefs ?? []),
        canonicalJson(metadata),
        nowIso()
      );
    return id;
  } catch {
    return null;
  }
}

export function finishExperience(id: string | null, patch: ExperienceFinishPatch): void {
  if (!id) return;
  try {
    runMigrations();
    const existing = getDb().prepare("SELECT started_at, finished_at, metadata_json FROM experience_runs WHERE id = ?").get(id) as
      | { started_at: string; finished_at: string | null; metadata_json: string }
      | undefined;
    if (!existing || existing.finished_at) return;
    const classified = patch.error !== undefined && patch.error !== null ? classifyFailure(patch.error) : null;
    const errorMessage =
      patch.errorMessage ??
      (patch.error !== undefined && patch.error !== null
        ? patch.error instanceof Error
          ? patch.error.message
          : String(patch.error)
        : null);
    const durationMs =
      patch.durationMs ?? Math.max(0, Date.parse(nowIso()) - Date.parse(existing.started_at));
    let metadata = existing.metadata_json;
    if (patch.metadata) {
      let base: Record<string, unknown> = {};
      try {
        base = JSON.parse(existing.metadata_json) as Record<string, unknown>;
      } catch {
        base = {};
      }
      metadata = canonicalJson({ ...base, ...(redactValue(patch.metadata) as Record<string, unknown>) });
    }
    getDb()
      .prepare(
        `UPDATE experience_runs SET
           status = ?, outcome = ?, failure_class = ?, failure_code = ?, error_message = ?,
           input_tokens = ?, output_tokens = ?, total_tokens = ?,
           tool_calls = ?, edit_calls = ?, mutation_events = ?,
           first_edit_ms = ?, first_mutation_ms = ?,
           agent_run_id = COALESCE(?, agent_run_id),
           strategy_version = COALESCE(?, strategy_version),
           duration_ms = ?, metadata_json = ?, finished_at = ?
         WHERE id = ? AND finished_at IS NULL`
      )
      .run(
        patch.status,
        patch.outcome ?? patch.status,
        patch.failureClass ?? classified?.domain ?? null,
        patch.failureCode ?? classified?.code ?? null,
        errorMessage ?? null,
        patch.inputTokens ?? null,
        patch.outputTokens ?? null,
        patch.totalTokens ?? null,
        patch.toolCalls ?? null,
        patch.editCalls ?? null,
        patch.mutationEvents ?? null,
        patch.firstEditMs ?? null,
        patch.firstMutationMs ?? null,
        patch.agentRunId ?? null,
        patch.strategyVersion ?? null,
        durationMs,
        metadata,
        nowIso(),
        id
      );
  } catch {
    // Best-effort capture.
  }
}

export function attachExperienceAgentRun(id: string | null, agentRunId: number): void {
  if (!id) return;
  try {
    getDb().prepare("UPDATE experience_runs SET agent_run_id = ? WHERE id = ? AND finished_at IS NULL").run(agentRunId, id);
  } catch {
    // Best-effort.
  }
}

export function setExperienceKnowledgeRefs(id: string | null, refs: string[]): void {
  if (!id) return;
  try {
    getDb()
      .prepare("UPDATE experience_runs SET knowledge_refs_json = ? WHERE id = ? AND finished_at IS NULL")
      .run(canonicalJson(refs), id);
  } catch {
    // Best-effort.
  }
}

export function recordExperienceEvent(id: string | null, kind: string, payload: unknown): void {  if (!id) return;
  try {
    runMigrations();
    const row = getDb()
      .prepare("SELECT COALESCE(MAX(sequence), 0) AS seq FROM experience_events WHERE experience_id = ?")
      .get(id) as { seq: number };
    const clean = redactValue(payload ?? {});
    const json = canonicalJson(clean);
    getDb()
      .prepare(
        `INSERT INTO experience_events (experience_id, sequence, kind, payload_json, payload_sha256, observed_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, row.seq + 1, kind, json, sha256Hex(json), nowIso());
  } catch {
    // Best-effort.
  }
}

export interface StoredArtifactInput {
  experienceId?: string | null;
  organizationId?: number | null;
  kind?: string;
  mime?: string;
  content: string | Buffer;
  redact?: boolean;
}

export function storeExperienceArtifact(input: StoredArtifactInput): { sha256: string; bytes: number; path: string; redacted: boolean } | null {
  try {
    runMigrations();
    const stored = putArtifact(input.content, { redact: input.redact !== false, mime: input.mime });
    const kind = input.kind ?? "artifact";
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO experience_artifacts
          (experience_id, organization_id, sha256, bytes, path, mime, kind, redacted, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.experienceId ?? null,
        input.organizationId ?? null,
        stored.sha256,
        stored.bytes,
        stored.path,
        input.mime ?? null,
        kind,
        stored.redacted ? 1 : 0,
        nowIso()
      );
    // If the same bytes were already referenced by another execution, add a
    // link through an event rather than rewiring the original artifact row.
    if (input.experienceId) {
      recordExperienceEvent(input.experienceId, "artifact", {
        kind,
        sha256: stored.sha256,
        bytes: stored.bytes,
        redacted: stored.redacted,
      });
    }
    return stored;
  } catch {
    return null;
  }
}

export interface DeterministicStageExperienceInput {
  slug?: string | null;
  organizationId?: number | null;
  iterationId?: number | null;
  stage: string;
  role: string;
  agent: string;
  taskType?: string | null;
  status: "success" | "failed" | "timeout" | "cancelled";
  outcome?: string;
  error?: unknown;
  metadata?: Record<string, unknown>;
}

/**
 * Capture a deterministic (non-model) stage outcome such as gate validation
 * or contract boundary rejection. This preserves failure telemetry and keeps
 * harness/environment failures separate from agent-turn failures.
 */
export function captureStageOutcome(input: DeterministicStageExperienceInput): string | null {
  if (!isCaptureEnabled()) return null;
  try {
    const id = startExperience({
      slug: input.slug ?? null,
      organizationId: input.organizationId ?? null,
      iterationId: input.iterationId ?? null,
      stage: input.stage,
      role: input.role,
      agent: input.agent,
      taskType: input.taskType ?? input.stage,
      metadata: input.metadata,
    });
    if (!id) return null;
    finishExperience(id, {
      status: input.status,
      outcome: input.outcome ?? input.status,
      ...(input.error !== undefined ? { error: input.error } : {}),
      metadata: input.metadata,
    });
    recordExperienceEvent(id, "deterministic_outcome", {
      status: input.status,
      outcome: input.outcome ?? input.status,
      error: input.error instanceof Error ? input.error.message : input.error !== undefined ? String(input.error) : null,
    });
    return id;
  } catch {
    return null;
  }
}

export function getExperienceRun(id: string): ExperienceRun | null {
  runMigrations();
  const row = getDb().prepare("SELECT * FROM experience_runs WHERE id = ?").get(id) as ExperienceRun | undefined;
  return row ?? null;
}

export interface ExperienceQuery {
  organizationId?: number;
  agent?: string;
  role?: string;
  status?: ExperienceStatus;
  failureClass?: string;
  failureCode?: string;
  taskType?: string;
  iterationId?: number;
  since?: string;
  limit?: number;
}

export function listExperienceRuns(query: ExperienceQuery = {}): ExperienceRun[] {
  runMigrations();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (query.organizationId !== undefined) {
    clauses.push("organization_id = ?");
    params.push(query.organizationId);
  }
  if (query.agent) {
    clauses.push("agent = ?");
    params.push(query.agent);
  }
  if (query.role) {
    clauses.push("role = ?");
    params.push(query.role);
  }
  if (query.status) {
    clauses.push("status = ?");
    params.push(query.status);
  }
  if (query.failureClass) {
    clauses.push("failure_class = ?");
    params.push(query.failureClass);
  }
  if (query.failureCode) {
    clauses.push("failure_code = ?");
    params.push(query.failureCode);
  }
  if (query.taskType) {
    clauses.push("task_type = ?");
    params.push(query.taskType);
  }
  if (query.iterationId !== undefined) {
    clauses.push("iteration_id = ?");
    params.push(query.iterationId);
  }
  if (query.since) {
    clauses.push("started_at >= ?");
    params.push(query.since);
  }
  const limit = Math.max(1, Math.min(query.limit ?? 100, 1000));
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return getDb()
    .prepare(`SELECT * FROM experience_runs ${where} ORDER BY started_at DESC, id DESC LIMIT ?`)
    .all(...params, limit) as ExperienceRun[];
}

export function experienceEvents(experienceId: string): Array<{ sequence: number; kind: string; payload: unknown; payload_sha256: string; observed_at: string }> {
  runMigrations();
  const rows = getDb()
    .prepare("SELECT sequence, kind, payload_json, payload_sha256, observed_at FROM experience_events WHERE experience_id = ? ORDER BY sequence")
    .all(experienceId) as Array<{ sequence: number; kind: string; payload_json: string; payload_sha256: string | null; observed_at: string }>;
  return rows.map((row) => ({
    sequence: row.sequence,
    kind: row.kind,
    payload: JSON.parse(row.payload_json) as unknown,
    payload_sha256: row.payload_sha256 ?? "",
    observed_at: row.observed_at,
  }));
}

export function verifyExperienceArtifacts(organizationId?: number): { verified: number; failed: string[] } {
  runMigrations();
  const rows = organizationId === undefined
    ? (getDb().prepare("SELECT sha256, bytes, path FROM experience_artifacts").all() as Array<{ sha256: string; bytes: number; path: string }>)
    : (getDb().prepare("SELECT sha256, bytes, path FROM experience_artifacts WHERE organization_id = ?").all(organizationId) as Array<{ sha256: string; bytes: number; path: string }>);
  let verified = 0;
  const failed: string[] = [];
  for (const row of rows) {
    if (verifyArtifact(row.path, row.sha256, row.bytes)) verified += 1;
    else failed.push(`${row.path} (${row.sha256})`);
  }
  return { verified, failed };
}

export function readExperienceArtifact(sha256: string, kind = "artifact"): Buffer {
  runMigrations();
  const row = getDb()
    .prepare("SELECT path FROM experience_artifacts WHERE sha256 = ? AND kind = ?")
    .get(sha256, kind) as { path: string } | undefined;
  if (!row) throw new Error(`unknown experience artifact ${sha256}`);
  return readArtifact(row.path, sha256);
}
