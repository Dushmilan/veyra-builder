import { createHash, randomUUID } from "node:crypto";
import { getDb, runMigrations } from "./db";
import {
  BASELINE_REFERENCE_POLICY_VERSION,
  approvalCoversDecision,
  classifyArchitectureDecision,
  isProtectedInvariantId,
  stableArchitectureJson,
  validateArchitectureDecisions,
  type ArchitectureDecision,
  type ArchitectureDecisions,
  type ProtectedInvariantId,
  type TransformationTreatment,
} from "./architecture-policy";

/**
 * Durable store for baseline architecture records, transformation decisions,
 * protected-invariant approvals and baseline lineage. Records/approvals are
 * append-only (SQLite triggers reject updates/deletes).
 */

export interface ArchitectureDecisionRecord {
  id: string;
  organization_id: number | null;
  slug: string | null;
  iteration_id: number | null;
  version_id: number | null;
  scope: string;
  schema_version: string;
  policy_version: string;
  baseline_ref: string;
  artifact_sha256: string;
  artifact_json: string;
  created_at: string;
}

export interface ArchitectureDecisionItem {
  id: string;
  record_id: string;
  decision_key: string;
  component: string;
  treatment: TransformationTreatment;
  requirement_refs_json: string;
  justification: string;
  consequences: string;
  paths_json: string;
  protected_invariants_json: string;
  approval_required: number;
  approval_status: string;
  created_at: string;
  /** Effective approval derived from protected_change_approvals. */
  approved?: boolean;
}

export interface ProtectedChangeApproval {
  id: string;
  organization_slug: string;
  decision_key: string;
  invariants_json: string;
  approver: string;
  approver_role: string;
  rationale: string;
  approved_at: string;
}

export interface BaselineLineage {
  id: string;
  organization_id: number | null;
  slug: string;
  baseline_ref: string | null;
  baseline_commit: string | null;
  policy_version: string;
  parent_baseline_commit: string | null;
  source: string;
  note: string | null;
  recorded_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseProtectedInvariantList(raw: string): ProtectedInvariantId[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ProtectedInvariantId =>
        typeof item === "string" && isProtectedInvariantId(item)
    );
  } catch {
    return [];
  }
}

export function architectureArtifactSha256(artifact: ArchitectureDecisions): string {
  return sha256Hex(stableArchitectureJson(artifact));
}

export interface RecordArchitectureDecisionsInput {
  slug: string;
  artifact: ArchitectureDecisions;
  organizationId?: number | null;
  iterationId?: number | null;
  versionId?: number | null;
  scope?: string;
}

