import { getDb, runMigrations } from "./db";
import { getFeedback, transitionFeedback } from "./feedback";
import { getOrganization } from "./orgs";
import {
  answerRequirementClarification,
  openBlockingClarifications,
  parseStructuredRequirement,
  type RequirementClarification,
  type StructuredRequirement,
} from "./requirements";
import { getSpec, readSpecPayload } from "./specs";

/**
 * Workstream B, phase 4: persistence for structured requirements.
 *
 * `requirement_enrichments` holds the analyzed requirement for one subject —
 * a change spec or a feedback item — as produced by the enrichment stage
 * (phase 3) or edited by a customer clarification answer. A spec's
 * payload_json keeps the customer's original input; when no enrichment row
 * exists yet, that payload's structured requirement is the effective one.
 * Clarification answers always land in this table, so open blocking
 * questions are visible to every surface that reads the requirement.
 */

export type RequirementSubjectKind = "spec" | "feedback";
export type RequirementEnrichmentMode = "llm" | "fallback";

export interface RequirementEnrichment {
  id: number;
  organizationId: number;
  subjectKind: RequirementSubjectKind;
  subjectId: number;
  mode: RequirementEnrichmentMode;
  contextHash: string;
  requirement: StructuredRequirement;
  createdAt: string;
  updatedAt: string;
}

export interface SaveRequirementEnrichmentInput {
  slug: string;
  subjectKind: RequirementSubjectKind;
  subjectId: number;
  mode: RequirementEnrichmentMode;
  contextHash: string;
  requirement: StructuredRequirement;
}

export interface AnswerClarificationInput {
  subjectKind: RequirementSubjectKind;
  subjectId: number;
  clarificationId: string;
  answer: string;
  /** ISO timestamp override (tests); defaults to now. */
  answeredAt?: string;
}

/** context_hash marker for requirements derived from a spec payload (no LLM run). */
export const SPEC_PAYLOAD_CONTEXT_HASH = "spec-payload";

interface EnrichmentDbRow {
  id: number;
  organization_id: number;
  subject_kind: RequirementSubjectKind;
  subject_id: number;
  mode: RequirementEnrichmentMode;
  context_hash: string;
  requirement_json: string;
  created_at: string;
  updated_at: string;
}

function assertSubjectKind(kind: unknown): asserts kind is RequirementSubjectKind {
  if (kind !== "spec" && kind !== "feedback") {
    throw new Error(`unknown requirement subject kind ${JSON.stringify(kind)}`);
  }
}

function isMode(value: unknown): value is RequirementEnrichmentMode {
  return value === "llm" || value === "fallback";
}

function subjectOrgId(kind: RequirementSubjectKind, subjectId: number): number | null {
  if (!Number.isInteger(subjectId) || subjectId < 1) return null;
  if (kind === "spec") return getSpec(subjectId)?.organization_id ?? null;
  return getFeedback(subjectId)?.organization_id ?? null;
}

/**
 * Parse one stored row into the domain shape. A row whose JSON no longer
 * satisfies the requirement schema is ignored (null) rather than crashing
 * every caller — same tolerance as readSpecPayload.
 */
