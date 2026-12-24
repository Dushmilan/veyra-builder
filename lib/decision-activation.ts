import { getDb, runMigrations } from "./db";
import { withImmediateTransaction } from "./db-transactions";
import { digestCanonicalJson } from "./decision-state-primitives";
import { R006_POLICY_MANIFEST_VERSIONS } from "./decision-state-model";
import {
  AUTHORIZER_ROLE,
  DECISION_AUTHORIZE_PERMISSION,
  verifyOperatorSession,
} from "./operator-auth";

/**
 * R-006 M5/M6 PD-06 staged activation scopes. Default is `inactive` (legacy
 * behavior preserved; activation itself is a separate authorization). An
 * explicit `enforce` or `shadow` scope applies per organization and per entry
 * point. Rollback sets `rolled_back`, which stops new admissions without
 * marking any legacy state verified. Activation events are append-only.
 */

export type EnforcementPhase = "inactive" | "shadow" | "enforce" | "rolled_back";

export interface EnforcementScope {
  organizationId: number;
  entryPoint: string;
  phase: EnforcementPhase;
  policyVersions: typeof R006_POLICY_MANIFEST_VERSIONS;
  updatedAt: string;
  updatedBy: string;
}

export interface ActivationEventRecord {
  id: number;
  organizationId: number;
  entryPoint: string;
  fromPhase: EnforcementPhase | null;
  toPhase: EnforcementPhase;
  actor: string;
  note: string | null;
  policyVersions: typeof R006_POLICY_MANIFEST_VERSIONS;
  occurredAt: string;
}

const DEFAULT_PHASE: EnforcementPhase = "inactive";

export function getEnforcementScope(
  organizationId: number,
  entryPoint: string,
): EnforcementScope {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT organization_id, entry_point, phase, policy_versions_json, updated_at, updated_by
         FROM decision_enforcement_scopes
        WHERE organization_id = ? AND entry_point = ?`,
    )
    .get(organizationId, entryPoint) as
    | {
        organization_id: number;
        entry_point: string;
        phase: EnforcementPhase;
        policy_versions_json: string;
        updated_at: string;
        updated_by: string;
      }
    | undefined;
  if (!row) {
    return {
      organizationId,
      entryPoint,
      phase: DEFAULT_PHASE,
      policyVersions: R006_POLICY_MANIFEST_VERSIONS,
      updatedAt: "",
      updatedBy: "default",
    };
  }
  return {
    organizationId: row.organization_id,
    entryPoint: row.entry_point,
    phase: row.phase,
    policyVersions: JSON.parse(
      row.policy_versions_json,
    ) as typeof R006_POLICY_MANIFEST_VERSIONS,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

export function getEnforcementPhase(
  organizationId: number,
  entryPoint: string,
): EnforcementPhase {
  return getEnforcementScope(organizationId, entryPoint).phase;
}

export function listEnforcementScopes(organizationId: number): EnforcementScope[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT entry_point FROM decision_enforcement_scopes
        WHERE organization_id = ? ORDER BY entry_point`,
    )
    .all(organizationId) as Array<{ entry_point: string }>;
  return rows.map((row) => getEnforcementScope(organizationId, row.entry_point));
}

export interface SetEnforcementPhaseInput {
  organizationId: number;
  entryPoint: string;
  phase: EnforcementPhase;
  /** Server-verified operator session token (owner + decision:authorize). */
  sessionToken: string;
  note?: string;
  now?: Date;
}