export function recordArchitectureDecisions(
  input: RecordArchitectureDecisionsInput
): ArchitectureDecisionRecord {
  runMigrations();
  const slug = input.slug.trim();
  if (!slug) throw new Error("recordArchitectureDecisions: slug is required");
  const inspection = validateArchitectureDecisions(input.artifact);
  if (!inspection.ok || !inspection.artifact) {
    throw new Error(
      `recordArchitectureDecisions: invalid artifact: ${inspection.issues
        .map((issue) => issue.message)
        .join("; ")}`
    );
  }
  const artifact = inspection.artifact;
  const db = getDb();
  const id = `arch_${randomUUID().replace(/-/g, "")}`;
  const createdAt = nowIso();
  const artifactJson = JSON.stringify(artifact, null, 2);
  const artifactSha = architectureArtifactSha256(artifact);
  const approvedInvariants = approvedArchitectureInvariantMap(slug);

  const insert = db.transaction(() => {
    db.prepare(
      `INSERT INTO architecture_decision_records
        (id, organization_id, slug, iteration_id, version_id, scope, schema_version,
         policy_version, baseline_ref, artifact_sha256, artifact_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.organizationId ?? null,
      slug,
      input.iterationId ?? null,
      input.versionId ?? null,
      input.scope ?? "plan",
      artifact.schema,
      artifact.policyVersion,
      artifact.baselineRef,
      artifactSha,
      artifactJson,
      createdAt
    );
    const stmt = db.prepare(
      `INSERT INTO architecture_transformation_decisions
        (id, record_id, decision_key, component, treatment, requirement_refs_json,
         justification, consequences, paths_json, protected_invariants_json,
         approval_required, approval_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const decision of artifact.decisions) {
      const classification = classifyArchitectureDecision(decision);
      const approvalStatus = classification.requiresApproval
        ? approvalCoversDecision(approvedInvariants.get(decision.id), classification)
          ? "approved"
          : "pending"
        : "not_required";
      stmt.run(
        `atd_${randomUUID().replace(/-/g, "")}`,
        id,
        decision.id,
        decision.component,
        decision.treatment,
        JSON.stringify(decision.requirementRefs),
        decision.justification,
        decision.consequences,
        JSON.stringify(decision.paths),
        JSON.stringify(classification.protectedInvariants),
        classification.requiresApproval ? 1 : 0,
        approvalStatus,
        createdAt
      );
    }
  });
  insert();
  return getArchitectureDecisionRecord(id)!;
}

export function getArchitectureDecisionRecord(id: string): ArchitectureDecisionRecord | null {
  runMigrations();
  const row = getDb()
    .prepare("SELECT * FROM architecture_decision_records WHERE id = ?")
    .get(id) as ArchitectureDecisionRecord | undefined;
  return row ?? null;
}

export function listArchitectureDecisionRecords(query: {
  slug?: string;
  limit?: number;
} = {}): ArchitectureDecisionRecord[] {
  runMigrations();
  const limit = Math.max(1, Math.min(query.limit ?? 50, 200));
  const rows = query.slug
    ? getDb()
        .prepare(
          "SELECT * FROM architecture_decision_records WHERE slug = ? ORDER BY created_at DESC, id DESC LIMIT ?"
        )
        .all(query.slug, limit)
    : getDb()
        .prepare("SELECT * FROM architecture_decision_records ORDER BY created_at DESC, id DESC LIMIT ?")
        .all(limit);
  return rows as ArchitectureDecisionRecord[];
}

export function architectureDecisionsForRecord(recordId: string): ArchitectureDecisionItem[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      "SELECT * FROM architecture_transformation_decisions WHERE record_id = ? ORDER BY decision_key ASC"
    )
    .all(recordId) as ArchitectureDecisionItem[];
  const record = getArchitectureDecisionRecord(recordId);
  if (!record) return rows;
  const approved = approvedArchitectureInvariantMap(record.slug ?? "");
  return rows.map((row) => ({
    ...row,
    approved: approvalCoversDecision(approved.get(row.decision_key), {
      requiresApproval: Boolean(row.approval_required),
      protectedInvariants: parseProtectedInvariantList(row.protected_invariants_json),
    }),
  }));
}

export function listApprovedArchitectureDecisionKeys(organizationSlug: string): string[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      "SELECT decision_key FROM protected_change_approvals WHERE organization_slug = ? ORDER BY approved_at ASC"
    )
    .all(organizationSlug) as { decision_key: string }[];
  return rows.map((row) => row.decision_key);
}

/**
 * Effective approvals for one organization keyed by decision key, with the
 * protected invariants each approval covers. Decision evaluation requires the
 * recorded invariants to cover the decision's classified invariants.
 */
export function approvedArchitectureInvariantMap(
  organizationSlug: string
): Map<string, Set<ProtectedInvariantId>> {
  const out = new Map<string, Set<ProtectedInvariantId>>();
  try {
    for (const approval of listProtectedChangeApprovals(organizationSlug)) {
      const invariants = parseProtectedInvariantList(approval.invariants_json);
      if (invariants.length === 0) continue;
      let set = out.get(approval.decision_key);
      if (!set) {
        set = new Set<ProtectedInvariantId>();
        out.set(approval.decision_key, set);
      }
      for (const invariant of invariants) set.add(invariant);
    }
  } catch {
    // Approval lookup is best-effort; callers fail closed without approvals.
  }
  return out;
}

export interface ApproveProtectedChangeInput {
  organizationSlug: string;
  decisionKey: string;
  invariants: ProtectedInvariantId[];
  approver: string;
  approverRole: string;
  rationale: string;
}

