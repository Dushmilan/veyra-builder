import { getDb, runMigrations } from "./db";
import {
  buildDecisionStateDocumentFromLedger,
  deriveNormalizedDecisionInputsFromRevision,
  getDecisionLedgerForRevision,
  inspectRevisionDecisionState,
} from "./decision-ledger-store";
import { buildAuthorizationDocumentForOrg } from "./decision-authorization";
import {
  verifyDecisionState,
  type VerificationResult,
} from "./decision-state-verifier";
import {
  R005_REASON_AUTHORIZATION_REQUIRED,
  R005_REASON_LEDGER_INCOMPLETE,
  R005_REASON_LEDGER_INTEGRITY,
  R005_REASON_ORDER,
  R005_REASON_STATE_UNRECORDED,
  type R005ReasonClass,
} from "./decision-state-model";

/**
 * R-006 M6 PD-05 Strategy C legacy remediation/visibility tooling.
 * Read-only over existing revisions and legacy rows: historical artifacts are
 * preserved, nothing is silently upgraded or rewritten, and operator
 * diagnostics expose stable reason classes, affected classes/paths, and the
 * required next action without brief prose or credentials.
 */

export type LegacyRemediationCategory =
  | "unrecorded_latest_revision"
  | "json_present_zero_rows"
  | "rows_missing_stable_decision_id"
  | "legacy_operator_confirmed"
  | "missing_actor_or_timestamp_or_evidence"
  | "stored_vs_origin_blocking_disagreement";

export interface LegacyCategoryFinding {
  category: LegacyRemediationCategory;
  handling: string;
  disposition:
    | "preserve_historical_read_only"
    | "reconstruct_only_evidence_supported_identity_or_provenance"
    | "require_fresh_resolution_and_authorization"
    | "require_rediscovery";
}

export interface LegacyRevisionClassification {
  revisionId: number;
  organizationId: number;
  revision: number | null;
  source: "canonical" | "legacy" | "unrecorded" | "missing";
  state:
    | "verified_complete"
    | "invalid"
    | "recorded_unverified"
    | "legacy_unverified"
    | "unrecorded";
  admissible: boolean;
  blocked: boolean;
  reasonClasses: R005ReasonClass[];
  primaryReason: R005ReasonClass | null;
  categories: LegacyCategoryFinding[];
  requiredActions: string[];
  nextAction: string;
  affectedDecisionClasses: string[];
  affectedPaths: string[];
  /** Safe operator summary only; never contains brief prose or credentials. */
  operatorSummary: string;
}

interface LegacyDecisionRow {
  path: string;
  origin: string;
  assumption_class: string;
  evidence: string | null;
  blocking: number;
  decision_id: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
}

function revisionRow(revisionId: number):
  | {
      id: number;
      organization_id: number;
      revision: number;
      provenance_json: string | null;
      contract_version: number | null;
      business_description: string;
      blueprint_json: string;
    }
  | undefined {
  return getDb()
    .prepare(
      `SELECT id, organization_id, revision, provenance_json, contract_version,
              business_description, blueprint_json
         FROM customization_brief_revisions WHERE id = ?`,
    )
    .get(revisionId) as
    | {
        id: number;
        organization_id: number;
        revision: number;
        provenance_json: string | null;
        contract_version: number | null;
        business_description: string;
        blueprint_json: string;
      }
    | undefined;
}

function reasonFromVerification(verification: VerificationResult): R005ReasonClass[] {
  return verification.reasonClasses;
}

function pathsFromVerification(verification: VerificationResult): {
  paths: string[];
  classes: string[];
} {
  const paths = new Set<string>();
  for (const diagnostic of verification.diagnostics) {
    for (const path of diagnostic.paths ?? []) paths.add(path);
  }
  return {
    paths: [...paths].sort(),
    classes: [],
  };
}

function ledgerAffectedClasses(revisionId: number, verification: VerificationResult): string[] {
  const ledger = getDecisionLedgerForRevision(revisionId);
  if (!ledger) return [];
  const ids = new Set<string>();
  for (const diagnostic of verification.diagnostics) {
    for (const id of diagnostic.decisionIds ?? []) ids.add(id);
  }
  const classes = new Set<string>();
  for (const decision of ledger.decisions) {
    if (ids.has(decision.decisionId)) classes.add(decision.assumptionClass);
  }
  return [...classes].sort();
}

function nextActionForReasons(reasons: R005ReasonClass[]): string {
  const actions: string[] = [];
  if (reasons.includes(R005_REASON_STATE_UNRECORDED)) {
    actions.push("record fresh canonical decision state (rediscover/re-record provenance)");
  }
  if (reasons.includes(R005_REASON_LEDGER_INCOMPLETE)) {
    actions.push("restore missing expected decisions or re-derive and record canonical ledger");
  }
  if (reasons.includes(R005_REASON_LEDGER_INTEGRITY)) {
    actions.push("re-record canonical identity/provenance from evidence; do not trust stored legacy flags");
  }
  if (
    reasons.includes(R005_REASON_AUTHORIZATION_REQUIRED) ||
    reasons.includes("R005_AUTHORIZATION_INVALID")
  ) {
    actions.push("record fresh exact-binding authorization from an authenticated organization owner");
  }
  if (reasons.some((r) => r === "R005_DISCOVERY_STALE" || r === "R005_DEPENDENCY_STALE")) {
    actions.push("re-discover/recompute dependency projections before authorization");
  }
  if (actions.length === 0) actions.push("none");
  return actions.join("; ");
}

