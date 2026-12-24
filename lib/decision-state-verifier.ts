import {
  DECISION_STATE_VERSIONS,
  EQUIVALENCE_POLICY_VERSION,
  canonicalJson,
  digestCanonicalJson,
  formatSha256Digest,
  isSha256Digest,
  sha256HexUtf8,
} from "./decision-state-primitives";
import {
  PD02_DEFAULT_POLICY,
  R005_REASON_AUTHORIZATION_INVALID,
  R005_REASON_AUTHORIZATION_REQUIRED,
  R005_REASON_DEPENDENCY_STALE,
  R005_REASON_DISCOVERY_INVALID,
  R005_REASON_DISCOVERY_STALE,
  R005_REASON_INPUT_CHANGED,
  R005_REASON_LEDGER_INCOMPLETE,
  R005_REASON_LEDGER_INTEGRITY,
  R005_REASON_ORDER,
  R005_REASON_SCHEMA_UNSUPPORTED,
  R005_REASON_SET_INCONSISTENT,
  R005_REASON_STATE_UNRECORDED,
  assertSupportedM1Versions,
  canonicalInputManifestDigest,
  computeDecisionDependencyProjection,
  computeDiscoveryInputProjection,
  computeResolutionBindingDigests,
  deriveExpectedDecisionSet,
  normalizeDecisionInputs,
  policyManifestPinDigest,
  quoteContentDigestFor,
  type DiscoveryClassificationPolicy,
  type ExpectedDecisionSet,
  type NormalizedDecisionInputs,
  type R005ReasonClass,
} from "./decision-state-model";

/**
 * R-006 M4 C5 verifier + reason engine.
 *
 * Pure recomputation over frozen inputs, pinned discovery evidence, ledger
 * representations, and authorization events. Stored flags, proofs, counts,
 * and `resolvedBy`/`resolvedAt` fields are evidence to validate, never
 * authority. Reason classes are emitted in R-005 precedence order.
 */

export const R005_REASON_CLASSES = R005_REASON_ORDER;
export type { R005ReasonClass };

export const PLATFORM_DEFAULT_ALLOWED_PATHS = new Set<string>(["spec.app.theme"]);
export const PERMITTED_AUTHORIZER_ROLES = new Set<string>(["owner"]);

const RFC3339_UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SUPPORTED_DISCOVERY_ARTIFACT_SCHEMAS = new Set<number>([1, 2]);

export interface ResolutionDoc {
  selected?: unknown;
  resolutionContentDigest?: unknown;
  questionPresentationDigest?: unknown;
  evidencePresentedDigest?: unknown;
  dependencyBindingDigest?: unknown;
  explanation?: unknown;
  [key: string]: unknown;
}

export interface LedgerDecisionDoc {
  decisionId?: unknown;
  path?: unknown;
  origin?: unknown;
  assumptionClass?: unknown;
  conflictGroup?: unknown;
  evidenceRef?: unknown;
  storedBlockingFlag?: unknown;
  resolution?: ResolutionDoc | null;
  informational?: unknown;
  [key: string]: unknown;
}

export interface ConflictGroupResolutionDoc {
  groupId?: unknown;
  memberContentDigests?: unknown;
  groupResolutionDigest?: unknown;
  selected?: unknown;
  [key: string]: unknown;
}

export interface SnapshotDoc {
  schemaVersion?: unknown;
  decisionCount?: unknown;
  blockingCount?: unknown;
  expectedSetDigest?: unknown;
  decisions?: unknown;
  conflictGroupResolutions?: unknown;
  [key: string]: unknown;
}

export interface LedgerDoc {
  presence?: unknown;
  schemaVersion?: unknown;
  contractVersion?: unknown;
  normalizationVersion?: unknown;
  derivationRuleSetVersion?: unknown;
  expectedSetDigest?: unknown;
  storedVerificationProof?: unknown;
  decisions?: unknown;
  conflictGroupResolutions?: unknown;
  snapshot?: SnapshotDoc;
  [key: string]: unknown;
}

export interface AuthorizationActorDoc {
  principalId?: unknown;
  kind?: unknown;
  organizationId?: unknown;
  role?: unknown;
  permissionRef?: unknown;
  authenticated?: unknown;
  [key: string]: unknown;
}

export interface AuthorizationEventDoc {
  eventId?: unknown;
  organizationId?: unknown;
  action?: unknown;
  coveredDecisionIds?: unknown;
  actor?: AuthorizationActorDoc;
  channelRef?: unknown;
  timestamp?: unknown;
  resolutionContentDigests?: unknown;
  dependencyBindingDigests?: unknown;
  questionPresentationDigests?: unknown;
  evidencePresentedDigests?: unknown;
  conflictGroupId?: unknown;
  groupResolutionDigest?: unknown;
  priorEventId?: unknown;
  targetEventId?: unknown;
  expiresAt?: unknown;
  [key: string]: unknown;
}

export interface PrincipalDoc {
  kind?: unknown;
  organizationId?: unknown;
  roles?: unknown;
  permissions?: unknown;
  revoked?: unknown;
  [key: string]: unknown;
}

