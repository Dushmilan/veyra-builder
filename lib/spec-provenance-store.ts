import Database from "better-sqlite3";
import { getDb, runMigrations } from "./db";
import {
  AppSpecContractError,
  blockingDecisions,
  normalizeProvenance,
  originIsBlocking,
  resolveProvenanceDecision,
  type ProvenanceOrigin,
  type SpecDecision,
  type SpecProvenance,
} from "./app-spec-contract";
import type { AppBlueprint } from "./customization-brief";

/**
 * Durable storage for App Spec provenance decisions. Kept separate from
 * lib/customization-brief.ts so the brief module stays independent of the
 * contract compiler (and avoids a runtime import cycle).
 */

interface SpecDecisionRow {
  revision_id: number;
  organization_id: number;
  path: string;
  origin: string;
  assumption_class: string;
  evidence: string | null;
  question: string | null;
  blocking: number;
  decision_id: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
}

function rowToDecision(row: SpecDecisionRow): SpecDecision {
  const decision: SpecDecision = {
    path: row.path,
    origin: row.origin as ProvenanceOrigin,
    blocking: Boolean(row.blocking),
    assumptionClass: row.assumption_class as SpecDecision["assumptionClass"],
  };
  if (row.evidence) decision.evidence = row.evidence;
  if (row.question) decision.question = row.question;
  if (row.decision_id) decision.decisionId = row.decision_id;
  if (row.resolved_by) decision.resolvedBy = row.resolved_by;
  if (row.resolved_at) decision.resolvedAt = row.resolved_at;
  return decision;
}

/**
 * Persist the contract version, provenance snapshot and normalized decision
 * rows for a brief revision. Idempotent: replaces existing rows for the same
 * revision. Returns the stored provenance.
 */
export function saveSpecProvenance(
  revisionId: number,
  organizationId: number,
  provenance: SpecProvenance
): SpecProvenance {
  runMigrations();
  const db = getDb();
  const decisions = [...provenance.decisions]
    .map((d) => ({
      ...d,
      blocking: d.blocking || originIsBlocking(d.origin),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const write = db.transaction(() => {
    db.prepare("DELETE FROM spec_decisions WHERE revision_id = ?").run(revisionId);
    const insert = db.prepare(
      `INSERT INTO spec_decisions
         (revision_id, organization_id, path, origin, assumption_class, evidence,
          question, blocking, decision_id, resolved_by, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const d of decisions) {
      insert.run(
        revisionId,
        organizationId,
        d.path,
        d.origin,
        d.assumptionClass,
        d.evidence ?? null,
        d.question ?? null,
        d.blocking ? 1 : 0,
        d.decisionId ?? null,
        d.resolvedBy ?? null,
        d.resolvedAt ?? null
      );
    }
    db.prepare(
      `UPDATE customization_brief_revisions
          SET provenance_json = ?, contract_version = 2
        WHERE id = ?`
    ).run(JSON.stringify({ version: 1, decisions }), revisionId);
  });
  write();
  return { version: 1, decisions };
}

export function getSpecProvenance(revisionId: number): SpecProvenance | null {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT revision_id, organization_id, path, origin, assumption_class,
              evidence, question, blocking, decision_id, resolved_by, resolved_at
         FROM spec_decisions WHERE revision_id = ? ORDER BY path`
    )
    .all(revisionId) as SpecDecisionRow[];
  if (rows.length === 0) return null;
  return { version: 1, decisions: rows.map(rowToDecision) };
}

/** Blocking (unresolved / inferred) decisions for one brief revision. */
export function getBlockingSpecDecisions(revisionId: number): SpecDecision[] {
  const provenance = getSpecProvenance(revisionId);
  return blockingDecisions(provenance);
}

/** Blocking decisions on the latest brief revision for an organization. */
export function getBlockingSpecDecisionsForOrg(
  organizationId: number
): { revisionId: number | null; decisions: SpecDecision[] } {
  runMigrations();
  const row = getDb()
    .prepare(
      "SELECT id FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision DESC LIMIT 1"
    )
    .get(organizationId) as { id: number } | undefined;
  if (!row) return { revisionId: null, decisions: [] };
  return { revisionId: row.id, decisions: getBlockingSpecDecisions(row.id) };
}

export interface ResolveSpecDecisionInput {
  origin?: ProvenanceOrigin;
  evidence?: string;
  resolvedBy: string;
  resolvedAt?: string;
}

/**
 * Record an operator resolution for one blocking decision on a revision.
 * Updates the decision row and the revision's provenance_json snapshot.
 * Returns the full updated provenance.
 */
export function resolveSpecDecision(
  revisionId: number,
  path: string,
  input: ResolveSpecDecisionInput
): SpecProvenance {
  runMigrations();
  const db = getDb();
  const row = db
    .prepare("SELECT id, organization_id FROM customization_brief_revisions WHERE id = ?")
    .get(revisionId) as { id: number; organization_id: number } | undefined;
  if (!row) throw new Error(`unknown brief revision ${revisionId}`);
  const current = getSpecProvenance(revisionId);
  if (!current) {
    throw new AppSpecContractError("spec revision has no provenance decisions", [
      { code: "NO_PROVENANCE", path, message: "revision has no spec provenance ledger" },
    ]);
  }
  const next = resolveProvenanceDecision(current, path, input);
  const resolved = next.decisions.find((d) => d.path === path)!;
  const write = db.transaction(() => {
    db.prepare(
      `UPDATE spec_decisions
          SET origin = ?, blocking = 0, evidence = ?, resolved_by = ?, resolved_at = ?
        WHERE revision_id = ? AND path = ?`
    ).run(
      resolved.origin,
      resolved.evidence ?? null,
      resolved.resolvedBy ?? null,
      resolved.resolvedAt ?? null,
      revisionId,
      path
    );
    db.prepare(
      "UPDATE customization_brief_revisions SET provenance_json = ? WHERE id = ?"
    ).run(JSON.stringify(next), revisionId);
  });
  write();
  return next;
}

/**
 * Attach/record provenance on a revision and encode a stable selection for
 * tests and callers. Also useful for legacy revisions: returns [] when none.
 */
export function listSpecDecisions(revisionId: number): SpecDecision[] {
  return getSpecProvenance(revisionId)?.decisions ?? [];
}

export function provenanceForBlueprint(
  blueprint: AppBlueprint,
  raw: unknown
): SpecProvenance {
  return normalizeProvenance(blueprint, raw);
}

/** True when the latest brief revision for the org still has blocking decisions. */
export function briefHasBlockingDecisions(organizationId: number): boolean {
  return getBlockingSpecDecisionsForOrg(organizationId).decisions.length > 0;
}

/** Transaction helper for callers that need to seed provenance + rows. */
export function withDbTransaction<T>(fn: (db: Database.Database) => T): T {
  return getDb().transaction(() => fn(getDb()))();
}
