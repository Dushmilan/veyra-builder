import { randomUUID } from "node:crypto";
import { getDb, runMigrations } from "./db";
import { withImmediateTransaction } from "./db-transactions";
import { digestCanonicalJson } from "./decision-state-primitives";
import {
  R005_REASON_AUTHORIZATION_INVALID,
  R005_REASON_AUTHORIZATION_REQUIRED,
  R005_REASON_INPUT_CHANGED,
  R005_REASON_LEDGER_INTEGRITY,
  R005_REASON_STATE_UNRECORDED,
  R006_POLICY_MANIFEST_VERSIONS,
  R005_REASON_ORDER,
  assertSupportedM1Versions,
  type R005ReasonClass,
} from "./decision-state-model";
import {
  computeEffectiveAuthorizationDigest,
  verifyDecisionState,
  type DecisionStateDocument,
  type VerificationResult,
} from "./decision-state-verifier";
import type { DecisionStateVersions } from "./decision-state-primitives";

/**
 * R-006 M5 C6: immutable admission checkpoints with frozen exact input
 * manifests, transactional claim/consume under BEGIN IMMEDIATE, per-turn
 * guards, setup-commit binding, and promotion/release lineage binding.
 */

export const ADMISSION_MANIFEST_VERSION = "r006-admission-manifest-1";

export interface FrozenAdmissionManifest {
  manifestVersion: string;
  organizationId: number;
  entryPoint: string;
  operationKind: string;
  iterationId: number | null;
  attemptKey: string | null;
  versions: DecisionStateVersions & { equivalencePolicyVersion: string };
  policyManifest: typeof R006_POLICY_MANIFEST_VERSIONS;
  exactBriefContentDigest: string;
  normalizedBlueprintDigest: string;
  discoveryInputProjectionDigest: string;
  pinnedDiscoveryArtifactDigest: string | null;
  inputManifestDigest: string;
  setupMaterializationDigest: string | null;
  setupCommitSha: string | null;
  lineageCheckpointId: string | null;
  lineageManifestDigest: string | null;
  versionManifestDigest: string | null;
}

export interface AdmissionCheckpointRecord {
  id: number;
  checkpointId: string;
  organizationId: number;
  entryPoint: string;
  operationKind: string;
  iterationId: number | null;
  attemptKey: string | null;
  status: string;
  manifestDigest: string;
  manifest: FrozenAdmissionManifest;
  inputManifestDigest: string;
  ledgerDigest: string;
  expectedSetDigest: string;
  authorizationStateDigest: string;
  versions: FrozenAdmissionManifest["versions"];
  policyManifest: typeof R006_POLICY_MANIFEST_VERSIONS;
  setupMaterializationDigest: string | null;
  setupCommitSha: string | null;
  lineageCheckpointId: string | null;
  versionManifestDigest: string | null;
  issuedAt: string;
  claimedAt: string | null;
  consumedAt: string | null;
  revokedAt: string | null;
  revokeReasonClass: string | null;
  nonce: string;
}

interface CheckpointRow {
  id: number;
  checkpoint_id: string;
  organization_id: number;
  entry_point: string;
  operation_kind: string;
  iteration_id: number | null;
  attempt_key: string | null;
  status: string;
  manifest_digest: string;
  manifest_json: string;
  input_manifest_digest: string;
  ledger_digest: string;
  expected_set_digest: string;
  authorization_state_digest: string;
  versions_json: string;
  policy_manifest_json: string;
  setup_materialization_digest: string | null;
  setup_commit_sha: string | null;
  lineage_checkpoint_id: string | null;
  version_manifest_digest: string | null;
  issued_at: string;
  claimed_at: string | null;
  consumed_at: string | null;
  revoked_at: string | null;
  revoke_reason_class: string | null;
  nonce: string;
}

export class AdmissionCheckpointConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdmissionCheckpointConflictError";
  }
}