function classifyLegacyCategories(
  revision: {
    provenance_json: string | null;
    contract_version: number | null;
  },
  rows: LegacyDecisionRow[],
): LegacyCategoryFinding[] {
  const categories: LegacyCategoryFinding[] = [];
  if (revision.provenance_json === null || revision.provenance_json === undefined) {
    categories.push({
      category: "unrecorded_latest_revision",
      handling:
        "Not admissible; remains unrecorded/invalid; requires fresh re-recording, rediscovery, or reauthorization as applicable.",
      disposition: "require_rediscovery",
    });
    return categories;
  }
  if (rows.length === 0) {
    categories.push({
      category: "json_present_zero_rows",
      handling:
        "Explicit empty ledger; admissible only when recomputed E is empty; otherwise R005_LEDGER_INCOMPLETE. Never collapse with missing or treat as clear without recomputation.",
      disposition: "require_fresh_resolution_and_authorization",
    });
  }
  if (rows.some((row) => !row.decision_id || row.decision_id.trim().length === 0)) {
    categories.push({
      category: "rows_missing_stable_decision_id",
      handling:
        "Not verifiable as complete; fail closed; remediation or re-recording required.",
      disposition: "require_fresh_resolution_and_authorization",
    });
  }
  if (rows.some((row) => row.origin === "operator_confirmed" || row.resolved_by === "operator")) {
    categories.push({
      category: "legacy_operator_confirmed",
      handling:
        "Historical evidence only; operator_confirmed is not a valid origin and caller resolver strings are not authorization.",
      disposition: "require_fresh_resolution_and_authorization",
    });
  }
  if (
    rows.some(
      (row) =>
        (row.resolved_by !== null && row.resolved_at === null) ||
        (row.resolved_at !== null && row.resolved_by === null) ||
        (row.origin === "customer_stated" && (!row.evidence || row.evidence.trim().length === 0)),
    )
  ) {
    categories.push({
      category: "missing_actor_or_timestamp_or_evidence",
      handling:
        "Authorization invalid/required as applicable; fresh authorization required.",
      disposition: "require_fresh_resolution_and_authorization",
    });
  }
  const originBlocking = (origin: string) =>
    origin === "inferred" ||
    origin === "unresolved" ||
    origin === "baseline_derived" ||
    origin === "legacy_unverified" ||
    origin === "operator_confirmed";
  if (rows.some((row) => Boolean(row.blocking) !== originBlocking(row.origin) && row.origin !== "customer_stated" && row.origin !== "platform_default")) {
    categories.push({
      category: "stored_vs_origin_blocking_disagreement",
      handling:
        "R005_LEDGER_INTEGRITY; recompute blocking from the expected rule set and never trust the stored flag.",
      disposition: "reconstruct_only_evidence_supported_identity_or_provenance",
    });
  }
  return categories;
}

