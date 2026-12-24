import { getDb, runMigrations } from "./db";
import { withImmediateTransaction } from "./db-transactions";
import {
  getEnforcementPhase,
  getEnforcementScope,
  hasShadowDiagnosticsForEntryPoint,
  listActivationEvents,
  listEnforcementScopes,
  setEnforcementPhase,
  type EnforcementPhase,
  type EnforcementScope,
} from "./decision-activation";
import { listDecisionBacklog } from "./decision-remediation";
import { listShadowDiagnostics } from "./decision-shadow";
import { listAdmissionCheckpoints, revokeCheckpoint } from "./admission-checkpoint";
import {
  AUTHORIZER_ROLE,
  DECISION_AUTHORIZE_PERMISSION,
  verifyOperatorSession,
} from "./operator-auth";
import { transitionIteration } from "./pipeline-state";
import type { R005ReasonClass } from "./decision-state-model";

/**
 * R-006 M6 PD-06 activation readiness, staged activation, rollback visibility,
 * and in-flight iteration transition audit. No silent pre-activation contract
 * boundary satisfaction: default scopes are inactive and readiness reports
 * that the boundary is not active until an explicit activation event.
 */

export const REQUIRED_ENTRY_POINT_COVERAGE = Object.freeze([
  "generateInitialVersion",
  "startIteration",
  "runIterationAsync",
  "runPipeline",
  "retryEscalated",
  "resumeIteration",
  "overrideEscalation",
  "approveVersion",
  "promoteCandidate",
  "releaseToProduction",
  "rollbackProduction",
] as const);

export const ENTRY_POINT_COVERAGE_IMPLEMENTED = Object.freeze(
  Object.fromEntries(REQUIRED_ENTRY_POINT_COVERAGE.map((entry) => [entry, true])),
);

export interface ActivationReadinessReport {
  organizationId: number;
  activated: boolean;
  contractBoundarySatisfied: boolean;
  phases: Record<string, EnforcementPhase>;
  coveredEntryPoints: string[];
  missingEntryPoints: string[];
  shadowPhaseObserved: boolean;
  shadowDiagnosticCount: number;
  legacyBacklogCount: number;
  unremediatedBlockedRevisions: number;
  activationEventCount: number;
  reasons: string[];
}

export function isContractBoundarySatisfiedForOrg(organizationId: number): boolean {
  const phases = REQUIRED_ENTRY_POINT_COVERAGE.map((entry) =>
    getEnforcementPhase(organizationId, entry),
  );
  return phases.every((phase) => phase === "enforce") && phases.length > 0;
}

export function assessActivationReadiness(organizationId: number): ActivationReadinessReport {
  runMigrations();
  const phases: Record<string, EnforcementPhase> = {};
  for (const entry of REQUIRED_ENTRY_POINT_COVERAGE) {
    phases[entry] = getEnforcementPhase(organizationId, entry);
  }
  const covered = REQUIRED_ENTRY_POINT_COVERAGE.filter(
    (entry) => phases[entry] === "enforce" || phases[entry] === "rolled_back",
  );
  const missing = REQUIRED_ENTRY_POINT_COVERAGE.filter(
    (entry) => phases[entry] === "inactive" || phases[entry] === "shadow",
  );
  const scopes = listEnforcementScopes(organizationId);
  const diagnostics = listShadowDiagnostics(organizationId);
  // Shadow observation requires recorded shadow diagnostic telemetry, not just
  // a scope label or a target phase.
  const shadowObserved = diagnostics.length > 0;
  const shadowCount = diagnostics.length;
  const backlog = listDecisionBacklog(organizationId);
  const events = listActivationEvents(organizationId);
  const reasons: string[] = [];
  if (events.length === 0) reasons.push("no explicit activation event recorded; contract boundary not satisfied");
  if (missing.length > 0) reasons.push(`entry points not in enforced scope: ${missing.join(", ")}`);
  if (!shadowObserved) reasons.push("shadow diagnostics phase has not been observed");
  if (backlog.length > 0) reasons.push(`${backlog.length} blocked/unremediated revision(s) remain visible`);
  const activated = events.length > 0 && covered.length > 0;
  const satisfied = isContractBoundarySatisfiedForOrg(organizationId);
  return {
    organizationId,
    activated,
    contractBoundarySatisfied: satisfied,
    phases,
    coveredEntryPoints: covered,
    missingEntryPoints: missing,
    shadowPhaseObserved: shadowObserved,
    shadowDiagnosticCount: shadowCount,
    legacyBacklogCount: backlog.length,
    unremediatedBlockedRevisions: backlog.filter((entry) => entry.source !== "canonical").length,
    activationEventCount: events.length,
    reasons,
  };
}