function rowToCheckpoint(row: CheckpointRow): AdmissionCheckpointRecord {
  return {
    id: row.id,
    checkpointId: row.checkpoint_id,
    organizationId: row.organization_id,
    entryPoint: row.entry_point,
    operationKind: row.operation_kind,
    iterationId: row.iteration_id,
    attemptKey: row.attempt_key,
    status: row.status,
    manifestDigest: row.manifest_digest,
    manifest: JSON.parse(row.manifest_json) as FrozenAdmissionManifest,
    inputManifestDigest: row.input_manifest_digest,
    ledgerDigest: row.ledger_digest,
    expectedSetDigest: row.expected_set_digest,
    authorizationStateDigest: row.authorization_state_digest,
    versions: JSON.parse(row.versions_json) as FrozenAdmissionManifest["versions"],
    policyManifest: JSON.parse(
      row.policy_manifest_json,
    ) as typeof R006_POLICY_MANIFEST_VERSIONS,
    setupMaterializationDigest: row.setup_materialization_digest,
    setupCommitSha: row.setup_commit_sha,
    lineageCheckpointId: row.lineage_checkpoint_id,
    versionManifestDigest: row.version_manifest_digest,
    issuedAt: row.issued_at,
    claimedAt: row.claimed_at,
    consumedAt: row.consumed_at,
    revokedAt: row.revoked_at,
    revokeReasonClass: row.revoke_reason_class,
    nonce: row.nonce,
  };
}

export function getAdmissionCheckpoint(checkpointId: string): AdmissionCheckpointRecord | null {
  runMigrations();
  const row = getDb()
    .prepare("SELECT * FROM decision_admission_checkpoints WHERE checkpoint_id = ?")
    .get(checkpointId) as CheckpointRow | undefined;
  return row ? rowToCheckpoint(row) : null;
}

export function listAdmissionCheckpoints(
  organizationId: number,
  options: { iterationId?: number; entryPoint?: string } = {},
): AdmissionCheckpointRecord[] {
  runMigrations();
  const db = getDb();
  const clauses = ["organization_id = ?"];
  const params: unknown[] = [organizationId];
  if (options.iterationId !== undefined) {
    clauses.push("iteration_id = ?");
    params.push(options.iterationId);
  }
  if (options.entryPoint !== undefined) {
    clauses.push("entry_point = ?");
    params.push(options.entryPoint);
  }
  const rows = db
    .prepare(
      `SELECT * FROM decision_admission_checkpoints
        WHERE ${clauses.join(" AND ")} ORDER BY id ASC`,
    )
    .all(...params) as CheckpointRow[];
  return rows.map(rowToCheckpoint);
}

const LINEAGE_ENTRY_POINTS = [
  "generateInitialVersion",
  "startIteration",
  "runIterationAsync",
  "runPipeline",
] as const;

/**
 * Resolve the latest admitted generation checkpoint for an organization. The
 * schema has no version→checkpoint foreign key, so promotion/release bind the
 * most recent claimed or consumed generation checkpoint; missing lineage is
 * inadmissible (never grandfathered).
 */
export function latestAdmittedLineageCheckpoint(
  organizationId: number,
): AdmissionCheckpointRecord | null {
  runMigrations();
  const placeholders = LINEAGE_ENTRY_POINTS.map(() => "?").join(", ");
  const row = getDb()
    .prepare(
      `SELECT * FROM decision_admission_checkpoints
        WHERE organization_id = ?
          AND entry_point IN (${placeholders})
          AND status IN ('claimed', 'consumed')
        ORDER BY id DESC LIMIT 1`,
    )
    .get(organizationId, ...LINEAGE_ENTRY_POINTS) as CheckpointRow | undefined;
  return row ? rowToCheckpoint(row) : null;
}

/** Deterministic version-specific manifest digest bound by promotion/release. */
export function versionManifestDigestFor(version: {
  versionId: number;
  commitSha: string;
  artifactDigest: string | null;
}): string {
  return digestCanonicalJson({
    versionId: version.versionId,
    commitSha: version.commitSha,
    artifactDigest: version.artifactDigest ?? null,
  });
}

