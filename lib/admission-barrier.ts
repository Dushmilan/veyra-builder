import {
  getEnforcementPhase,
  listEnforcementScopes,
  type EnforcementPhase,
} from "./decision-activation";
import { listAdmissionCheckpoints } from "./admission-checkpoint";
import {
  AdmissionCheckpointConflictError,
  admitAndClaimOperation,
  admitPromotionOrRelease,
  guardCheckpoint,
  withGuardedTurn,
  type AdmissionCheckpointRecord,
  type GuardCheckpointInput,
  type GuardRefusal,
  type PromotionReleaseAdmissionInput,
} from "./admission-checkpoint";
import { verifyDecisionState, type DecisionStateDocument, type VerificationResult } from "./decision-state-verifier";
import {
  R005_REASON_INPUT_CHANGED,
  R005_REASON_STATE_UNRECORDED,
  type R005ReasonClass,
} from "./decision-state-model";
import { loadAdmissionStateDocumentForOrganization } from "./admission-state-loader";

/**
 * R-006 M5 shared entry-point barrier. `inactive` scopes keep legacy behavior
 * (activation is a separate authorization); `enforce` scopes require a valid
 * admission checkpoint claimed before any side effect/model call; `shadow`
 * runs read-only diagnostics and never starts generation or writes verified
 * state; `rolled_back` stops new admissions.
 */

export interface EntryPointAdmissionParams {
  organizationId: number;
  entryPoint: string;
  operationKind: string;
  iterationId?: number | null;
  attemptKey?: string | null;
  loadStateDocument?: () => DecisionStateDocument;
  setupMaterializationDigest?: string | null;
  lineageCheckpointId?: string | null;
  lineageManifestDigest?: string | null;
  versionManifestDigest?: string | null;
  onClaim?: (checkpoint: AdmissionCheckpointRecord) => void;
  now?: Date;
}

export interface EntryPointAdmissionOutcome {
  enforced: boolean;
  phase: EnforcementPhase;
  admitted: boolean;
  proceed: boolean;
  checkpoint: AdmissionCheckpointRecord | null;
  verification: VerificationResult | null;
  reasonClasses: R005ReasonClass[];
  primaryReason: R005ReasonClass | null;
  blockingCode: string | null;
}

function diagnosticOutcome(
  phase: EnforcementPhase,
  verification: VerificationResult,
  blockingCode: string,
): EntryPointAdmissionOutcome {
  return {
    enforced: true,
    phase,
    admitted: false,
    proceed: false,
    checkpoint: null,
    verification,
    reasonClasses: verification.reasonClasses,
    primaryReason: verification.primaryReason,
    blockingCode,
  };
}

export function enforceEntryPointAdmission(
  params: EntryPointAdmissionParams,
): EntryPointAdmissionOutcome {
  const phase = getEnforcementPhase(params.organizationId, params.entryPoint);
  const loadDocument =
    params.loadStateDocument ??
    (() => loadAdmissionStateDocumentForOrganization(params.organizationId));
  if (phase === "inactive") {
    return {
      enforced: false,
      phase,
      admitted: false,
      proceed: true,
      checkpoint: null,
      verification: null,
      reasonClasses: [],
      primaryReason: null,
      blockingCode: null,
    };
  }
  if (phase === "shadow") {
    const verification = verifyDecisionState(loadDocument(), { mode: "production" });
    return diagnosticOutcome(phase, verification, "SHADOW_DIAGNOSTIC_ONLY");
  }
  if (phase === "rolled_back") {
    const verification = verifyDecisionState(loadDocument(), { mode: "production" });
    return diagnosticOutcome(phase, verification, "ENFORCEMENT_ROLLED_BACK");
  }
  try {
    const result = admitAndClaimOperation({
      organizationId: params.organizationId,
      entryPoint: params.entryPoint,
      operationKind: params.operationKind,
      iterationId: params.iterationId ?? null,
      attemptKey: params.attemptKey ?? null,
      loadStateDocument: loadDocument,
      setupMaterializationDigest: params.setupMaterializationDigest ?? null,
      lineageCheckpointId: params.lineageCheckpointId ?? null,
      lineageManifestDigest: params.lineageManifestDigest ?? null,
      versionManifestDigest: params.versionManifestDigest ?? null,
      now: params.now,
      onClaim: params.onClaim,
    });
    return {
      enforced: true,
      phase,
      admitted: result.admitted,
      proceed: result.admitted,
      checkpoint: result.checkpoint,
      verification: result.verification,
      reasonClasses: result.verification.reasonClasses,
      primaryReason: result.verification.primaryReason,
      blockingCode: result.admitted ? null : "ADMISSION_REFUSED",
    };
  } catch (error) {
    if (error instanceof AdmissionCheckpointConflictError) {
      return {
        enforced: true,
        phase,
        admitted: false,
        proceed: false,
        checkpoint: null,
        verification: null,
        reasonClasses: [R005_REASON_INPUT_CHANGED],
        primaryReason: R005_REASON_INPUT_CHANGED,
        blockingCode: "ACTIVE_CHECKPOINT_EXISTS",
      };
    }
    throw error;
  }
}