export interface ActivateStagedEnforcementInput {
  organizationId: number;
  entryPoints: readonly string[];
  /** Server-verified organization-owner session token. */
  sessionToken: string;
  /** Require recorded shadow diagnostics for every requested entry point (PD-06). */
  requireShadowFirst?: boolean;
  note?: string;
  now?: Date;
}

export function activateStagedEnforcement(
  input: ActivateStagedEnforcementInput,
): EnforcementScope[] {
  runMigrations();
  const db = getDb();
  if (!Array.isArray(input.entryPoints) || input.entryPoints.length === 0) {
    throw new Error("staged activation requires at least one explicit entry point");
  }
  for (const entry of input.entryPoints) {
    if (!(REQUIRED_ENTRY_POINT_COVERAGE as readonly string[]).includes(entry)) {
      throw new Error(`unknown or uncovered entry point ${JSON.stringify(entry)}`);
    }
  }
  if (input.requireShadowFirst !== false) {
    const missing = input.entryPoints.filter(
      (entry) => !hasShadowDiagnosticsForEntryPoint(input.organizationId, entry),
    );
    if (missing.length > 0) {
      throw new Error(
        `PD-06 requires recorded shadow diagnostics for ${missing.join(", ")} before staged enforcement activation`,
      );
    }
  }
  return withImmediateTransaction(db, () => {
    prepareActivationTransition(input.organizationId, input.sessionToken, {
      now: input.now,
    });
    return input.entryPoints.map((entryPoint) =>
      setEnforcementPhase({
        organizationId: input.organizationId,
        entryPoint,
        phase: "enforce",
        sessionToken: input.sessionToken,
        note: input.note ?? "staged enforcement activation",
        now: input.now,
      }),
    );
  });
}

export interface ActivationIterationDrainEntry {
  iterationId: number;
  priorStatus: string;
  action: "paused_for_activation" | "requires_fresh_checkpoint";
  grantCheckpointReusable: false;
}

export interface ActivationTransitionResult {
  organizationId: number;
  actor: string;
  inFlightIterations: ActivationIterationDrainEntry[];
  activeCheckpointsRetained: number;
  grandfatheredIterations: 0;
}

/**
 * PD-06 activation transition: no running/paused/escalated/overridden
 * iteration is grandfathered. Running iterations are paused with explicit
 * operator visibility; all in-flight iterations require fresh verification
 * and a new checkpoint on resume/retry/override (or retirement).
 */