function extractVersions(document: DecisionStateDocument): FrozenAdmissionManifest["versions"] {
  let supported: DecisionStateVersions;
  try {
    supported = assertSupportedM1Versions(document.versions);
  } catch (error) {
    throw new Error(
      `R005_SCHEMA_UNSUPPORTED: cannot freeze admission manifest: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return {
    contract: supported.contract,
    schema: supported.schema,
    canonicalization: supported.canonicalization,
    normalization: supported.normalization,
    derivationRuleSet: supported.derivationRuleSet,
    projection: supported.projection,
    equivalencePolicyVersion: supported.equivalencePolicyVersion ?? "1.0.0",
  };
}

export interface DeriveManifestInput {
  organizationId: number;
  entryPoint: string;
  operationKind: string;
  iterationId?: number | null;
  attemptKey?: string | null;
  setupMaterializationDigest?: string | null;
  setupCommitSha?: string | null;
  lineageCheckpointId?: string | null;
  lineageManifestDigest?: string | null;
  versionManifestDigest?: string | null;
}

export function deriveFrozenManifest(
  document: DecisionStateDocument,
  meta: DeriveManifestInput,
): { manifest: FrozenAdmissionManifest; manifestDigest: string } {
  const versions = extractVersions(document);
  const normalized = document.inputs?.normalized;
  const blueprint =
    normalized && typeof normalized === "object"
      ? (normalized as Record<string, unknown>).blueprint ?? {}
      : {};
  const inputManifestDigest =
    typeof document.inputManifest?.digest === "string" && document.inputManifest.digest.length > 0
      ? document.inputManifest.digest
      : digestCanonicalJson(document.inputManifest ?? null);
  const manifest: FrozenAdmissionManifest = {
    manifestVersion: ADMISSION_MANIFEST_VERSION,
    organizationId: meta.organizationId,
    entryPoint: meta.entryPoint,
    operationKind: meta.operationKind,
    iterationId: meta.iterationId ?? null,
    attemptKey: meta.attemptKey ?? null,
    versions,
    policyManifest: R006_POLICY_MANIFEST_VERSIONS,
    exactBriefContentDigest: digestCanonicalJson(normalized ?? null),
    normalizedBlueprintDigest: digestCanonicalJson(blueprint),
    discoveryInputProjectionDigest:
      typeof document.inputManifest?.discoveryInputProjectionDigest === "string"
        ? document.inputManifest.discoveryInputProjectionDigest
        : "",
    pinnedDiscoveryArtifactDigest:
      typeof document.pinnedDiscovery?.artifactDigest === "string"
        ? document.pinnedDiscovery.artifactDigest
        : null,
    inputManifestDigest,
    setupMaterializationDigest: meta.setupMaterializationDigest ?? null,
    setupCommitSha: meta.setupCommitSha ?? null,
    lineageCheckpointId: meta.lineageCheckpointId ?? null,
    lineageManifestDigest: meta.lineageManifestDigest ?? null,
    versionManifestDigest: meta.versionManifestDigest ?? null,
  };
  return { manifest, manifestDigest: digestCanonicalJson(manifest) };
}

function documentLedgerDigest(document: DecisionStateDocument): string {
  return digestCanonicalJson(document.ledger ?? null);
}

function recordTransition(
  checkpointId: string,
  organizationId: number,
  eventKind: "issue" | "claim" | "setup_commit" | "consume" | "revoke",
  detail: unknown,
  occurredAt: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO decision_admission_transitions
        (checkpoint_id, organization_id, event_kind, detail_json, occurred_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(checkpointId, organizationId, eventKind, JSON.stringify(detail ?? {}), occurredAt);
}

export interface AdmitAndClaimInput<T> {
  organizationId: number;
  entryPoint: string;
  operationKind: string;
  iterationId?: number | null;
  attemptKey?: string | null;
  /** Loaded inside the immediate transaction to close check-then-claim TOCTOU. */
  loadStateDocument: () => DecisionStateDocument;
  setupMaterializationDigest?: string | null;
  lineageCheckpointId?: string | null;
  lineageManifestDigest?: string | null;
  versionManifestDigest?: string | null;
  checkpointId?: string;
  nonce?: string;
  now?: Date;
  onClaim?: (checkpoint: AdmissionCheckpointRecord) => T;
}

export interface AdmitAndClaimResult<T> {
  admitted: boolean;
  checkpoint: AdmissionCheckpointRecord | null;
  verification: VerificationResult;
  claimed: T | null;
}

/**
 * Recompute verification and claim an immutable admission checkpoint in one
 * serialized BEGIN IMMEDIATE transaction together with `onClaim` (the
 * operation's pre-generation state transition). Refusal writes nothing and
 * never calls `onClaim`.
 */
export function admitAndClaimOperation<T = undefined>(
  input: AdmitAndClaimInput<T>,
): AdmitAndClaimResult<T> {
  runMigrations();
  const db = getDb();
  return withImmediateTransaction(db, () => {
    const document = input.loadStateDocument();
    const verification = verifyDecisionState(document, { mode: "production" });
    if (!verification.admitted) {
      return { admitted: false, checkpoint: null, verification, claimed: null };
    }
    const { manifest, manifestDigest } = deriveFrozenManifest(document, input);
    const checkpointId = input.checkpointId ?? `chk_${randomUUID()}`;
    const nonce = input.nonce ?? randomUUID();
    const now = (input.now ?? new Date()).toISOString();
    const ledgerDigest = documentLedgerDigest(document);
    const expectedSetDigest =
      typeof document.ledger?.expectedSetDigest === "string"
        ? document.ledger.expectedSetDigest
        : digestCanonicalJson(null);
    const authorizationStateDigest = computeEffectiveAuthorizationDigest(document, {
      mode: "production",
    });
    try {
      db.prepare(
        `INSERT INTO decision_admission_checkpoints
          (checkpoint_id, organization_id, entry_point, operation_kind, iteration_id, attempt_key,
           status, manifest_digest, manifest_json, input_manifest_digest, ledger_digest,
           expected_set_digest, authorization_state_digest, versions_json, policy_manifest_json,
           setup_materialization_digest, setup_commit_sha, lineage_checkpoint_id,
           version_manifest_digest, issued_at, claimed_at, nonce)
         VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        checkpointId,
        input.organizationId,
        input.entryPoint,
        input.operationKind,
        input.iterationId ?? null,
        input.attemptKey ?? null,
        manifestDigest,
        JSON.stringify(manifest),
        manifest.inputManifestDigest,
        ledgerDigest,
        expectedSetDigest,
        authorizationStateDigest,
        JSON.stringify(manifest.versions),
        JSON.stringify(manifest.policyManifest),
        manifest.setupMaterializationDigest,
        manifest.setupCommitSha,
        manifest.lineageCheckpointId,
        manifest.versionManifestDigest,
        now,
        now,
        nonce,
      );
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") {
        throw new AdmissionCheckpointConflictError(
          "an active admission checkpoint already exists for this operation key",
        );
      }
      throw error;
    }
    recordTransition(checkpointId, input.organizationId, "claim", {
      manifestDigest,
      entryPoint: input.entryPoint,
      operationKind: input.operationKind,
    }, now);
    const checkpoint = getAdmissionCheckpoint(checkpointId)!;
    const claimed = input.onClaim ? input.onClaim(checkpoint) : (null as T);
    return { admitted: true, checkpoint, verification, claimed };
  });
}