export function enforcePromotionOrReleaseAdmission(
  params: PromotionReleaseAdmissionInput<void> & {
    organizationId: number;
    entryPoint: string;
  },
): EntryPointAdmissionOutcome {
  const phase = getEnforcementPhase(params.organizationId, params.entryPoint);
  if (phase === "inactive") {
    return {
      enforced: false,
      phase,
      admitted: false,
      proceed: true,
      checkpoint: null,
      verification: null,
      reasonClasses: [],
      primaryReason: null,
      blockingCode: null,
    };
  }
  const loadDocument = params.loadStateDocument;
  if (phase === "shadow" || phase === "rolled_back") {
    const verification = verifyDecisionState(loadDocument(), { mode: "production" });
    return diagnosticOutcome(
      phase,
      verification,
      phase === "shadow" ? "SHADOW_DIAGNOSTIC_ONLY" : "ENFORCEMENT_ROLLED_BACK",
    );
  }
  const result = admitPromotionOrRelease({
    ...params,
    onClaim: params.onClaim,
  });
  return {
    enforced: true,
    phase,
    admitted: result.admitted,
    proceed: result.admitted,
    checkpoint: result.checkpoint,
    verification: result.verification,
    reasonClasses: result.verification.reasonClasses,
    primaryReason: result.verification.primaryReason,
    blockingCode: result.admitted ? null : "ADMISSION_REFUSED",
  };
}

export function formatAdmissionRefusal(
  entryPoint: string,
  outcome: EntryPointAdmissionOutcome,
): string {
  if (outcome.proceed) return "";
  const reasons = outcome.reasonClasses.length > 0 ? outcome.reasonClasses.join(", ") : "no reasons";
  return `admission barrier refused (${entryPoint}, phase=${outcome.phase}, code=${
    outcome.blockingCode ?? "REFUSED"
  }): ${reasons}`;
}

/** Throw on refusal for entry points that signal errors by exception. */
export function assertEntryPointProceed(
  entryPoint: string,
  outcome: EntryPointAdmissionOutcome,
): void {
  if (!outcome.proceed) {
    throw new Error(formatAdmissionRefusal(entryPoint, outcome));
  }
}

export function guardedTurnForOperation<T>(
  input: Omit<GuardCheckpointInput, "loadStateDocument"> & {
    organizationId: number;
    loadStateDocument?: () => DecisionStateDocument;
  },
  turn: (checkpoint: AdmissionCheckpointRecord) => T,
): {
  allowed: boolean;
  result: T | null;
  refusal: GuardRefusal | null;
  checkpoint: AdmissionCheckpointRecord | null;
} {
  const loadDocument =
    input.loadStateDocument ??
    (() => loadAdmissionStateDocumentForOrganization(input.organizationId));
  return withGuardedTurn({ ...input, loadStateDocument: loadDocument }, turn);
}