export function approveProtectedChange(input: ApproveProtectedChangeInput): ProtectedChangeApproval {
  runMigrations();
  const slug = input.organizationSlug.trim();
  const decisionKey = input.decisionKey.trim();
  const approver = input.approver.trim();
  const approverRole = input.approverRole.trim();
  const rationale = input.rationale.trim();
  if (!slug) throw new Error("approveProtectedChange: organizationSlug is required");
  if (!decisionKey) throw new Error("approveProtectedChange: decisionKey is required");
  if (!approver) throw new Error("approveProtectedChange: approver is required");
  if (!approverRole) throw new Error("approveProtectedChange: approverRole is required");
  if (!rationale) throw new Error("approveProtectedChange: rationale is required");
  if (!Array.isArray(input.invariants) || input.invariants.length === 0) {
    throw new Error("approveProtectedChange: at least one protected invariant is required");
  }
  const invariants: ProtectedInvariantId[] = [];
  for (const invariant of input.invariants) {
    if (!isProtectedInvariantId(invariant)) {
      throw new Error(`approveProtectedChange: unknown protected invariant ${JSON.stringify(invariant)}`);
    }
    if (!invariants.includes(invariant)) invariants.push(invariant);
  }
  const id = `pca_${randomUUID().replace(/-/g, "")}`;
  const approvedAt = nowIso();
  try {
    getDb()
      .prepare(
        `INSERT INTO protected_change_approvals
          (id, organization_slug, decision_key, invariants_json, approver, approver_role, rationale, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        slug,
        decisionKey,
        JSON.stringify(invariants),
        approver,
        approverRole,
        rationale,
        approvedAt
      );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE/i.test(message)) {
      throw new Error(
        `approveProtectedChange: approval already exists for ${slug}/${decisionKey}; approvals are immutable`
      );
    }
    throw err;
  }
  return getProtectedChangeApproval(id)!;
}

export function getProtectedChangeApproval(id: string): ProtectedChangeApproval | null {
  const row = getDb()
    .prepare("SELECT * FROM protected_change_approvals WHERE id = ?")
    .get(id) as ProtectedChangeApproval | undefined;
  return row ?? null;
}

export function listProtectedChangeApprovals(organizationSlug: string): ProtectedChangeApproval[] {
  runMigrations();
  return getDb()
    .prepare(
      "SELECT * FROM protected_change_approvals WHERE organization_slug = ? ORDER BY approved_at ASC, id ASC"
    )
    .all(organizationSlug) as ProtectedChangeApproval[];
}

export interface RecordBaselineLineageInput {
  slug: string;
  organizationId?: number | null;
  baselineRef?: string | null;
  baselineCommit?: string | null;
  policyVersion?: string;
  parentBaselineCommit?: string | null;
  source: "provision" | "upgrade" | "manual";
  note?: string | null;
}

export function recordBaselineLineage(input: RecordBaselineLineageInput): BaselineLineage {
  runMigrations();
  const slug = input.slug.trim();
  if (!slug) throw new Error("recordBaselineLineage: slug is required");
  const baselineCommit = input.baselineCommit?.trim() || null;
  if (baselineCommit && !/^[0-9a-f]{40}$/i.test(baselineCommit) && !/^[0-9a-f]{64}$/i.test(baselineCommit)) {
    throw new Error("recordBaselineLineage: baselineCommit must be a full commit SHA");
  }
  const id = `bsl_${randomUUID().replace(/-/g, "")}`;
  const recordedAt = nowIso();
  getDb()
    .prepare(
      `INSERT INTO baseline_lineages
        (id, organization_id, slug, baseline_ref, baseline_commit, policy_version,
         parent_baseline_commit, source, note, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.organizationId ?? null,
      slug,
      input.baselineRef?.trim() || null,
      baselineCommit,
      input.policyVersion?.trim() || BASELINE_REFERENCE_POLICY_VERSION,
      input.parentBaselineCommit?.trim() || null,
      input.source,
      input.note?.trim() || null,
      recordedAt
    );
  return getBaselineLineage(id)!;
}

export function getBaselineLineage(id: string): BaselineLineage | null {
  const row = getDb().prepare("SELECT * FROM baseline_lineages WHERE id = ?").get(id) as
    | BaselineLineage
    | undefined;
  return row ?? null;
}

export function listBaselineLineages(slug: string, limit = 50): BaselineLineage[] {
  runMigrations();
  const bounded = Math.max(1, Math.min(limit, 200));
  return getDb()
    .prepare("SELECT * FROM baseline_lineages WHERE slug = ? ORDER BY recorded_at DESC, id DESC LIMIT ?")
    .all(slug, bounded) as BaselineLineage[];
}

export function latestBaselineLineage(slug: string): BaselineLineage | null {
  return listBaselineLineages(slug, 1)[0] ?? null;
}

/** Parse the stored artifact JSON back to a validated decision artifact. */
export function architectureArtifactForRecord(recordId: string): ArchitectureDecisions | null {
  const record = getArchitectureDecisionRecord(recordId);
  if (!record) return null;
  try {
    const parsed = JSON.parse(record.artifact_json) as unknown;
    const inspection = validateArchitectureDecisions(parsed);
    return inspection.ok ? inspection.artifact : null;
  } catch {
    return null;
  }
}

export type { ArchitectureDecision };