/**
 * Bind a parallel-mode setup commit SHA to a claimed checkpoint. The commit
 * must correspond to the materialization digest frozen in the manifest;
 * changed/extra setup content fails closed.
 */
export function recordSetupCommit(
  checkpointId: string,
  input: { setupMaterializationDigest: string; setupCommitSha: string },
  options: { now?: Date } = {},
): AdmissionCheckpointRecord {
  runMigrations();
  const db = getDb();
  return withImmediateTransaction(db, () => {
    const checkpoint = getAdmissionCheckpoint(checkpointId);
    if (!checkpoint) throw new Error("R005_STATE_UNRECORDED: checkpoint not found");
    if (checkpoint.status !== "claimed") {
      throw new Error(`admission checkpoint is not claimed (status ${checkpoint.status})`);
    }
    if (checkpoint.setupMaterializationDigest === null) {
      throw new Error("admission checkpoint does not bind a setup materialization digest");
    }
    if (checkpoint.setupMaterializationDigest !== input.setupMaterializationDigest) {
      throw new Error(
        "R005_INPUT_CHANGED: setup materialization content differs from frozen manifest",
      );
    }
    if (typeof input.setupCommitSha !== "string" || input.setupCommitSha.length === 0) {
      throw new Error("R005_INPUT_CHANGED: setup commit SHA is required");
    }
    if (checkpoint.setupCommitSha !== null && checkpoint.setupCommitSha !== input.setupCommitSha) {
      throw new Error("R005_INPUT_CHANGED: setup commit SHA already recorded differs");
    }
    const now = (options.now ?? new Date()).toISOString();
    db.prepare(
      "UPDATE decision_admission_checkpoints SET setup_commit_sha = ? WHERE checkpoint_id = ?",
    ).run(input.setupCommitSha, checkpointId);
    recordTransition(checkpointId, checkpoint.organizationId, "setup_commit", {
      setupMaterializationDigest: input.setupMaterializationDigest,
      setupCommitSha: input.setupCommitSha,
    }, now);
    return getAdmissionCheckpoint(checkpointId)!;
  });
}