export function classifyRevisionDecisionState(
  revisionId: number,
  options: { evaluationTime?: string } = {},
): LegacyRevisionClassification {
  runMigrations();
  const inspection = inspectRevisionDecisionState(revisionId);
  const row = revisionRow(revisionId);
  if (!row) {
    const reasons: R005ReasonClass[] = [R005_REASON_STATE_UNRECORDED];
    return {
      revisionId,
      organizationId: 0,
      revision: null,
      source: "missing",
      state: "unrecorded",
      admissible: false,
      blocked: true,
      reasonClasses: reasons,
      primaryReason: reasons[0],
      categories: [],
      requiredActions: ["record fresh canonical decision state"],
      nextAction: nextActionForReasons(reasons),
      affectedDecisionClasses: [],
      affectedPaths: [],
      operatorSummary: "revision not found; no decision-state evidence",
    };
  }

  if (inspection.source === "canonical") {
    const ledger = getDecisionLedgerForRevision(revisionId)!;
    const doc = buildDecisionStateDocumentFromLedger(ledger, {
      evaluationTime: options.evaluationTime ?? new Date().toISOString(),
      authorization: buildAuthorizationDocumentForOrg(row.organization_id),
      normalizedInputs: deriveNormalizedDecisionInputsFromRevision(revisionId),
    });
    const verification = verifyDecisionState(doc, { mode: "production" });
    const affected = pathsFromVerification(verification);
    const reasonClasses = reasonFromVerification(verification);
    const admissible = verification.admitted;
    return {
      revisionId,
      organizationId: row.organization_id,
      revision: row.revision,
      source: "canonical",
      state: verification.state,
      admissible,
      blocked: !admissible,
      reasonClasses,
      primaryReason: verification.primaryReason,
      categories: [],
      requiredActions: admissible
        ? []
        : nextActionForReasons(reasonClasses).split("; "),
      nextAction: admissible ? "none" : nextActionForReasons(reasonClasses),
      affectedDecisionClasses: ledgerAffectedClasses(revisionId, verification),
      affectedPaths: affected.paths,
      operatorSummary: admissible
        ? "canonical ledger verifies for current inputs; promotion/release still require fresh admission"
        : `blocked: ${reasonClasses.join(", ")}`,
    };
  }

  const rows = getDb()
    .prepare(
      `SELECT path, origin, assumption_class, evidence, blocking, decision_id,
              resolved_by, resolved_at
         FROM spec_decisions WHERE revision_id = ? ORDER BY path`,
    )
    .all(revisionId) as LegacyDecisionRow[];
  const categories = classifyLegacyCategories(row, rows);
  const reasonClasses = new Set<R005ReasonClass>();
  if (row.provenance_json === null || row.provenance_json === undefined) {
    reasonClasses.add(R005_REASON_STATE_UNRECORDED);
  } else if (rows.length === 0) {
    reasonClasses.add(R005_REASON_LEDGER_INCOMPLETE);
  } else {
    if (
      categories.some((c) =>
        [
          "rows_missing_stable_decision_id",
          "legacy_operator_confirmed",
          "missing_actor_or_timestamp_or_evidence",
          "stored_vs_origin_blocking_disagreement",
        ].includes(c.category),
      )
    ) {
      reasonClasses.add(R005_REASON_LEDGER_INTEGRITY);
    }
    if (
      categories.some((c) =>
        ["legacy_operator_confirmed", "missing_actor_or_timestamp_or_evidence"].includes(c.category),
      )
    ) {
      reasonClasses.add(R005_REASON_AUTHORIZATION_REQUIRED);
    }
  }
  const orderedReasons = R005_REASON_ORDER.filter((reason) => reasonClasses.has(reason));
  const affectedClasses = [...new Set(rows.map((r) => r.assumption_class))].sort();
  const affectedPaths = [...new Set(rows.map((r) => r.path))].sort();
  return {
    revisionId,
    organizationId: row.organization_id,
    revision: row.revision,
    source: row.provenance_json === null ? "unrecorded" : "legacy",
    state: row.provenance_json === null ? "unrecorded" : "legacy_unverified",
    admissible: false,
    blocked: true,
    reasonClasses: orderedReasons,
    primaryReason: orderedReasons[0] ?? null,
    categories,
    requiredActions: nextActionForReasons(orderedReasons).split("; "),
    nextAction: nextActionForReasons(orderedReasons),
    affectedDecisionClasses: affectedClasses,
    affectedPaths,
    operatorSummary:
      orderedReasons.length > 0
        ? `legacy/unverified revision blocked: ${orderedReasons.join(", ")}`
        : "legacy/unverified revision blocked: no canonical verified decision state",
  };
}

export interface DecisionBacklogEntry {
  revisionId: number;
  revision: number;
  source: LegacyRevisionClassification["source"];
  state: LegacyRevisionClassification["state"];
  blocked: boolean;
  reasonClasses: R005ReasonClass[];
  primaryReason: R005ReasonClass | null;
  categories: LegacyRemediationCategory[];
  requiredActions: string[];
  nextAction: string;
  affectedDecisionClasses: string[];
  affectedPaths: string[];
}

/**
 * Visible, blocked legacy/unremediated backlog per organization. Contains only
 * structured diagnostics, never brief prose, credentials, or raw artifacts.
 */
export function listDecisionBacklog(organizationId: number): DecisionBacklogEntry[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT id, revision FROM customization_brief_revisions
        WHERE organization_id = ? ORDER BY revision DESC, id DESC`,
    )
    .all(organizationId) as Array<{ id: number; revision: number }>;
  const entries: DecisionBacklogEntry[] = [];
  for (const row of rows) {
    const classified = classifyRevisionDecisionState(row.id);
    if (!classified.blocked && classified.state === "verified_complete") continue;
    entries.push({
      revisionId: classified.revisionId,
      revision: row.revision,
      source: classified.source,
      state: classified.state,
      blocked: classified.blocked,
      reasonClasses: classified.reasonClasses,
      primaryReason: classified.primaryReason,
      categories: classified.categories.map((c) => c.category),
      requiredActions: classified.requiredActions,
      nextAction: classified.nextAction,
      affectedDecisionClasses: classified.affectedDecisionClasses,
      affectedPaths: classified.affectedPaths,
    });
  }
  return entries;
}

export function getOperatorRevisionDiagnostic(
  revisionId: number,
): LegacyRevisionClassification {
  return classifyRevisionDecisionState(revisionId);
}