/**
 * Shared per-turn guard before every model call. When enforcement is active
 * for any pipeline entry point in the organization, an active claimed
 * checkpoint for the iteration is required and re-verified against current
 * inputs/ledger/authorization; drift or revocation refuses before the model
 * turn or any state change. Inactive scopes keep legacy behavior.
 */
export function guardIterationModelTurn(input: {
  organizationId: number;
  iterationId?: number;
  entryPoints?: readonly string[];
}): {
  checked: boolean;
  allowed: boolean;
  blockingCode: string | null;
  reasonClasses: R005ReasonClass[];
  primaryReason: R005ReasonClass | null;
  checkpoint: AdmissionCheckpointRecord | null;
  refusal: GuardRefusal | null;
} {
  const defaults = [
    "runAgent",
    "runPipeline",
    "runIterationAsync",
    "startIteration",
    "generateInitialVersion",
    "resumeIteration",
    "retryEscalated",
    "overrideEscalation",
  ];
  const entryPoints = input.entryPoints ?? defaults;
  // Model-turn guard is active when any generation-affecting scope is enforced
  // (or rolled back), not only the four legacy entry points.
  const activeEnforcement = listEnforcementScopes(input.organizationId).some(
    (scope) =>
      entryPoints.includes(scope.entryPoint) &&
      (scope.phase === "enforce" || scope.phase === "rolled_back"),
  );
  if (!activeEnforcement) {
    return {
      checked: false,
      allowed: true,
      blockingCode: null,
      reasonClasses: [],
      primaryReason: null,
      checkpoint: null,
      refusal: null,
    };
  }
  if (typeof input.iterationId !== "number") {
    return {
      checked: true,
      allowed: false,
      blockingCode: "ITERATION_BINDING_MISSING",
      reasonClasses: ["R005_INPUT_CHANGED"],
      primaryReason: "R005_INPUT_CHANGED",
      checkpoint: null,
      refusal: null,
    };
  }
  const active = listAdmissionCheckpoints(input.organizationId, {
    iterationId: input.iterationId,
  }).filter((checkpoint) => checkpoint.status === "claimed");
  let checkpoint = active[active.length - 1];
  if (!checkpoint) {
    // Initial generation admits before its iteration row exists; its claimed
    // checkpoint (iterationId null) covers the pipeline's model turns.
    const initialGeneration = listAdmissionCheckpoints(input.organizationId, {
      entryPoint: "generateInitialVersion",
    }).filter(
      (candidate) => candidate.status === "claimed" && candidate.iterationId === null,
    );
    checkpoint = initialGeneration[initialGeneration.length - 1];
  }
  if (!checkpoint) {
    return {
      checked: true,
      allowed: false,
      blockingCode: "NO_ACTIVE_ITERATION_CHECKPOINT",
      reasonClasses: ["R005_STATE_UNRECORDED"],
      primaryReason: "R005_STATE_UNRECORDED",
      checkpoint: null,
      refusal: null,
    };
  }
  const guard = guardCheckpoint({
    checkpointId: checkpoint.checkpointId,
    organizationId: input.organizationId,
    entryPoint: checkpoint.entryPoint,
    operationKind: checkpoint.operationKind,
    iterationId: checkpoint.iterationId,
    loadStateDocument: () =>
      loadAdmissionStateDocumentForOrganization(input.organizationId),
  });
  if (!guard.allowed) {
    return {
      checked: true,
      allowed: false,
      blockingCode: guard.blockingCode,
      reasonClasses: guard.reasonClasses,
      primaryReason: guard.primaryReason,
      checkpoint: guard.checkpoint,
      refusal: guard,
    };
  }
  return {
    checked: true,
    allowed: true,
    blockingCode: null,
    reasonClasses: [],
    primaryReason: null,
    checkpoint: guard.checkpoint,
    refusal: null,
  };
}