export interface GuardCheckpointInput {
  checkpointId: string;
  organizationId: number;
  entryPoint: string;
  operationKind?: string;
  iterationId?: number | null;
  attemptKey?: string | null;
  loadStateDocument: () => DecisionStateDocument;
  setupMaterializationDigest?: string | null;
  setupCommitSha?: string | null;
  requireSetupCommit?: boolean;
  now?: Date;
}

export interface GuardRefusal {
  allowed: false;
  checkpoint: AdmissionCheckpointRecord | null;
  reasonClasses: R005ReasonClass[];
  primaryReason: R005ReasonClass;
  blockingCode: string;
  verification: VerificationResult | null;
}

export interface GuardSuccess {
  allowed: true;
  checkpoint: AdmissionCheckpointRecord;
  reasonClasses: [];
  primaryReason: null;
  verification: VerificationResult;
}

export type GuardCheckpointResult = GuardSuccess | GuardRefusal;

function guardRefuse(
  checkpoint: AdmissionCheckpointRecord | null,
  reasons: R005ReasonClass[],
  blockingCode: string,
  verification: VerificationResult | null = null,
): GuardRefusal {
  const ordered = R005_REASON_ORDER.filter((reason) => reasons.includes(reason));
  const reasonClasses = ordered.length > 0 ? ordered : [R005_REASON_INPUT_CHANGED];
  return {
    allowed: false,
    checkpoint,
    reasonClasses,
    primaryReason: reasonClasses[0],
    blockingCode,
    verification,
  };
}

/**
 * Per-turn guard executed before every model call and state-changing
 * transition. Checks checkpoint status/binding, exact frozen manifest
 * components, current ledger/authorization recomputation, and setup commit
 * binding. Refusal writes nothing and returns precedence-ordered reasons.
 */
