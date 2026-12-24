import { getDb, runMigrations } from "./db";
import { classifyRevisionDecisionState } from "./decision-remediation";
import type { R005ReasonClass } from "./decision-state-model";

/**
 * R-006 M6 PD-06 shadow diagnostics. Evaluates real stored decision state and
 * records verdict/reason-class telemetry only. Never writes verified state,
 * never mutates decisions/authorizations/checkpoints, and never starts
 * generation; the diagnostic table is append-only.
 */

export interface ShadowDiagnosticInput {
  organizationId: number;
  revisionId?: number | null;
  entryPoint?: string | null;
  now?: Date;
}

export interface ShadowDiagnosticRecord {
  id: number;
  organizationId: number;
  revisionId: number | null;
  ledgerId: number | null;
  entryPoint: string | null;
  verdict: "admit" | "refuse";
  admissionWouldSucceed: boolean;
  primaryReason: R005ReasonClass | null;
  reasonClasses: R005ReasonClass[];
  affectedPaths: string[];
  diagnostic: Record<string, unknown>;
  occurredAt: string;
}

export interface ShadowDiagnosticResult {
  diagnostic: ShadowDiagnosticRecord;
  wouldWriteVerifiedComplete: false;
  mutatedDecisionState: false;
  startedGeneration: false;
}

function latestRevisionId(organizationId: number): number | null {
  const row = getDb()
    .prepare(
      "SELECT id FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision DESC, id DESC LIMIT 1",
    )
    .get(organizationId) as { id: number } | undefined;
  return row?.id ?? null;
}

export function runShadowDiagnostic(input: ShadowDiagnosticInput): ShadowDiagnosticResult {
  runMigrations();
  const db = getDb();
  const revisionId = input.revisionId ?? latestRevisionId(input.organizationId);
  let verdict: "admit" | "refuse" = "refuse";
  let reasonClasses: R005ReasonClass[] = ["R005_STATE_UNRECORDED"];
  let primaryReason: R005ReasonClass | null = "R005_STATE_UNRECORDED";
  let affectedPaths: string[] = [];
  let diagnostic: Record<string, unknown> = {
    mode: "shadow_diagnostics",
    revisionPresent: revisionId !== null,
  };
  let ledgerId: number | null = null;
  if (revisionId !== null) {
    const classification = classifyRevisionDecisionState(
      revisionId,
      input.now ? { evaluationTime: input.now.toISOString() } : {},
    );
    const wouldAdmit = classification.source === "canonical" && classification.admissible;
    verdict = wouldAdmit ? "admit" : "refuse";
    reasonClasses = classification.reasonClasses;
    primaryReason = classification.primaryReason;
    affectedPaths = classification.affectedPaths;
    if (classification.source === "canonical") {
      const row = db
        .prepare(
          "SELECT id FROM decision_ledgers WHERE revision_id = ? ORDER BY ledger_version DESC, id DESC LIMIT 1",
        )
        .get(revisionId) as { id: number } | undefined;
      ledgerId = row?.id ?? null;
    }
    diagnostic = {
      mode: "shadow_diagnostics",
      revisionPresent: true,
      source: classification.source,
      sourceState: classification.state === "verified_complete" ? "would_admit" : classification.state,
      categories: classification.categories.map((c) => c.category),
      requiredActions: classification.requiredActions,
      affectedDecisionClasses: classification.affectedDecisionClasses,
      operatorSummary: classification.operatorSummary,
    };
  }
  const occurredAt = (input.now ?? new Date()).toISOString();
  const inserted = db
    .prepare(
      `INSERT INTO decision_shadow_diagnostics
        (organization_id, revision_id, ledger_id, entry_point, verdict, admission_would_succeed,
         primary_reason, reason_classes_json, affected_paths_json, diagnostic_json, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
    )
    .get(
      input.organizationId,
      revisionId,
      ledgerId,
      input.entryPoint ?? null,
      verdict,
      verdict === "admit" ? 1 : 0,
      primaryReason,
      JSON.stringify(reasonClasses),
      JSON.stringify(affectedPaths),
      JSON.stringify(diagnostic),
      occurredAt,
    ) as { id: number };
  const record: ShadowDiagnosticRecord = {
    id: inserted.id,
    organizationId: input.organizationId,
    revisionId,
    ledgerId,
    entryPoint: input.entryPoint ?? null,
    verdict,
    admissionWouldSucceed: verdict === "admit",
    primaryReason,
    reasonClasses,
    affectedPaths,
    diagnostic,
    occurredAt,
  };
  return {
    diagnostic: record,
    wouldWriteVerifiedComplete: false,
    mutatedDecisionState: false,
    startedGeneration: false,
  };
}

export function listShadowDiagnostics(organizationId: number): ShadowDiagnosticRecord[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT * FROM decision_shadow_diagnostics WHERE organization_id = ?
        ORDER BY id ASC`,
    )
    .all(organizationId) as Array<{
    id: number;
    organization_id: number;
    revision_id: number | null;
    ledger_id: number | null;
    entry_point: string | null;
    verdict: "admit" | "refuse";
    admission_would_succeed: number;
    primary_reason: string | null;
    reason_classes_json: string;
    affected_paths_json: string;
    diagnostic_json: string;
    occurred_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    organizationId: row.organization_id,
    revisionId: row.revision_id,
    ledgerId: row.ledger_id,
    entryPoint: row.entry_point,
    verdict: row.verdict,
    admissionWouldSucceed: row.admission_would_succeed === 1,
    primaryReason: row.primary_reason as R005ReasonClass | null,
    reasonClasses: JSON.parse(row.reason_classes_json) as R005ReasonClass[],
    affectedPaths: JSON.parse(row.affected_paths_json) as string[],
    diagnostic: JSON.parse(row.diagnostic_json) as Record<string, unknown>,
    occurredAt: row.occurred_at,
  }));
}