function toEnrichment(row: EnrichmentDbRow): RequirementEnrichment | null {
  let requirement: StructuredRequirement;
  try {
    requirement = parseStructuredRequirement(JSON.parse(row.requirement_json));
  } catch {
    return null;
  }
  return {
    id: row.id,
    organizationId: row.organization_id,
    subjectKind: row.subject_kind,
    subjectId: row.subject_id,
    mode: row.mode,
    contextHash: row.context_hash,
    requirement,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function upsertEnrichmentRow(
  organizationId: number,
  kind: RequirementSubjectKind,
  subjectId: number,
  mode: RequirementEnrichmentMode,
  contextHash: string,
  requirement: StructuredRequirement
): void {
  getDb()
    .prepare(
      `INSERT INTO requirement_enrichments
         (organization_id, subject_kind, subject_id, mode, context_hash, requirement_json)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(subject_kind, subject_id) DO UPDATE SET
         organization_id = excluded.organization_id,
         mode = excluded.mode,
         context_hash = excluded.context_hash,
         requirement_json = excluded.requirement_json,
         updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`
    )
    .run(organizationId, kind, subjectId, mode, contextHash, JSON.stringify(requirement));
}

/**
 * Upsert the enrichment result for one subject. Scoped by slug: the subject
 * must belong to that organization or the call throws (fail closed).
 */
export function saveRequirementEnrichment(
  input: SaveRequirementEnrichmentInput
): RequirementEnrichment {
  runMigrations();
  assertSubjectKind(input.subjectKind);
  if (!isMode(input.mode)) {
    throw new Error(`unknown enrichment mode ${JSON.stringify(input.mode)}`);
  }
  if (typeof input.contextHash !== "string" || input.contextHash.trim().length === 0) {
    throw new Error("enrichment contextHash must not be empty");
  }
  const requirement = parseStructuredRequirement(input.requirement);
  const org = getOrganization(input.slug);
  if (!org) throw new Error(`unknown organization ${JSON.stringify(input.slug)}`);
  const ownerOrgId = subjectOrgId(input.subjectKind, input.subjectId);
  if (ownerOrgId !== org.id) {
    throw new Error(
      `unknown ${input.subjectKind} ${input.subjectId} for organization ${JSON.stringify(input.slug)}`
    );
  }
  upsertEnrichmentRow(
    org.id,
    input.subjectKind,
    input.subjectId,
    input.mode,
    input.contextHash.trim(),
    requirement
  );
  const saved = getRequirementEnrichment(input.subjectKind, input.subjectId);
  if (!saved) throw new Error("failed to persist requirement enrichment");
  return saved;
}

/** Fetch the stored enrichment for one subject (null when never enriched). */
export function getRequirementEnrichment(
  kind: RequirementSubjectKind,
  subjectId: number
): RequirementEnrichment | null {
  runMigrations();
  const row = getDb()
    .prepare("SELECT * FROM requirement_enrichments WHERE subject_kind = ? AND subject_id = ?")
    .get(kind, subjectId) as EnrichmentDbRow | undefined;
  return row ? toEnrichment(row) : null;
}

/**
 * The requirement every surface should read for a subject:
 * - stored enrichment row when present (answers and enrichment land there);
 * - otherwise, for a spec, its original structured payload requirement;
 * - null when the subject has neither.
 */
export function getEffectiveRequirement(
  kind: RequirementSubjectKind,
  subjectId: number
): StructuredRequirement | null {
  const stored = getRequirementEnrichment(kind, subjectId);
  if (stored) return stored.requirement;
  if (kind === "spec") {
    const spec = getSpec(subjectId);
    if (!spec) return null;
    return readSpecPayload(spec)?.requirement ?? null;
  }
  return null;
}

/**
 * Record a customer's answer to one clarification on a subject's effective
 * requirement and persist the updated requirement. Throws when the subject
 * has no requirement, the clarification is unknown, already answered, or the
 * answer is empty/oversized.
 */
export function recordClarificationAnswer(input: AnswerClarificationInput): StructuredRequirement {
  runMigrations();
  assertSubjectKind(input.subjectKind);
  const organizationId = subjectOrgId(input.subjectKind, input.subjectId);
  if (organizationId === null) {
    throw new Error(`unknown ${input.subjectKind} ${input.subjectId}`);
  }
  const current = getEffectiveRequirement(input.subjectKind, input.subjectId);
  if (!current) {
    throw new Error(`no structured requirement for ${input.subjectKind} ${input.subjectId}`);
  }
  const existing = getRequirementEnrichment(input.subjectKind, input.subjectId);
  const answeredAt = input.answeredAt ?? new Date().toISOString();
  const clearedBlocking = openBlockingClarifications(current).some(
    (c) => c.id === input.clarificationId
  );
  const next = answerRequirementClarification(
    current,
    input.clarificationId,
    input.answer,
    answeredAt
  );
  upsertEnrichmentRow(
    organizationId,
    input.subjectKind,
    input.subjectId,
    existing?.mode ?? "fallback",
    existing?.contextHash ?? SPEC_PAYLOAD_CONTEXT_HASH,
    next
  );
  // A feedback item parked in `needs-clarification` for its blocking
  // questions returns to `pending` once the last one is answered, so the next
  // iteration start picks it up without a manual operator step. Only the
  // blocking-question stop requeues; unrelated needs-clarification parks
  // (validation failures, cancellations) are left for the operator.
  if (
    input.subjectKind === "feedback" &&
    clearedBlocking &&
    !hasOpenBlockingQuestions("feedback", input.subjectId)
  ) {
    const feedback = getFeedback(input.subjectId);
    if (feedback?.status === "needs-clarification") {
      transitionFeedback(input.subjectId, "pending");
    }
  }
  return next;
}

/** Open blocking clarifications for one subject (empty when none / no requirement). */
export function openBlockingClarificationsFor(
  kind: RequirementSubjectKind,
  subjectId: number
): RequirementClarification[] {
  const requirement = getEffectiveRequirement(kind, subjectId);
  return requirement ? openBlockingClarifications(requirement) : [];
}

/** True when a subject still has unanswered blocking questions. */
export function hasOpenBlockingQuestions(kind: RequirementSubjectKind, subjectId: number): boolean {
  return openBlockingClarificationsFor(kind, subjectId).length > 0;
}