export function guardCheckpoint(input: GuardCheckpointInput): GuardCheckpointResult {
  runMigrations();
  const checkpoint = getAdmissionCheckpoint(input.checkpointId);
  if (!checkpoint) {
    return guardRefuse(null, [R005_REASON_STATE_UNRECORDED], "CHECKPOINT_NOT_FOUND");
  }
  if (
    checkpoint.organizationId !== input.organizationId ||
    checkpoint.entryPoint !== input.entryPoint ||
    (input.operationKind !== undefined && checkpoint.operationKind !== input.operationKind) ||
    (input.iterationId !== undefined && checkpoint.iterationId !== input.iterationId) ||
    (input.attemptKey !== undefined && checkpoint.attemptKey !== input.attemptKey)
  ) {
    return guardRefuse(checkpoint, [R005_REASON_INPUT_CHANGED], "OPERATION_BINDING_MISMATCH");
  }
  if (checkpoint.status === "revoked") {
    const stored = checkpoint.revokeReasonClass as R005ReasonClass | null;
    return guardRefuse(
      checkpoint,
      [stored && R005_REASON_ORDER.includes(stored) ? stored : R005_REASON_INPUT_CHANGED],
      "CHECKPOINT_REVOKED",
    );
  }
  if (checkpoint.status === "consumed") {
    return guardRefuse(checkpoint, [R005_REASON_INPUT_CHANGED], "CHECKPOINT_CONSUMED");
  }
  if (checkpoint.status !== "claimed") {
    return guardRefuse(checkpoint, [R005_REASON_INPUT_CHANGED], "CHECKPOINT_NOT_CLAIMED");
  }

  const storedManifest = checkpoint.manifest;
  if (storedManifest.setupMaterializationDigest !== null) {
    if (
      input.setupMaterializationDigest !== undefined &&
      input.setupMaterializationDigest !== storedManifest.setupMaterializationDigest
    ) {
      return guardRefuse(checkpoint, [R005_REASON_INPUT_CHANGED], "SETUP_MATERIALIZATION_DRIFT");
    }
    if (checkpoint.setupCommitSha === null) {
      if (input.requireSetupCommit || (input.setupCommitSha !== undefined && input.setupCommitSha !== null)) {
        return guardRefuse(checkpoint, [R005_REASON_INPUT_CHANGED], "SETUP_COMMIT_NOT_RECORDED");
      }
    } else if (
      input.setupCommitSha !== undefined &&
      input.setupCommitSha !== checkpoint.setupCommitSha
    ) {
      return guardRefuse(checkpoint, [R005_REASON_INPUT_CHANGED], "SETUP_COMMIT_DRIFT");
    }
  }

  const document = input.loadStateDocument();
  const verification = verifyDecisionState(document, { mode: "production" });
  let currentManifest: FrozenAdmissionManifest | null = null;
  try {
    currentManifest = deriveFrozenManifest(document, {
      organizationId: checkpoint.organizationId,
      entryPoint: checkpoint.entryPoint,
      operationKind: checkpoint.operationKind,
      iterationId: checkpoint.iterationId,
      attemptKey: checkpoint.attemptKey,
      setupMaterializationDigest: checkpoint.setupMaterializationDigest,
      setupCommitSha: storedManifest.setupCommitSha,
      lineageCheckpointId: checkpoint.lineageCheckpointId,
      lineageManifestDigest: storedManifest.lineageManifestDigest,
      versionManifestDigest: checkpoint.versionManifestDigest,
    }).manifest;
  } catch {
    return guardRefuse(
      checkpoint,
      verification.reasonClasses.length > 0
        ? verification.reasonClasses
        : [R005_REASON_INPUT_CHANGED],
      "MANIFEST_RECOMPUTE_FAILED",
      verification,
    );
  }
  const comparedFields: Array<keyof FrozenAdmissionManifest> = [
    "organizationId",
    "entryPoint",
    "operationKind",
    "iterationId",
    "attemptKey",
    "versions",
    "policyManifest",
    "exactBriefContentDigest",
    "normalizedBlueprintDigest",
    "discoveryInputProjectionDigest",
    "pinnedDiscoveryArtifactDigest",
    "inputManifestDigest",
    "setupMaterializationDigest",
    "lineageCheckpointId",
    "lineageManifestDigest",
    "versionManifestDigest",
  ];
  for (const field of comparedFields) {
    if (digestCanonicalJson(currentManifest[field]) !== digestCanonicalJson(storedManifest[field])) {
      const reasons: R005ReasonClass[] = [R005_REASON_INPUT_CHANGED];
      for (const reason of verification.reasonClasses) {
        if (!reasons.includes(reason)) reasons.push(reason);
      }
      return guardRefuse(checkpoint, reasons, `MANIFEST_DRIFT_${String(field)}`, verification);
    }
  }
  const currentLedgerDigest = documentLedgerDigest(document);
  if (currentLedgerDigest !== checkpoint.ledgerDigest) {
    return guardRefuse(
      checkpoint,
      verification.reasonClasses.length > 0
        ? verification.reasonClasses
        : [R005_REASON_LEDGER_INTEGRITY],
      "LEDGER_DRIFT",
      verification,
    );
  }
  const currentExpectedSetDigest =
    typeof document.ledger?.expectedSetDigest === "string"
      ? document.ledger.expectedSetDigest
      : digestCanonicalJson(null);
  if (currentExpectedSetDigest !== checkpoint.expectedSetDigest) {
    return guardRefuse(
      checkpoint,
      verification.reasonClasses.length > 0
        ? verification.reasonClasses
        : [R005_REASON_INPUT_CHANGED],
      "EXPECTED_SET_DRIFT",
      verification,
    );
  }
  const currentAuthDigest = computeEffectiveAuthorizationDigest(document, {
    mode: "production",
  });
  if (currentAuthDigest !== checkpoint.authorizationStateDigest) {
    const reasons = [...verification.reasonClasses];
    if (reasons.length === 0) {
      reasons.push(
        verification.reasonClasses.some((r) => r === R005_REASON_AUTHORIZATION_REQUIRED)
          ? R005_REASON_AUTHORIZATION_REQUIRED
          : R005_REASON_AUTHORIZATION_INVALID,
      );
    }
    return guardRefuse(checkpoint, reasons, "AUTHORIZATION_STATE_DRIFT", verification);
  }
  if (!verification.admitted) {
    return guardRefuse(
      checkpoint,
      verification.reasonClasses.length > 0
        ? verification.reasonClasses
        : [R005_REASON_AUTHORIZATION_REQUIRED],
      "VERIFICATION_FAILED",
      verification,
    );
  }
  return {
    allowed: true,
    checkpoint,
    reasonClasses: [],
    primaryReason: null,
    verification,
  };
}

export interface GuardedTurnResult<T> {
  allowed: boolean;
  result: T | null;
  refusal: GuardRefusal | null;
  checkpoint: AdmissionCheckpointRecord | null;
}

/** Execute a model call/state transition only when the pre-turn guard passes. */
export function withGuardedTurn<T>(
  input: GuardCheckpointInput,
  turn: (checkpoint: AdmissionCheckpointRecord) => T,
): GuardedTurnResult<T> {
  const guard = guardCheckpoint(input);
  if (!guard.allowed) {
    return {
      allowed: false,
      result: null,
      refusal: guard,
      checkpoint: guard.checkpoint,
    };
  }
  const result = turn(guard.checkpoint);
  return { allowed: true, result, refusal: null, checkpoint: guard.checkpoint };
}