export interface DecisionStateDocument {
  fixtureVersion?: string;
  synthetic?: boolean;
  organizationId?: string;
  evaluationTime?: string;
  versions?: Record<string, unknown>;
  inputs?: { normalized?: Record<string, unknown> };
  inputManifest?: {
    digest?: string;
    discoveryInputProjectionDigest?: string;
    excludedFieldPolicy?: {
      policyVersion?: string;
      excludedFields?: string[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  admission?: { checkpoint?: unknown };
  pinnedDiscovery?: {
    artifactPresent?: unknown;
    artifactDigest?: unknown;
    artifactSchemaVersion?: unknown;
    inputProjectionDigest?: unknown;
    decisionIds?: unknown;
    [key: string]: unknown;
  };
  ledger?: LedgerDoc;
  authorization?: {
    scopeOrganizationId?: unknown;
    principals?: Record<string, PrincipalDoc>;
    events?: unknown;
    [key: string]: unknown;
  };
  customerStatedEvidence?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface VerificationDiagnostic {
  reasonClass: R005ReasonClass;
  code: string;
  decisionIds?: string[];
  paths?: string[];
  detail?: string;
}

export interface VerificationResult {
  verdict: "admit" | "refuse";
  state: "verified_complete" | "invalid" | "unrecorded";
  admitted: boolean;
  primaryReason: R005ReasonClass | null;
  reasonClasses: R005ReasonClass[];
  diagnostics: VerificationDiagnostic[];
}

export interface VerifyDecisionStateOptions {
  /**
   * Production mode recomputes `sha256:` canonical digests. Fixture mode is
   * only for the declarative R-005 fixture oracle whose `digestRef` tokens
   * are opaque symbolic bindings; it requires `fixtureBaseline`.
   */
  mode?: "production" | "fixture";
  fixtureBaseline?: DecisionStateDocument;
  evaluationTime?: string;
  discoveryPolicy?: DiscoveryClassificationPolicy;
  permittedRoles?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isValidRfc3339UtcMs(value: unknown): value is string {
  if (typeof value !== "string" || !RFC3339_UTC_MS.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

function tokenForChanged(label: string, value: unknown): string {
  return `digestRef:${label}-changed-${sha256HexUtf8(canonicalJson(value)).slice(0, 12)}`;
}

function collectReason(
  diagnostics: VerificationDiagnostic[],
  reasonClass: R005ReasonClass,
  code: string,
  extra: Omit<VerificationDiagnostic, "reasonClass" | "code"> = {},
): void {
  diagnostics.push({ reasonClass, code, ...extra });
}

/**
 * Execute the R-005 admission verification predicate over a decision-state
 * document. Deterministic: same document/options yield identical verdict,
 * state, reasons, and diagnostics.
 */
export function verifyDecisionState(
  document: DecisionStateDocument,
  options: VerifyDecisionStateOptions = {},
): VerificationResult {
  const mode = options.mode ?? (options.fixtureBaseline ? "fixture" : "production");
  const fixtureMode = mode === "fixture";
  const baseline = fixtureMode ? options.fixtureBaseline : undefined;
  if (fixtureMode && !baseline) {
    throw new Error("fixture mode requires fixtureBaseline for symbolic digestRef bindings");
  }

  const diagnostics: VerificationDiagnostic[] = [];
  const finish = (stateOverride?: VerificationResult["state"]): VerificationResult => {
    const reasonClasses = R005_REASON_ORDER.filter((reason) =>
      diagnostics.some((d) => d.reasonClass === reason),
    );
    const sortedDiagnostics = [...diagnostics].sort(
      (a, b) =>
        R005_REASON_ORDER.indexOf(a.reasonClass) - R005_REASON_ORDER.indexOf(b.reasonClass),
    );
    const primaryReason = reasonClasses[0] ?? null;
    if (stateOverride === "unrecorded") {
      return {
        verdict: "refuse",
        state: "unrecorded",
        admitted: false,
        primaryReason: primaryReason ?? R005_REASON_STATE_UNRECORDED,
        reasonClasses,
        diagnostics: sortedDiagnostics,
      };
    }
    const admitted = reasonClasses.length === 0;
    return {
      verdict: admitted ? "admit" : "refuse",
      state: admitted ? "verified_complete" : "invalid",
      admitted,
      primaryReason,
      reasonClasses,
      diagnostics: sortedDiagnostics,
    };
  };

  if (!isRecord(document)) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "DOCUMENT_SHAPE", {
      detail: "decision-state document must be a plain object",
    });
    return finish();
  }

  // 1. Explicit versions / schema compatibility. Unknown required versions fail closed.
  try {
    assertSupportedM1Versions(document.versions);
  } catch (error) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "VERSIONS_UNSUPPORTED", {
      detail: error instanceof Error ? error.message.slice(0, 240) : "unsupported versions",
    });
    return finish();
  }
  if (
    !fixtureMode &&
    (!isRecord(document.versions) ||
      document.versions.equivalencePolicyVersion !== EQUIVALENCE_POLICY_VERSION)
  ) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "EQUIVALENCE_POLICY_VERSION_REQUIRED", {
      detail: `production verification requires explicit equivalencePolicyVersion ${EQUIVALENCE_POLICY_VERSION}`,
    });
    return finish();
  }
  if (!isNonEmptyString(document.organizationId) || !isValidRfc3339UtcMs(document.evaluationTime)) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "DOCUMENT_REQUIRED_FIELDS", {
      detail: "organizationId and evaluationTime must be valid",
    });
    return finish();
  }
  const evaluationTime = options.evaluationTime ?? document.evaluationTime;
  if (!isValidRfc3339UtcMs(evaluationTime)) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "EVALUATION_TIME_INVALID");
    return finish();
  }

  // 2. Ledger presence: missing/unrecorded is a distinct state and never empty-verified.
  const ledger = document.ledger;
  if (!isRecord(ledger) || ledger.presence === "unrecorded") {
    collectReason(diagnostics, R005_REASON_STATE_UNRECORDED, "LEDGER_UNRECORDED", {
      detail: "no recorded decision ledger exists for this revision",
    });
    return finish("unrecorded");
  }
  if (ledger.presence !== "recorded") {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "LEDGER_PRESENCE_INVALID");
    return finish();
  }
  if (
    ledger.schemaVersion !== DECISION_STATE_VERSIONS.schema ||
    ledger.contractVersion !== DECISION_STATE_VERSIONS.contract ||
    ledger.normalizationVersion !== DECISION_STATE_VERSIONS.normalization ||
    ledger.derivationRuleSetVersion !== DECISION_STATE_VERSIONS.derivationRuleSet
  ) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "LEDGER_VERSIONS_UNSUPPORTED");
    return finish();
  }
  const snapshot = ledger.snapshot;
  if (!isRecord(snapshot)) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "SNAPSHOT_MISSING");
    return finish();
  }
  if (snapshot.schemaVersion !== DECISION_STATE_VERSIONS.schema) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "SNAPSHOT_SCHEMA_UNSUPPORTED");
    return finish();
  }
  if (!Array.isArray(ledger.decisions)) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "LEDGER_DECISIONS_SHAPE");
    return finish();
  }
  if (!Array.isArray(ledger.conflictGroupResolutions)) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "CONFLICT_GROUP_SHAPE");
    return finish();
  }
  if (!Array.isArray(snapshot.decisions) || !Array.isArray(snapshot.conflictGroupResolutions)) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "SNAPSHOT_REPRESENTATION_SHAPE");
    return finish();
  }

  // 3. TOCTOU: frozen admission checkpoint input manifest must equal current manifest.
  const checkpoint = document.admission?.checkpoint ?? null;
  if (checkpoint !== null) {
    if (!isRecord(checkpoint)) {
      collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "CHECKPOINT_SHAPE_INVALID");
    } else {
      const currentManifestDigest = document.inputManifest?.digest;
      if (
        typeof checkpoint.inputManifestDigest !== "string" ||
        typeof currentManifestDigest !== "string" ||
        checkpoint.inputManifestDigest !== currentManifestDigest
      ) {
        collectReason(diagnostics, R005_REASON_INPUT_CHANGED, "CHECKPOINT_MANIFEST_DRIFT", {
          detail: "current input manifest differs from frozen admission checkpoint",
        });
      }
    }
  }

  // 4. Normalize inputs and classify discovery projection.
  let normalized: NormalizedDecisionInputs;
  try {
    normalized = normalizeDecisionInputs(document.inputs?.normalized);
  } catch (error) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "NORMALIZED_INPUTS_INVALID", {
      detail: error instanceof Error ? error.message.slice(0, 240) : "invalid normalized inputs",
    });
    return finish();
  }
  const excludedPolicy = document.inputManifest?.excludedFieldPolicy;
  if (excludedPolicy !== undefined && !isRecord(excludedPolicy)) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "EXCLUSION_POLICY_SHAPE");
    return finish();
  }
  if (
    isRecord(excludedPolicy) &&
    excludedPolicy.excludedFields !== undefined &&
    !isStringArray(excludedPolicy.excludedFields)
  ) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "EXCLUSION_POLICY_FIELDS_SHAPE");
    return finish();
  }
  if (!fixtureMode) {
    if (!isRecord(excludedPolicy)) {
      collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "EXCLUSION_POLICY_REQUIRED", {
        detail: "production verification requires an explicit inputManifest.excludedFieldPolicy",
      });
      return finish();
    }
    if (typeof excludedPolicy.policyVersion !== "string") {
      collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "EXCLUSION_POLICY_VERSION_REQUIRED", {
        detail:
          "production verification requires explicit inputManifest.excludedFieldPolicy.policyVersion",
      });
      return finish();
    }
    if (excludedPolicy.policyVersion !== PD02_DEFAULT_POLICY.policyVersion) {
      collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "EXCLUSION_POLICY_VERSION_UNSUPPORTED", {
        detail: `unsupported excluded-field policyVersion ${JSON.stringify(excludedPolicy.policyVersion)}`,
      });
      return finish();
    }
  }
  const discoveryPolicy: DiscoveryClassificationPolicy =
    options.discoveryPolicy ??
    (isRecord(excludedPolicy)
      ? {
          policyVersion:
            typeof excludedPolicy.policyVersion === "string"
              ? excludedPolicy.policyVersion
              : PD02_DEFAULT_POLICY.policyVersion,
          catalogId: PD02_DEFAULT_POLICY.catalogId,
          allowlist: PD02_DEFAULT_POLICY.allowlist,
          excludedFields: isStringArray(excludedPolicy.excludedFields)
            ? excludedPolicy.excludedFields
            : [],
        }
      : PD02_DEFAULT_POLICY);

  const currentDiscoveryProjection = computeDiscoveryInputProjection(normalized, discoveryPolicy);
  if (!fixtureMode) {
    const manifestDigest = document.inputManifest?.digest;
    const expectedManifestDigest = canonicalInputManifestDigest(
      document.inputManifest,
      normalized,
    );
    if (!isSha256Digest(manifestDigest) || manifestDigest !== expectedManifestDigest) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "INPUT_MANIFEST_DIGEST_INVALID", {
        detail: "inputManifest.digest must match the canonical frozen input manifest",
      });
    }
    const manifestProjectionDigest = document.inputManifest?.discoveryInputProjectionDigest;
    if (
      !isSha256Digest(manifestProjectionDigest) ||
      manifestProjectionDigest !== currentDiscoveryProjection.digest
    ) {
      collectReason(
        diagnostics,
        R005_REASON_LEDGER_INTEGRITY,
        "INPUT_MANIFEST_DISCOVERY_PROJECTION_INVALID",
        {
          detail:
            "inputManifest.discoveryInputProjectionDigest must match the recomputed discovery input projection",
        },
      );
    }
  }
  let baselineNormalized: NormalizedDecisionInputs | null = null;
  let baselineDiscoveryProjectionDigest: string | null = null;
  if (fixtureMode && baseline) {
    baselineNormalized = normalizeDecisionInputs(baseline.inputs?.normalized);
    const baselineExcluded = baseline.inputManifest?.excludedFieldPolicy;
    const baselinePolicy: DiscoveryClassificationPolicy = {
      policyVersion:
        isRecord(baselineExcluded) && typeof baselineExcluded.policyVersion === "string"
          ? baselineExcluded.policyVersion
          : PD02_DEFAULT_POLICY.policyVersion,
      catalogId: PD02_DEFAULT_POLICY.catalogId,
      allowlist: PD02_DEFAULT_POLICY.allowlist,
      excludedFields:
        isRecord(baselineExcluded) && isStringArray(baselineExcluded.excludedFields)
          ? baselineExcluded.excludedFields
          : [],
    };
    const baselineProjection = computeDiscoveryInputProjection(baselineNormalized, baselinePolicy);
    baselineDiscoveryProjectionDigest =
      typeof baseline.pinnedDiscovery?.inputProjectionDigest === "string"
        ? baseline.pinnedDiscovery.inputProjectionDigest
        : null;
    const sameProjection =
      canonicalJson(currentDiscoveryProjection.projectedValues) ===
      canonicalJson(baselineProjection.projectedValues);
    // baseline discovery token is the pinned binding token in the baseline document.
    baselineDiscoveryProjectionDigest = sameProjection
      ? baselineDiscoveryProjectionDigest ?? "digestRef:discovery-input-baseline"
      : tokenForChanged("discovery-input", currentDiscoveryProjection.projectedValues);
  }
  const currentDiscoveryToken = fixtureMode
    ? baselineNormalized
      ? baselineDiscoveryProjectionDigest ?? "digestRef:discovery-input-baseline"
      : "digestRef:discovery-input-baseline"
    : currentDiscoveryProjection.digest;

  // 5. Pinned discovery artifact presence/schema/binding.
  const pinned = document.pinnedDiscovery;
  let discoveryArtifactValid = true;
  if (!isRecord(pinned)) {
    collectReason(diagnostics, R005_REASON_DISCOVERY_INVALID, "DISCOVERY_ARTIFACT_MISSING");
    discoveryArtifactValid = false;
  } else {
    if (pinned.artifactPresent !== true) {
      collectReason(diagnostics, R005_REASON_DISCOVERY_INVALID, "DISCOVERY_ARTIFACT_ABSENT");
      discoveryArtifactValid = false;
    }
    if (!isNonEmptyString(pinned.artifactDigest)) {
      collectReason(diagnostics, R005_REASON_DISCOVERY_INVALID, "DISCOVERY_ARTIFACT_DIGEST_MISSING");
      discoveryArtifactValid = false;
    } else if (!fixtureMode && !/^sha256:[0-9a-f]{64}$/.test(pinned.artifactDigest)) {
      collectReason(diagnostics, R005_REASON_DISCOVERY_INVALID, "DISCOVERY_ARTIFACT_DIGEST_MALFORMED");
      discoveryArtifactValid = false;
    }
    if (
      typeof pinned.artifactSchemaVersion !== "number" ||
      !SUPPORTED_DISCOVERY_ARTIFACT_SCHEMAS.has(pinned.artifactSchemaVersion)
    ) {
      collectReason(diagnostics, R005_REASON_DISCOVERY_INVALID, "DISCOVERY_ARTIFACT_SCHEMA_UNSUPPORTED");
      discoveryArtifactValid = false;
    }
    if (!isStringArray(pinned.decisionIds)) {
      collectReason(diagnostics, R005_REASON_DISCOVERY_INVALID, "DISCOVERY_DECISION_IDS_MALFORMED");
      discoveryArtifactValid = false;
    }
    if (!isNonEmptyString(pinned.inputProjectionDigest)) {
      collectReason(diagnostics, R005_REASON_DISCOVERY_INVALID, "DISCOVERY_PROJECTION_BINDING_MISSING");
      discoveryArtifactValid = false;
    } else if (discoveryArtifactValid && pinned.inputProjectionDigest !== currentDiscoveryToken) {
      collectReason(diagnostics, R005_REASON_DISCOVERY_STALE, "DISCOVERY_INPUT_PROJECTION_CHANGED", {
        detail: "pinned discovery input projection no longer matches current inputs",
      });
    }
  }

  // 6. Recompute expected set E = D_pinned ∪ P_derived.
  const pinnedDecisionIds = isStringArray(pinned?.decisionIds) ? pinned.decisionIds : [];
  let expected: ExpectedDecisionSet;
  try {
    expected = deriveExpectedDecisionSet({ normalized, pinnedDecisionIds });
  } catch (error) {
    collectReason(diagnostics, R005_REASON_SCHEMA_UNSUPPORTED, "EXPECTED_SET_DERIVATION_FAILED", {
      detail: error instanceof Error ? error.message.slice(0, 240) : "derivation failed",
    });
    return finish();
  }
  let expectedSetToken: string;
  if (fixtureMode && baseline) {
    const baselineExpected = deriveExpectedDecisionSet({
      normalized: normalizeDecisionInputs(baseline.inputs?.normalized),
      pinnedDecisionIds: isStringArray(baseline.pinnedDiscovery?.decisionIds)
        ? baseline.pinnedDiscovery!.decisionIds as string[]
        : [],
    });
    if (expected.expectedIds.length === 0) {
      expectedSetToken = "digestRef:expected-set-empty";
    } else if (
      canonicalJson(expected.expectedIds) === canonicalJson(baselineExpected.expectedIds) &&
      typeof baseline.ledger?.expectedSetDigest === "string"
    ) {
      expectedSetToken = baseline.ledger.expectedSetDigest;
    } else {
      expectedSetToken = tokenForChanged("expected-set", expected.expectedIds);
    }
  } else {
    expectedSetToken = expected.expectedSetDigest;
  }
  const expectedIdsSet = new Set(expected.expectedIds);

  // 7. Validate ledger decision records + duplicate identity.
  const decisions = ledger.decisions as LedgerDecisionDoc[];
  const groupResolutions = ledger.conflictGroupResolutions as ConflictGroupResolutionDoc[];
  const ledgerById = new Map<string, LedgerDecisionDoc>();
  const seenPaths = new Set<string>();
  let decisionShapeValid = true;
  for (let i = 0; i < decisions.length; i++) {
    const decision = decisions[i];
    if (!isRecord(decision)) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "DECISION_RECORD_MALFORMED", {
        detail: `ledger.decisions[${i}] is not an object`,
      });
      decisionShapeValid = false;
      continue;
    }
    if (
      !isNonEmptyString(decision.decisionId) ||
      !isNonEmptyString(decision.path) ||
      typeof decision.origin !== "string" ||
      typeof decision.assumptionClass !== "string" ||
      !(decision.conflictGroup === null || typeof decision.conflictGroup === "string") ||
      !(decision.evidenceRef === null || decision.evidenceRef === undefined || typeof decision.evidenceRef === "string") ||
      typeof decision.storedBlockingFlag !== "boolean" ||
      !(decision.resolution === null || isRecord(decision.resolution))
    ) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "DECISION_RECORD_FIELDS_INVALID", {
        decisionIds: isNonEmptyString(decision.decisionId) ? [decision.decisionId] : undefined,
        detail: `ledger.decisions[${i}] has malformed identity/provenance fields`,
      });
      decisionShapeValid = false;
      continue;
    }
    if (ledgerById.has(decision.decisionId)) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "DUPLICATE_DECISION_ID", {
        decisionIds: [decision.decisionId],
        paths: [decision.path],
      });
    } else {
      ledgerById.set(decision.decisionId, decision);
    }
    if (seenPaths.has(decision.path)) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "DUPLICATE_DECISION_PATH", {
        decisionIds: [decision.decisionId],
        paths: [decision.path],
      });
    }
    seenPaths.add(decision.path);
  }
  if (!decisionShapeValid) {
    return finish();
  }

  // Duplicate conflict-group resolution declarations are an integrity failure.
  const groupById = new Map<string, ConflictGroupResolutionDoc>();
  for (const group of groupResolutions) {
    if (!isRecord(group) || !isNonEmptyString(group.groupId)) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "CONFLICT_GROUP_RECORD_MALFORMED");
      continue;
    }
    if (groupById.has(group.groupId)) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "DUPLICATE_CONFLICT_GROUP_RECORD", {
        detail: group.groupId,
      });
    } else {
      groupById.set(group.groupId, group);
    }
  }

  // 8. Representation agreement between row ledger and snapshot.
  if (
    ledger.expectedSetDigest !== snapshot.expectedSetDigest ||
    ledger.schemaVersion !== snapshot.schemaVersion ||
    snapshot.decisionCount !== decisions.length
  ) {
    collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "LEDGER_SNAPSHOT_HEADER_DISAGREEMENT");
  }
  if (
    canonicalJson(decisions) !== canonicalJson(snapshot.decisions) ||
    canonicalJson(groupResolutions) !== canonicalJson(snapshot.conflictGroupResolutions)
  ) {
    collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "LEDGER_SNAPSHOT_ROWS_DISAGREEMENT");
  }

  // 9. Origin/evidence validation and stored-blocking semantics.
  interface DecisionClassification {
    originInvalid: boolean;
    blockingRequired: boolean;
    storedBlocker: boolean;
    integrityCode?: string;
  }
  const classificationById = new Map<string, DecisionClassification>();
  const evidenceMap = isRecord(document.customerStatedEvidence)
    ? document.customerStatedEvidence
    : {};
  const pinnedArtifactDigest =
    typeof pinned?.artifactDigest === "string" ? pinned.artifactDigest : null;

  function classifyDecision(decision: LedgerDecisionDoc): DecisionClassification {
    const origin = decision.origin as string;
    const path = decision.path as string;
    let originInvalid = false;
    let blockingRequired = true;
    let integrityCode: string | undefined;
    switch (origin) {
      case "customer_stated": {
        const ref = decision.evidenceRef;
        const evidence = isNonEmptyString(ref) && isRecord(evidenceMap[ref])
          ? (evidenceMap[ref] as Record<string, unknown>)
          : null;
        const quote = evidence && typeof evidence.exactQuote === "string" ? evidence.exactQuote : "";
        const quoteDigest =
          evidence && typeof evidence.quoteContentDigest === "string"
            ? evidence.quoteContentDigest
            : "";
        const quoteDigestValid = fixtureMode
          ? quoteDigest.length > 0
          : isSha256Digest(quoteDigest) && quoteDigest === quoteContentDigestFor(quote);
        const evidenceValid = Boolean(
          evidence &&
            evidence.matchesPinnedArtifact === true &&
            typeof evidence.sourceArtifactDigest === "string" &&
            pinnedArtifactDigest !== null &&
            evidence.sourceArtifactDigest === pinnedArtifactDigest &&
            quoteDigestValid &&
            quote.trim().length > 0 &&
            normalized.businessDescription.includes(quote),
        );
        if (evidenceValid) {
          blockingRequired = false;
        } else {
          originInvalid = true;
          integrityCode = "CUSTOMER_STATED_EVIDENCE_INVALID";
        }
        break;
      }
      case "platform_default": {
        if (PLATFORM_DEFAULT_ALLOWED_PATHS.has(path)) {
          blockingRequired = false;
        } else {
          originInvalid = true;
          integrityCode = "PLATFORM_DEFAULT_PATH_NOT_ALLOWED";
        }
        break;
      }
      case "inferred":
      case "baseline_derived":
      case "unresolved":
      case "legacy_unverified": {
        blockingRequired = true;
        break;
      }
      case "operator_confirmed": {
        originInvalid = true;
        blockingRequired = true;
        integrityCode = "OPERATOR_CONFIRMED_NOT_VALID_ORIGIN";
        break;
      }
      default: {
        originInvalid = true;
        blockingRequired = true;
        integrityCode = "UNKNOWN_ORIGIN";
        break;
      }
    }
    const hasResolution = isRecord(decision.resolution);
    const storedBlocker = originInvalid || (blockingRequired && !hasResolution);
    return { originInvalid, blockingRequired, storedBlocker, integrityCode };
  }

  let computedStoredBlockers = 0;
  for (const decision of ledgerById.values()) {
    const classification = classifyDecision(decision);
    classificationById.set(decision.decisionId as string, classification);
    if (classification.integrityCode) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, classification.integrityCode, {
        decisionIds: [decision.decisionId as string],
        paths: [decision.path as string],
      });
    }
    if (classification.storedBlocker) computedStoredBlockers++;
    if (decision.storedBlockingFlag !== classification.storedBlocker) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "STORED_BLOCKING_FLAG_MISMATCH", {
        decisionIds: [decision.decisionId as string],
        paths: [decision.path as string],
        detail: `stored=${String(decision.storedBlockingFlag)} computed=${String(classification.storedBlocker)}`,
      });
    }
    // Extra active records outside recomputed E are integrity failures unless
    // explicitly informational, non-blocking, resolution-free, and outside admission.
    if (!expectedIdsSet.has(decision.decisionId as string)) {
      const informational = decision.informational === true;
      const informationalOk =
        informational &&
        classification.storedBlocker === false &&
        !classification.blockingRequired &&
        decision.resolution === null;
      if (!informationalOk) {
        collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "EXTRA_ACTIVE_RECORD_OUTSIDE_E", {
          decisionIds: [decision.decisionId as string],
          paths: [decision.path as string],
        });
      }
    }
    // Deleted consequential target path with an active record fails closed.
    if (pathLooksRule(decision.path as string) && !(decision.path as string in normalized.blueprint)) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "ACTIVE_RECORD_TARGET_PATH_MISSING", {
        decisionIds: [decision.decisionId as string],
        paths: [decision.path as string],
      });
    }
  }
  if (snapshot.blockingCount !== computedStoredBlockers) {
    collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "SNAPSHOT_BLOCKING_COUNT_MISMATCH", {
      detail: `snapshot=${String(snapshot.blockingCount)} computed=${computedStoredBlockers}`,
    });
  }

  function pathLooksRule(path: string): boolean {
    return path.startsWith("spec.rules.");
  }

  // 10. Completeness: every recomputed E identity appears once in the ledger.
  const missingIds = expected.expectedIds.filter((id) => !ledgerById.has(id));
  if (missingIds.length > 0) {
    collectReason(diagnostics, R005_REASON_LEDGER_INCOMPLETE, "EXPECTED_DECISIONS_MISSING", {
      decisionIds: missingIds,
      paths: missingIds
        .map((id) => expected.decisions.find((d) => d.decisionId === id)?.path ?? "")
        .filter(Boolean),
    });
  }
  // Stored expected-set proof is checked only when membership is complete;
  // an incomplete ledger is already reported as incomplete, not double-counted.
  if (missingIds.length === 0) {
    if (ledger.expectedSetDigest !== expectedSetToken) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "EXPECTED_SET_DIGEST_MISMATCH", {
        detail: "stored expected-set digest does not match recomputed E",
      });
    }
    if (snapshot.expectedSetDigest !== expectedSetToken) {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "SNAPSHOT_EXPECTED_SET_DIGEST_MISMATCH");
    }
  }

  // 11. Freshness / dependency binding recomputation.
  const baselineById = new Map<string, LedgerDecisionDoc>();
  let baselineNormalizedForProjection: NormalizedDecisionInputs | null = null;
  if (fixtureMode && baseline) {
    baselineNormalizedForProjection = normalizeDecisionInputs(baseline.inputs?.normalized);
    const baseDecisions = Array.isArray(baseline.ledger?.decisions)
      ? (baseline.ledger!.decisions as LedgerDecisionDoc[])
      : [];
    for (const d of baseDecisions) {
      if (isNonEmptyString(d.decisionId)) baselineById.set(d.decisionId, d);
    }
  }
  for (const decision of ledgerById.values()) {
    const resolution = decision.resolution;
    if (!isRecord(resolution)) continue;
    const decisionId = decision.decisionId as string;
    const path = decision.path as string;
    const conflictGroup =
      typeof decision.conflictGroup === "string" ? decision.conflictGroup : null;
    const decisionClass = String(decision.assumptionClass ?? "");
    const currentProjection = computeDecisionDependencyProjection({
      decisionId,
      path,
      decisionClass,
      conflictGroup,
      normalized,
    });
    let dependencyFresh: boolean;
    if (fixtureMode) {
      const baselineDecision = baselineById.get(decisionId);
      if (!baselineDecision || baselineDecision.path !== path || !baselineNormalizedForProjection) {
        dependencyFresh = false;
      } else {
        const baselineProjection = computeDecisionDependencyProjection({
          decisionId,
          path,
          decisionClass,
          conflictGroup,
          normalized: baselineNormalizedForProjection,
        });
        const unchanged = currentProjection.digest === baselineProjection.digest;
        const baselineResolution = isRecord(baselineDecision.resolution)
          ? baselineDecision.resolution
          : null;
        const expectedBinding = baselineResolution?.dependencyBindingDigest;
        dependencyFresh =
          unchanged &&
          typeof expectedBinding === "string" &&
          resolution.dependencyBindingDigest === expectedBinding;
      }
    } else {
      dependencyFresh = resolution.dependencyBindingDigest === currentProjection.digest;
    }
    if (!dependencyFresh) {
      collectReason(diagnostics, R005_REASON_DEPENDENCY_STALE, "RESOLUTION_DEPENDENCY_STALE", {
        decisionIds: [decisionId],
        paths: [path],
      });
    }
  }

  // 11b. Production canonical resolution binding recomputation. Resolution
  // content, origin/evidence reference, and identity/scope must reproduce the
  // stored digests; a content edit without a digest change fails closed.
  const contentInvalidDecisionIds = new Set<string>();
  if (!fixtureMode) {
    for (const decision of ledgerById.values()) {
      const resolution = decision.resolution;
      if (!isRecord(resolution)) continue;
      const decisionId = decision.decisionId as string;
      const path = decision.path as string;
      const formatFields = [
        "resolutionContentDigest",
        "questionPresentationDigest",
        "evidencePresentedDigest",
        "dependencyBindingDigest",
      ] as const;
      if (!formatFields.every((field) => isSha256Digest(resolution[field]))) {
        collectReason(
          diagnostics,
          R005_REASON_AUTHORIZATION_INVALID,
          "RESOLUTION_DIGEST_FORMAT_INVALID",
          { decisionIds: [decisionId], paths: [path] },
        );
        contentInvalidDecisionIds.add(decisionId);
        continue;
      }
      if (typeof resolution.selected !== "string" || resolution.selected.trim().length === 0) {
        collectReason(
          diagnostics,
          R005_REASON_AUTHORIZATION_INVALID,
          "RESOLUTION_SELECTED_INVALID",
          { decisionIds: [decisionId], paths: [path] },
        );
        contentInvalidDecisionIds.add(decisionId);
        continue;
      }
      const expectedBinding = computeResolutionBindingDigests({
        decisionId,
        path,
        decisionClass: String(decision.assumptionClass ?? ""),
        conflictGroup: typeof decision.conflictGroup === "string" ? decision.conflictGroup : null,
        origin: String(decision.origin ?? ""),
        evidenceRef: typeof decision.evidenceRef === "string" ? decision.evidenceRef : null,
        selected: resolution.selected,
        explanation: typeof resolution.explanation === "string" ? resolution.explanation : null,
        question: resolution.question,
        options: resolution.options,
        evidencePresented: resolution.evidencePresented,
      });
      const mismatchedFields: string[] = [];
      if (resolution.resolutionContentDigest !== expectedBinding.resolutionContentDigest) {
        mismatchedFields.push("resolutionContentDigest");
      }
      if (resolution.questionPresentationDigest !== expectedBinding.questionPresentationDigest) {
        mismatchedFields.push("questionPresentationDigest");
      }
      if (resolution.evidencePresentedDigest !== expectedBinding.evidencePresentedDigest) {
        mismatchedFields.push("evidencePresentedDigest");
      }
      if (mismatchedFields.length > 0) {
        collectReason(
          diagnostics,
          R005_REASON_AUTHORIZATION_INVALID,
          "RESOLUTION_CONTENT_DIGEST_MISMATCH",
          { decisionIds: [decisionId], paths: [path], detail: mismatchedFields.join(",") },
        );
        contentInvalidDecisionIds.add(decisionId);
      }
    }
  }

  // 12. Conflict-group coherence.
  const membersByGroup = new Map<string, LedgerDecisionDoc[]>();
  for (const decision of ledgerById.values()) {
    if (typeof decision.conflictGroup === "string") {
      const list = membersByGroup.get(decision.conflictGroup) ?? [];
      list.push(decision);
      membersByGroup.set(decision.conflictGroup, list);
    }
  }
  for (const [groupId, members] of membersByGroup) {
    const groupResolution = groupById.get(groupId);
    const anyBlockingOrResolved = members.some(
      (member) => classificationById.get(member.decisionId as string)?.blockingRequired || isRecord(member.resolution),
    );
    if (!groupResolution) {
      if (anyBlockingOrResolved) {
        collectReason(diagnostics, R005_REASON_SET_INCONSISTENT, "CONFLICT_GROUP_RESOLUTION_MISSING", {
          decisionIds: members.map((m) => m.decisionId as string),
          paths: members.map((m) => m.path as string),
          detail: groupId,
        });
      }
      continue;
    }
    let coherent = true;
    let groupFormatValid = true;
    if (!fixtureMode) {
      groupFormatValid = Boolean(
        isStringArray(groupResolution.memberContentDigests) &&
          groupResolution.memberContentDigests.every((digest) => isSha256Digest(digest)) &&
          isSha256Digest(groupResolution.groupResolutionDigest),
      );
      if (!groupFormatValid) coherent = false;
    }
    const memberDigests: string[] = [];
    const selectedValues: string[] = [];
    for (const member of members) {
      const resolution = member.resolution;
      if (!isRecord(resolution) || typeof resolution.resolutionContentDigest !== "string" ||
          typeof resolution.selected !== "string") {
        coherent = false;
        continue;
      }
      memberDigests.push(resolution.resolutionContentDigest);
      selectedValues.push(resolution.selected);
    }
    if (coherent) {
      const groupDigests = isStringArray(groupResolution.memberContentDigests)
        ? [...groupResolution.memberContentDigests].sort()
        : null;
      const sortedMemberDigests = [...memberDigests].sort();
      const selected = typeof groupResolution.selected === "string" ? groupResolution.selected : null;
      const groupDigest = groupResolution.groupResolutionDigest;
      coherent = Boolean(
        groupDigests &&
          groupDigests.length === sortedMemberDigests.length &&
          groupDigests.every((d, i) => d === sortedMemberDigests[i]) &&
          selected !== null &&
          selectedValues.every((value) => value === selected) &&
          isNonEmptyString(groupDigest),
      );
    }
    if (!coherent) {
      collectReason(
        diagnostics,
        R005_REASON_SET_INCONSISTENT,
        groupFormatValid ? "CONFLICT_GROUP_INCOHERENT" : "CONFLICT_GROUP_DIGEST_FORMAT_INVALID",
        {
          decisionIds: members.map((m) => m.decisionId as string),
          paths: members.map((m) => m.path as string),
          detail: groupId,
        },
      );
    }
  }

  // 13. Authorization recomputation from immutable events.
  const auth = document.authorization;
  const eventsRaw = isRecord(auth) ? auth.events : undefined;
  const principals: Record<string, PrincipalDoc> =
    isRecord(auth) && isRecord(auth.principals) ? (auth.principals as Record<string, PrincipalDoc>) : {};
  if (!Array.isArray(eventsRaw)) {
    collectReason(diagnostics, R005_REASON_AUTHORIZATION_INVALID, "AUTHORIZATION_EVENTS_MALFORMED");
  }
  const rawEvents = Array.isArray(eventsRaw) ? (eventsRaw as unknown[]) : [];
  if (isRecord(auth) && auth.scopeOrganizationId !== document.organizationId) {
    collectReason(diagnostics, R005_REASON_AUTHORIZATION_INVALID, "AUTHORIZATION_SCOPE_MISMATCH");
  }
  const permittedRoles = new Set(options.permittedRoles ?? PERMITTED_AUTHORIZER_ROLES);
  const syntheticOperatorRoleAllowed = fixtureMode && document.synthetic === true;

  interface ParsedEvent {
    raw: AuthorizationEventDoc;
    eventId: string;
    action: "grant" | "revoke" | "supersede";
    coveredDecisionIds: string[];
    timestampMs: number;
    expiresAtMs: number | null;
    targetEventId: string | null;
    priorEventId: string | null;
    valid: boolean;
    affectedDecisionIds: string[];
  }
  const parsedEvents: ParsedEvent[] = [];
  const duplicateEventIds = new Set<string>();
  const seenEventIds = new Set<string>();
  const invalidDecisionIds = new Set<string>();
  const invalidEventIds = new Set<string>();

  for (let index = 0; index < rawEvents.length; index++) {
    const raw = rawEvents[index];
    if (!isRecord(raw)) {
      collectReason(diagnostics, R005_REASON_AUTHORIZATION_INVALID, "AUTHORIZATION_EVENT_MALFORMED", {
        detail: `events[${index}] is not an object`,
      });
      continue;
    }
    const event = raw as AuthorizationEventDoc;
    const affectedDecisionIds = isStringArray(event.coveredDecisionIds)
      ? [...event.coveredDecisionIds]
      : [];
    let valid = true;
    const invalidate = (code: string, detail?: string) => {
      if (valid) {
        collectReason(diagnostics, R005_REASON_AUTHORIZATION_INVALID, code, {
          decisionIds: affectedDecisionIds.length > 0 ? affectedDecisionIds : undefined,
          detail,
        });
      }
      valid = false;
    };

    const eventId = isNonEmptyString(event.eventId) ? event.eventId : "";
    if (!eventId) invalidate("EVENT_ID_MISSING");
    else if (seenEventIds.has(eventId)) {
      duplicateEventIds.add(eventId);
      invalidate("EVENT_ID_REPLAYED", eventId);
    } else seenEventIds.add(eventId);

    if (event.organizationId !== document.organizationId) {
      invalidate("EVENT_ORGANIZATION_MISMATCH");
    }
    const action = event.action;
    if (action !== "grant" && action !== "revoke" && action !== "supersede") {
      invalidate("EVENT_ACTION_INVALID");
    }
    if (!isNonEmptyString(event.channelRef)) invalidate("EVENT_CHANNEL_MISSING");
    if (!isValidRfc3339UtcMs(event.timestamp)) invalidate("EVENT_TIMESTAMP_INVALID");
    const timestampMs = isValidRfc3339UtcMs(event.timestamp) ? Date.parse(event.timestamp) : NaN;
    let expiresAtMs: number | null = null;
    if (event.expiresAt !== null && event.expiresAt !== undefined) {
      if (!isValidRfc3339UtcMs(event.expiresAt)) invalidate("EVENT_EXPIRY_INVALID");
      else expiresAtMs = Date.parse(event.expiresAt);
    }
    if (!Array.isArray(event.coveredDecisionIds) || event.coveredDecisionIds.length === 0 ||
        !event.coveredDecisionIds.every((id) => isNonEmptyString(id))) {
      invalidate("EVENT_COVERED_DECISIONS_INVALID");
    }
    const arrays: Array<[string, unknown]> = [
      ["resolutionContentDigests", event.resolutionContentDigests],
      ["dependencyBindingDigests", event.dependencyBindingDigests],
      ["questionPresentationDigests", event.questionPresentationDigests],
      ["evidencePresentedDigests", event.evidencePresentedDigests],
    ];
    for (const [name, value] of arrays) {
      if (!isStringArray(value)) {
        invalidate("EVENT_BINDING_ARRAY_INVALID", name);
      } else if (!fixtureMode && !value.every((digest) => isSha256Digest(digest))) {
        invalidate("EVENT_DIGEST_FORMAT_INVALID", name);
      }
    }
    if (
      isStringArray(event.resolutionContentDigests) &&
      isStringArray(event.dependencyBindingDigests) &&
      isStringArray(event.questionPresentationDigests) &&
      isStringArray(event.evidencePresentedDigests) &&
      Array.isArray(event.coveredDecisionIds) &&
      event.coveredDecisionIds.length > 0 &&
      (event.resolutionContentDigests.length !== event.coveredDecisionIds.length ||
        event.dependencyBindingDigests.length !== event.coveredDecisionIds.length ||
        event.questionPresentationDigests.length !== event.coveredDecisionIds.length ||
        event.evidencePresentedDigests.length !== event.coveredDecisionIds.length)
    ) {
      invalidate("EVENT_BINDING_ALIGNMENT_INVALID");
    }

    // Actor verification against the server-side principal directory.
    const actor = isRecord(event.actor) ? event.actor : null;
    if (!actor) {
      invalidate("ACTOR_MISSING");
    } else {
      if (!isNonEmptyString(actor.principalId)) invalidate("ACTOR_PRINCIPAL_MISSING");
      if (actor.kind !== "human") invalidate("ACTOR_KIND_FORBIDDEN");
      if (actor.authenticated !== true) invalidate("ACTOR_NOT_AUTHENTICATED");
      if (actor.organizationId !== document.organizationId) invalidate("ACTOR_ORGANIZATION_MISMATCH");
      if (!isNonEmptyString(actor.role)) invalidate("ACTOR_ROLE_MISSING");
      if (!isNonEmptyString(actor.permissionRef)) invalidate("ACTOR_PERMISSION_MISSING");
      if (actor.permissionRef !== "decision:authorize") invalidate("ACTOR_PERMISSION_FORBIDDEN");
      if (
        isNonEmptyString(actor.role) &&
        !permittedRoles.has(actor.role) &&
        !(syntheticOperatorRoleAllowed && actor.role === "operator")
      ) {
        invalidate("ACTOR_ROLE_FORBIDDEN");
      }
      if (isNonEmptyString(actor.principalId)) {
        const principal = principals[actor.principalId];
        if (!isRecord(principal)) {
          invalidate("ACTOR_PRINCIPAL_UNKNOWN");
        } else {
          if (principal.kind !== "human") invalidate("PRINCIPAL_KIND_FORBIDDEN");
          if (principal.revoked === true) invalidate("PRINCIPAL_REVOKED");
          if (principal.organizationId !== document.organizationId) {
            invalidate("PRINCIPAL_ORGANIZATION_MISMATCH");
          }
          if (!isStringArray(principal.roles) || !isNonEmptyString(actor.role) ||
              !principal.roles.includes(actor.role)) {
            invalidate("PRINCIPAL_ROLE_MISMATCH");
          }
          if (!isStringArray(principal.permissions) ||
              !isNonEmptyString(actor.permissionRef) ||
              !principal.permissions.includes(actor.permissionRef)) {
            invalidate("PRINCIPAL_PERMISSION_MISSING");
          }
        }
      }
    }

    const targetEventId =
      typeof event.targetEventId === "string" && event.targetEventId.length > 0
        ? event.targetEventId
        : null;
    const priorEventId =
      typeof event.priorEventId === "string" && event.priorEventId.length > 0
        ? event.priorEventId
        : null;
    if (action === "revoke" || action === "supersede") {
      if (!targetEventId && !priorEventId) invalidate("REVOCATION_TARGET_MISSING");
    }
    if (event.conflictGroupId !== null && event.conflictGroupId !== undefined &&
        typeof event.conflictGroupId !== "string") {
      invalidate("EVENT_CONFLICT_GROUP_MALFORMED");
    }
    if (event.groupResolutionDigest !== null && event.groupResolutionDigest !== undefined) {
      if (typeof event.groupResolutionDigest !== "string") {
        invalidate("EVENT_GROUP_DIGEST_MALFORMED");
      } else if (!fixtureMode) {
        if (!isSha256Digest(event.groupResolutionDigest)) {
          invalidate("EVENT_GROUP_DIGEST_FORMAT_INVALID");
        } else if (
          typeof event.conflictGroupId !== "string" ||
          event.conflictGroupId.length === 0
        ) {
          invalidate("EVENT_GROUP_DIGEST_WITHOUT_CONFLICT_GROUP");
        }
      }
    }

    // Exact binding against current ledger decision content.
    if (
      Array.isArray(event.coveredDecisionIds) &&
      isStringArray(event.resolutionContentDigests) &&
      isStringArray(event.dependencyBindingDigests) &&
      isStringArray(event.questionPresentationDigests) &&
      isStringArray(event.evidencePresentedDigests) &&
      event.resolutionContentDigests.length === event.coveredDecisionIds.length &&
      event.dependencyBindingDigests.length === event.coveredDecisionIds.length &&
      event.questionPresentationDigests.length === event.coveredDecisionIds.length &&
      event.evidencePresentedDigests.length === event.coveredDecisionIds.length
    ) {
      for (let i = 0; i < event.coveredDecisionIds.length; i++) {
        const decisionId = event.coveredDecisionIds[i];
        if (!isNonEmptyString(decisionId)) continue;
        const decision = ledgerById.get(decisionId);
        if (!decision) {
          invalidate("EVENT_COVERS_UNKNOWN_DECISION", decisionId);
          continue;
        }
        const resolution = isRecord(decision.resolution) ? decision.resolution : null;
        if (!resolution) {
          invalidate("EVENT_BINDING_MISSING_RESOLUTION", decisionId);
          continue;
        }
        const matches = Boolean(
          event.resolutionContentDigests[i] === resolution.resolutionContentDigest &&
            event.dependencyBindingDigests[i] === resolution.dependencyBindingDigest &&
            event.questionPresentationDigests[i] === resolution.questionPresentationDigest &&
            event.evidencePresentedDigests[i] === resolution.evidencePresentedDigest,
        );
        if (!matches) {
          invalidate("EVENT_BINDING_MISMATCH", decisionId);
        }
        const eventGroup = typeof event.conflictGroupId === "string" ? event.conflictGroupId : null;
        const decisionGroup = typeof decision.conflictGroup === "string" ? decision.conflictGroup : null;
        if (eventGroup !== null && eventGroup !== decisionGroup) {
          invalidate("EVENT_CONFLICT_GROUP_MISMATCH", decisionId);
        }
        if (eventGroup !== null && typeof event.groupResolutionDigest === "string") {
          const group = groupById.get(eventGroup);
          if (group && group.groupResolutionDigest !== event.groupResolutionDigest) {
            invalidate("EVENT_GROUP_RESOLUTION_DIGEST_MISMATCH", decisionId);
          }
        }
      }
    }

    const parsed: ParsedEvent = {
      raw: event,
      eventId,
      action: action === "grant" || action === "revoke" || action === "supersede" ? action : "grant",
      coveredDecisionIds: affectedDecisionIds,
      timestampMs,
      expiresAtMs,
      targetEventId,
      priorEventId,
      valid,
      affectedDecisionIds,
    };
    parsedEvents.push(parsed);
    if (!valid) {
      invalidEventIds.add(eventId || `events[${index}]`);
      for (const decisionId of affectedDecisionIds) invalidDecisionIds.add(decisionId);
    }
  }

  // Validate event ordering and revocation target references.
  const eventById = new Map<string, ParsedEvent>();
  for (const parsed of parsedEvents) {
    if (parsed.eventId) eventById.set(parsed.eventId, parsed);
  }
  for (const parsed of parsedEvents) {
    if (!parsed.valid) continue;
    if (parsed.action === "revoke" || parsed.action === "supersede") {
      const targetId = parsed.targetEventId ?? parsed.priorEventId;
      const target = targetId ? eventById.get(targetId) : undefined;
      if (!target) {
        parsed.valid = false;
        collectReason(diagnostics, R005_REASON_AUTHORIZATION_INVALID, "REVOCATION_TARGET_UNKNOWN", {
          decisionIds: parsed.coveredDecisionIds,
        });
        for (const id of parsed.affectedDecisionIds) invalidDecisionIds.add(id);
      } else if (parsed.timestampMs < target.timestampMs) {
        parsed.valid = false;
        collectReason(diagnostics, R005_REASON_AUTHORIZATION_INVALID, "REVOCATION_PRECEDES_GRANT", {
          decisionIds: parsed.coveredDecisionIds,
        });
        for (const id of parsed.affectedDecisionIds) invalidDecisionIds.add(id);
      }
    }
  }

  // Effective grants: active exact-binding grant/supersede not removed by later
  // revocation/supersede and not expired at evaluationTime.
  const removedEventIds = new Set<string>();
  for (const parsed of parsedEvents) {
    if (!parsed.valid) continue;
    if (parsed.action === "revoke" || parsed.action === "supersede") {
      if (parsed.targetEventId) removedEventIds.add(parsed.targetEventId);
      if (parsed.priorEventId) removedEventIds.add(parsed.priorEventId);
    }
  }
  const evaluationTimeMs = Date.parse(evaluationTime);
  const activeGrantByDecision = new Map<string, ParsedEvent[]>();
  for (const parsed of parsedEvents) {
    if (!parsed.valid) continue;
    if (parsed.action !== "grant") continue;
    if (removedEventIds.has(parsed.eventId)) continue;
    if (parsed.expiresAtMs !== null && parsed.expiresAtMs <= evaluationTimeMs) continue;
    for (const decisionId of parsed.coveredDecisionIds) {
      const list = activeGrantByDecision.get(decisionId) ?? [];
      list.push(parsed);
      activeGrantByDecision.set(decisionId, list);
    }
  }
  // Supersede events with exact current binding act as replacement grants and
  // also remove their target event (already in removedEventIds).
  for (const parsed of parsedEvents) {
    if (!parsed.valid || parsed.action !== "supersede") continue;
    if (removedEventIds.has(parsed.eventId)) continue;
    if (parsed.expiresAtMs !== null && parsed.expiresAtMs <= evaluationTimeMs) continue;
    for (const decisionId of parsed.coveredDecisionIds) {
      const list = activeGrantByDecision.get(decisionId) ?? [];
      list.push(parsed);
      activeGrantByDecision.set(decisionId, list);
    }
  }

  for (const [decisionId, decision] of ledgerById) {
    const classification = classificationById.get(decisionId)!;
    if (!classification.blockingRequired) continue;
    if (invalidDecisionIds.has(decisionId) || contentInvalidDecisionIds.has(decisionId)) {
      // Malformed/forbidden/replayed/wrong-binding events and content-digest
      // mismatches yield INVALID, not also REQUIRED for the same decision.
      continue;
    }
    if (invalidEventIds.size > 0 && parsedEvents.some((p) => !p.valid && p.coveredDecisionIds.length === 0)) {
      // Global malformed event already reported INVALID.
    }
    const hasResolution = isRecord(decision.resolution);
    const activeGrants = activeGrantByDecision.get(decisionId) ?? [];
    if (!hasResolution || activeGrants.length === 0) {
      collectReason(diagnostics, R005_REASON_AUTHORIZATION_REQUIRED, "EFFECTIVE_GRANT_MISSING", {
        decisionIds: [decisionId],
        paths: [decision.path as string],
      });
    }
  }

  // 14. Stored verification proof is evidence: a verified_complete claim that
  // conflicts with recomputation is ledger integrity failure.
  const proof = ledger.storedVerificationProof;
  if (proof !== null && proof !== undefined) {
    if (proof !== "verified_complete") {
      collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "STORED_PROOF_MALFORMED");
    } else {
      const failed =
        diagnostics.length > 0 ||
        missingIds.length > 0 ||
        invalidDecisionIds.size > 0 ||
        expected.expectedIds.length > 0 &&
          [...ledgerById.keys()].some((id) => !expectedIdsSet.has(id));
      if (failed) {
        collectReason(diagnostics, R005_REASON_LEDGER_INTEGRITY, "STORED_PROOF_MISMATCH", {
          detail: "stored verified_complete proof contradicts recomputation",
        });
      }
    }
  }

  return finish();
}