export function prepareActivationTransition(
  organizationId: number,
  sessionToken: string,
  options: { pauseRunning?: boolean; now?: Date } = {},
): ActivationTransitionResult {
  runMigrations();
  const db = getDb();
  const nowDate = options.now ?? new Date();
  const context = verifyOperatorSession(sessionToken, { now: nowDate });
  if (
    !context ||
    context.organizationId !== organizationId ||
    context.role !== AUTHORIZER_ROLE ||
    !context.permissions.includes(DECISION_AUTHORIZE_PERMISSION)
  ) {
    throw new Error(
      "R005_AUTHORIZATION_INVALID: activation transition requires an authenticated permitted organization owner",
    );
  }
  const actor = context.email;
  const now = nowDate.toISOString();
  const rows = db
    .prepare(
      `SELECT id, status FROM customization_iterations
        WHERE organization_id = ? AND status IN ('running', 'paused', 'escalated', 'queued')
        ORDER BY id ASC`,
    )
    .all(organizationId) as Array<{ id: number; status: string }>;
  const entries: ActivationIterationDrainEntry[] = [];
  withImmediateTransaction(db, () => {
    for (const row of rows) {
      if (row.status === "running" && (options.pauseRunning ?? true)) {
        transitionIteration(row.id, "paused", {
          error: "paused for PD-06 activation transition: fresh verification and a new checkpoint are required",
        });
        entries.push({
          iterationId: row.id,
          priorStatus: row.status,
          action: "paused_for_activation",
          grantCheckpointReusable: false,
        });
      } else {
        entries.push({
          iterationId: row.id,
          priorStatus: row.status,
          action: "requires_fresh_checkpoint",
          grantCheckpointReusable: false,
        });
      }
      db.prepare(
        `INSERT INTO decision_activation_iteration_audit
          (organization_id, iteration_id, prior_status, action, actor, note, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        organizationId,
        row.id,
        row.status,
        row.status === "running" && (options.pauseRunning ?? true)
          ? "paused_for_activation"
          : "requires_fresh_checkpoint",
        actor,
        "no grandfathering; resume requires fresh verification and new checkpoint",
        now,
      );
    }
    // No in-flight checkpoint is reusable after an activation transition:
    // revoke claimed checkpoints while preserving lineage/consumed evidence.
    const claimed = listAdmissionCheckpoints(organizationId).filter(
      (checkpoint) => checkpoint.status === "claimed",
    );
    for (const checkpoint of claimed) {
      revokeCheckpoint(checkpoint.checkpointId, "R005_INPUT_CHANGED", { now: nowDate });
    }
  });
  const checkpointsAfter = listAdmissionCheckpoints(organizationId);
  const reusableClaims = checkpointsAfter.filter((c) => c.status === "claimed").length;
  return {
    organizationId,
    actor,
    inFlightIterations: entries,
    activeCheckpointsRetained: reusableClaims,
    grandfatheredIterations: 0,
  };
}

export interface ActivationIterationAuditRow {
  id: number;
  organizationId: number;
  iterationId: number;
  priorStatus: string;
  action: string;
  actor: string;
  note: string | null;
  occurredAt: string;
}

export function listActivationIterationAudit(
  organizationId: number,
): ActivationIterationAuditRow[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT * FROM decision_activation_iteration_audit WHERE organization_id = ?
        ORDER BY id ASC`,
    )
    .all(organizationId) as Array<{
    id: number;
    organization_id: number;
    iteration_id: number;
    prior_status: string;
    action: string;
    actor: string;
    note: string | null;
    occurred_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    organizationId: row.organization_id,
    iterationId: row.iteration_id,
    priorStatus: row.prior_status,
    action: row.action,
    actor: row.actor,
    note: row.note,
    occurredAt: row.occurred_at,
  }));
}

export interface OperatorBacklogVisibility {
  organizationId: number;
  blockedRevisions: Array<{
    revisionId: number;
    revision: number;
    source: string;
    state: string;
    reasonClasses: R005ReasonClass[];
    primaryReason: R005ReasonClass | null;
    nextAction: string;
    affectedPaths: string[];
    affectedDecisionClasses: string[];
    categories: string[];
  }>;
  shadowDiagnosticCount: number;
  rolledBackEntryPoints: string[];
}

/** Structured operator visibility for blocked/unremediated backlog and rollback state. */
export function getOperatorBacklogVisibility(organizationId: number): OperatorBacklogVisibility {
  runMigrations();
  const backlog = listDecisionBacklog(organizationId);
  const scopes = listEnforcementScopes(organizationId);
  return {
    organizationId,
    blockedRevisions: backlog.map((entry) => ({
      revisionId: entry.revisionId,
      revision: entry.revision,
      source: entry.source,
      state: entry.state,
      reasonClasses: entry.reasonClasses,
      primaryReason: entry.primaryReason,
      nextAction: entry.nextAction,
      affectedPaths: entry.affectedPaths,
      affectedDecisionClasses: entry.affectedDecisionClasses,
      categories: entry.categories,
    })),
    shadowDiagnosticCount: listShadowDiagnostics(organizationId).length,
    rolledBackEntryPoints: scopes
      .filter((scope) => scope.phase === "rolled_back")
      .map((scope) => scope.entryPoint),
  };
}

export function getScopeSnapshot(
  organizationId: number,
  entryPoint: string,
): EnforcementScope {
  return getEnforcementScope(organizationId, entryPoint);
}