export function consumeCheckpoint(
  checkpointId: string,
  options: { now?: Date } = {},
): AdmissionCheckpointRecord {
  runMigrations();
  const db = getDb();
  return withImmediateTransaction(db, () => {
    const checkpoint = getAdmissionCheckpoint(checkpointId);
    if (!checkpoint) throw new Error("R005_STATE_UNRECORDED: checkpoint not found");
    if (checkpoint.status === "consumed") {
      throw new Error("admission checkpoint already consumed");
    }
    if (checkpoint.status !== "claimed") {
      throw new Error(`admission checkpoint cannot be consumed from status ${checkpoint.status}`);
    }
    const now = (options.now ?? new Date()).toISOString();
    db.prepare(
      "UPDATE decision_admission_checkpoints SET status = 'consumed', consumed_at = ? WHERE checkpoint_id = ?",
    ).run(now, checkpointId);
    recordTransition(checkpointId, checkpoint.organizationId, "consume", {}, now);
    return getAdmissionCheckpoint(checkpointId)!;
  });
}

export function revokeCheckpoint(
  checkpointId: string,
  reasonClass: R005ReasonClass = R005_REASON_INPUT_CHANGED,
  options: { now?: Date } = {},
): AdmissionCheckpointRecord {
  runMigrations();
  const db = getDb();
  return withImmediateTransaction(db, () => {
    const checkpoint = getAdmissionCheckpoint(checkpointId);
    if (!checkpoint) throw new Error("R005_STATE_UNRECORDED: checkpoint not found");
    if (checkpoint.status === "consumed") {
      throw new Error("consumed checkpoint cannot be revoked");
    }
    if (checkpoint.status === "revoked") return checkpoint;
    const now = (options.now ?? new Date()).toISOString();
    db.prepare(
      `UPDATE decision_admission_checkpoints
          SET status = 'revoked', revoked_at = ?, revoke_reason_class = ?
        WHERE checkpoint_id = ?`,
    ).run(now, reasonClass, checkpointId);
    recordTransition(checkpointId, checkpoint.organizationId, "revoke", { reasonClass }, now);
    return getAdmissionCheckpoint(checkpointId)!;
  });
}