export interface EffectiveGrantState {
  decisionId: string;
  authorized: boolean;
  effectiveGrantEventIds: string[];
  reasonClass: R005ReasonClass | null;
}

/**
 * Recompute effective authorization state per decision from immutable events.
 * Pure helper used by M3/M5 and admission checkpoint digests.
 */
export function computeEffectiveAuthorizationDigest(
  document: DecisionStateDocument,
  options: VerifyDecisionStateOptions = {},
): string {
  const result = verifyDecisionState(document, options);
  const state = {
    organizationId: document.organizationId ?? null,
    versions: document.versions ?? null,
    policyManifestDigest: policyManifestPinDigest(),
    authorizationReasonClasses: result.reasonClasses.filter(
      (r) =>
        r === R005_REASON_AUTHORIZATION_INVALID || r === R005_REASON_AUTHORIZATION_REQUIRED,
    ),
    diagnostics: result.diagnostics
      .filter(
        (d) =>
          d.reasonClass === R005_REASON_AUTHORIZATION_INVALID ||
          d.reasonClass === R005_REASON_AUTHORIZATION_REQUIRED,
      )
      .map((d) => ({
        reasonClass: d.reasonClass,
        code: d.code,
        decisionIds: d.decisionIds ?? [],
      })),
  };
  return digestCanonicalJson(state);
}

/** Convenience digest wrapper for production SHA-256 formatting tests. */
export function sha256DigestOfJson(value: unknown): string {
  return formatSha256Digest(sha256HexUtf8(canonicalJson(value)));
}