/** True only when recorded shadow diagnostic telemetry exists for the entry point. */
export function hasShadowDiagnosticsForEntryPoint(
  organizationId: number,
  entryPoint: string,
): boolean {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT 1 AS ok FROM decision_shadow_diagnostics
        WHERE organization_id = ? AND entry_point = ? LIMIT 1`,
    )
    .get(organizationId, entryPoint) as { ok: number } | undefined;
  return row?.ok === 1;
}

function verifyActivationOperator(
  organizationId: number,
  sessionToken: string,
  now: Date,
): { email: string } {
  const context = verifyOperatorSession(sessionToken, { now });
  if (
    !context ||
    context.organizationId !== organizationId ||
    context.role !== AUTHORIZER_ROLE ||
    !context.permissions.includes(DECISION_AUTHORIZE_PERMISSION)
  ) {
    throw new Error(
      "R005_AUTHORIZATION_INVALID: enforcement activation requires an authenticated permitted organization owner",
    );
  }
  return { email: context.email };
}

export function setEnforcementPhase(input: SetEnforcementPhaseInput): EnforcementScope {
  runMigrations();
  const db = getDb();
  if (!["inactive", "shadow", "enforce", "rolled_back"].includes(input.phase)) {
    throw new Error(`invalid enforcement phase ${JSON.stringify(input.phase)}`);
  }
  if (typeof input.entryPoint !== "string" || input.entryPoint.trim().length === 0) {
    throw new Error("entryPoint is required");
  }
  if (typeof input.sessionToken !== "string" || input.sessionToken.length === 0) {
    throw new Error(
      "R005_AUTHORIZATION_INVALID: authenticated operator session is required for activation",
    );
  }
  const now = input.now ?? new Date();
  const operator = verifyActivationOperator(input.organizationId, input.sessionToken, now);
  if (input.phase === "enforce" && !hasShadowDiagnosticsForEntryPoint(input.organizationId, input.entryPoint)) {
    throw new Error(
      `PD-06 requires recorded shadow diagnostics for ${input.entryPoint} before enforcement activation`,
    );
  }
  return withImmediateTransaction(db, () => {
    const org = db
      .prepare("SELECT id FROM organizations WHERE id = ?")
      .get(input.organizationId) as { id: number } | undefined;
    if (!org) throw new Error(`unknown organization id ${input.organizationId}`);
    const previous = getEnforcementScope(input.organizationId, input.entryPoint);
    const fromPhase = previous.updatedAt ? previous.phase : null;
    const nowIso = now.toISOString();
    const policyVersionsJson = JSON.stringify(R006_POLICY_MANIFEST_VERSIONS);
    db.prepare(
      `INSERT INTO decision_enforcement_scopes
        (organization_id, entry_point, phase, policy_versions_json, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(organization_id, entry_point) DO UPDATE SET
         phase = excluded.phase,
         policy_versions_json = excluded.policy_versions_json,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    ).run(
      input.organizationId,
      input.entryPoint,
      input.phase,
      policyVersionsJson,
      nowIso,
      operator.email,
    );
    db.prepare(
      `INSERT INTO decision_activation_events
        (organization_id, entry_point, from_phase, to_phase, actor, note, policy_versions_json, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.organizationId,
      input.entryPoint,
      fromPhase,
      input.phase,
      operator.email,
      input.note ?? null,
      policyVersionsJson,
      nowIso,
    );
    return getEnforcementScope(input.organizationId, input.entryPoint);
  });
}

/**
 * PD-06 rollback: stop new admissions with an explicit configuration state.
 * Never converts legacy/unverified state to verified and never deletes
 * authorization/lineage evidence; already-admitted operations remain bound to
 * their checkpoint and guarded by revocation checks.
 */
export function rollbackEnforcement(
  organizationId: number,
  entryPoint: string,
  sessionToken: string,
  note?: string,
): EnforcementScope {
  return setEnforcementPhase({
    organizationId,
    entryPoint,
    phase: "rolled_back",
    sessionToken,
    note: note ?? "rollback: new admissions stopped",
  });
}

export function listActivationEvents(organizationId: number): ActivationEventRecord[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT * FROM decision_activation_events WHERE organization_id = ?
        ORDER BY id ASC`,
    )
    .all(organizationId) as Array<{
    id: number;
    organization_id: number;
    entry_point: string;
    from_phase: EnforcementPhase | null;
    to_phase: EnforcementPhase;
    actor: string;
    note: string | null;
    policy_versions_json: string;
    occurred_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    organizationId: row.organization_id,
    entryPoint: row.entry_point,
    fromPhase: row.from_phase,
    toPhase: row.to_phase,
    actor: row.actor,
    note: row.note,
    policyVersions: JSON.parse(
      row.policy_versions_json,
    ) as typeof R006_POLICY_MANIFEST_VERSIONS,
    occurredAt: row.occurred_at,
  }));
}

export function activationScopeDigest(scope: EnforcementScope): string {
  return digestCanonicalJson({
    organizationId: scope.organizationId,
    entryPoint: scope.entryPoint,
    phase: scope.phase,
    policyVersions: scope.policyVersions,
  });
}