export function listAdmissionTransitions(checkpointId: string): Array<{
  eventKind: string;
  detail: unknown;
  occurredAt: string;
}> {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT event_kind, detail_json, occurred_at FROM decision_admission_transitions
        WHERE checkpoint_id = ? ORDER BY id ASC`,
    )
    .all(checkpointId) as Array<{
    event_kind: string;
    detail_json: string;
    occurred_at: string;
  }>;
  return rows.map((row) => ({
    eventKind: row.event_kind,
    detail: JSON.parse(row.detail_json),
    occurredAt: row.occurred_at,
  }));
}

export interface PromotionReleaseAdmissionInput<T>
  extends Omit<AdmitAndClaimInput<T>, "lineageCheckpointId" | "lineageManifestDigest" | "versionManifestDigest"> {
  lineageCheckpointId: string;
  versionManifestDigest: string;
}

/**
 * Promotion/release are separate entry points requiring fresh verification
 * and a new checkpoint bound to both the original admitted generation
 * checkpoint/manifest and the version-specific manifest. Missing lineage is
 * inadmissible, never implicitly admitted.
 */
export function admitPromotionOrRelease<T = undefined>(
  input: PromotionReleaseAdmissionInput<T>,
): AdmitAndClaimResult<T> {
  runMigrations();
  const db = getDb();
  return withImmediateTransaction(db, () => {
    const fail = (code: string, reason: R005ReasonClass): AdmitAndClaimResult<T> => {
      const doc = input.loadStateDocument();
      const verification = verifyDecisionState(doc, { mode: "production" });
      const reasonClasses = R005_REASON_ORDER.filter(
        (entry) => entry === reason || verification.reasonClasses.includes(entry),
      );
      const failure: VerificationResult = {
        verdict: "refuse",
        state: "invalid",
        admitted: false,
        primaryReason: reasonClasses[0] ?? reason,
        reasonClasses,
        diagnostics: [
          ...verification.diagnostics,
          { reasonClass: reason, code },
        ],
      };
      return { admitted: false, checkpoint: null, verification: failure, claimed: null };
    };
    if (
      typeof input.lineageCheckpointId !== "string" ||
      input.lineageCheckpointId.length === 0
    ) {
      return fail("MISSING_LINEAGE_CHECKPOINT", R005_REASON_LEDGER_INTEGRITY);
    }
    if (
      typeof input.versionManifestDigest !== "string" ||
      input.versionManifestDigest.length === 0
    ) {
      return fail("MISSING_VERSION_MANIFEST", R005_REASON_LEDGER_INTEGRITY);
    }
    const lineage = getAdmissionCheckpoint(input.lineageCheckpointId);
    if (
      !lineage ||
      lineage.organizationId !== input.organizationId ||
      !(LINEAGE_ENTRY_POINTS as readonly string[]).includes(lineage.entryPoint) ||
      (lineage.status !== "claimed" && lineage.status !== "consumed")
    ) {
      return fail("MISSING_LINEAGE_CHECKPOINT", R005_REASON_LEDGER_INTEGRITY);
    }
    const document = input.loadStateDocument();
    const verification = verifyDecisionState(document, { mode: "production" });
    if (!verification.admitted) {
      return { admitted: false, checkpoint: null, verification, claimed: null };
    }
    const currentLedgerDigest = documentLedgerDigest(document);
    const currentInputManifestDigest =
      typeof document.inputManifest?.digest === "string" ? document.inputManifest.digest : "";
    if (
      lineage.ledgerDigest !== currentLedgerDigest ||
      lineage.inputManifestDigest !== currentInputManifestDigest
    ) {
      return fail("LINEAGE_LEDGER_DIGEST_MISMATCH", R005_REASON_LEDGER_INTEGRITY);
    }
    const { manifest, manifestDigest } = deriveFrozenManifest(document, {
      ...input,
      lineageCheckpointId: lineage.checkpointId,
      lineageManifestDigest: lineage.manifestDigest,
      versionManifestDigest: input.versionManifestDigest,
    });
    const checkpointId = input.checkpointId ?? `chk_${randomUUID()}`;
    const nonce = input.nonce ?? randomUUID();
    const now = (input.now ?? new Date()).toISOString();
    const ledgerDigest = documentLedgerDigest(document);
    const expectedSetDigest =
      typeof document.ledger?.expectedSetDigest === "string"
        ? document.ledger.expectedSetDigest
        : digestCanonicalJson(null);
    const authorizationStateDigest = computeEffectiveAuthorizationDigest(document, {
      mode: "production",
    });
    try {
      db.prepare(
        `INSERT INTO decision_admission_checkpoints
          (checkpoint_id, organization_id, entry_point, operation_kind, iteration_id, attempt_key,
           status, manifest_digest, manifest_json, input_manifest_digest, ledger_digest,
           expected_set_digest, authorization_state_digest, versions_json, policy_manifest_json,
           setup_materialization_digest, setup_commit_sha, lineage_checkpoint_id,
           version_manifest_digest, issued_at, claimed_at, nonce)
         VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        checkpointId,
        input.organizationId,
        input.entryPoint,
        input.operationKind,
        input.iterationId ?? null,
        input.attemptKey ?? null,
        manifestDigest,
        JSON.stringify(manifest),
        manifest.inputManifestDigest,
        ledgerDigest,
        expectedSetDigest,
        authorizationStateDigest,
        JSON.stringify(manifest.versions),
        JSON.stringify(manifest.policyManifest),
        manifest.setupMaterializationDigest,
        manifest.setupCommitSha,
        manifest.lineageCheckpointId,
        manifest.versionManifestDigest,
        now,
        now,
        nonce,
      );
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") {
        throw new AdmissionCheckpointConflictError(
          "an active admission checkpoint already exists for this operation key",
        );
      }
      throw error;
    }
    recordTransition(checkpointId, input.organizationId, "claim", {
      manifestDigest,
      entryPoint: input.entryPoint,
      operationKind: input.operationKind,
      lineageCheckpointId: lineage.checkpointId,
      lineageManifestDigest: lineage.manifestDigest,
      versionManifestDigest: input.versionManifestDigest,
    }, now);
    const checkpoint = getAdmissionCheckpoint(checkpointId)!;
    const claimed = input.onClaim ? input.onClaim(checkpoint) : (null as T);
    return { admitted: true, checkpoint, verification, claimed };
  });
}
