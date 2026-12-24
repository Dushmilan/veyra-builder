import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, getDb, runMigrations } from "./db";
import { createOrganization } from "./orgs";
import { compileDiscoveredBlueprint } from "./app-spec-contract";
import { saveBriefRevision } from "./customization-brief";
import { digestCanonicalJson } from "./decision-state-primitives";
import {
  PD02_DEFAULT_POLICY,
  canonicalInputManifestDigest,
  computeDecisionDependencyProjection,
  computeDiscoveryInputProjection,
  computeResolutionBindingDigests,
  type NormalizedDecisionInputs,
} from "./decision-state-model";
import {
  authenticateOperator,
  registerOperatorUser,
} from "./operator-auth";
import {
  buildAuthorizationDocumentForOrg,
  recordAuthorizationEventForSession,
} from "./decision-authorization";
import {
  deriveNormalizedDecisionInputsFromRevision,
  saveDecisionLedger,
  type CanonicalDecisionInput,
  type SaveDecisionLedgerInput,
} from "./decision-ledger-store";
import { runShadowDiagnostic } from "./decision-shadow";
import {
  loadAdmissionStateDocumentForOrganization,
} from "./admission-state-loader";
import {
  admitAndClaimOperation,
  admitPromotionOrRelease,
  consumeCheckpoint,
  getAdmissionCheckpoint,
  guardCheckpoint,
  latestAdmittedLineageCheckpoint,
  listAdmissionCheckpoints,
  listAdmissionTransitions,
  recordSetupCommit,
  revokeCheckpoint,
  versionManifestDigestFor,
  withGuardedTurn,
} from "./admission-checkpoint";
import {
  enforceEntryPointAdmission,
  enforcePromotionOrReleaseAdmission,
  guardedTurnForOperation,
} from "./admission-barrier";
import {
  getEnforcementPhase,
  rollbackEnforcement,
  setEnforcementPhase,
} from "./decision-activation";
import {
  activateStagedEnforcement,
  prepareActivationTransition,
} from "./decision-activation-readiness";

const DB = join(tmpdir(), `veyra-admission-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-admission-data-${process.pid}`);
process.env.BUILDER_DB_PATH = DB;
process.env.BUILDER_DATA_DIR = DATA;

beforeAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
  runMigrations();
});

afterAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
});

let counter = 0;
function newOrg() {
  counter++;
  return createOrganization({
    name: `Admission Org ${counter}`,
    slug: `admission-org-${counter}`,
    businessType: "services",
    tokenBudget: 500000,
  });
}

function minimalBlueprint() {
  return {
    spec: {
      specVersion: 1 as const,
      app: { name: "Admission App", tagline: "Admission", timezone: "UTC", currency: "USD" },
      entities: [],
      rules: [],
      dashboards: [],
      navigation: [],
    },
    setupForm: { sections: [] },
  };
}

function makeRevision(orgId: number) {
  return saveBriefRevision({
    organizationId: orgId,
    businessDescription: "Admission test business",
    blueprint: minimalBlueprint(),
  });
}

function ledgerInput(
  orgId: number,
  revisionId: number,
  normalized: NormalizedDecisionInputs,
  decisions: CanonicalDecisionInput[],
): SaveDecisionLedgerInput {
  const projection = computeDiscoveryInputProjection(normalized, PD02_DEFAULT_POLICY);
  const manifestBase = {
    discoveryInputProjectionDigest: projection.digest,
    excludedFieldPolicy: {
      policyVersion: PD02_DEFAULT_POLICY.policyVersion,
      excludedFields: [],
    },
  };
  return {
    organizationId: orgId,
    revisionId,
    inputManifest: {
      ...manifestBase,
      digest: canonicalInputManifestDigest(manifestBase, normalized),
    },
    normalizedInputs: normalized,
    discoveryArtifact: {
      artifactDigest: digestCanonicalJson({ artifact: "admission", projection: projection.digest }),
      artifactSchemaVersion: 2,
      inputProjectionDigest: projection.digest,
      decisionIds: [],
    },
    decisions,
  };
}

function decisionFor(
  normalized: NormalizedDecisionInputs,
  decisionId: string,
  path: string,
  decisionClass: string,
  selected: string,
): CanonicalDecisionInput {
  const dep = computeDecisionDependencyProjection({
    decisionId,
    path,
    decisionClass,
    normalized,
  }).digest;
  const binding = computeResolutionBindingDigests({
    decisionId,
    path,
    decisionClass,
    conflictGroup: null,
    origin: "inferred",
    evidenceRef: null,
    selected,
    explanation: null,
    question: null,
    options: null,
    evidencePresented: null,
  });
  return {
    decisionId,
    path,
    origin: "inferred",
    assumptionClass: decisionClass,
    conflictGroup: null,
    evidenceRef: null,
    storedBlockingFlag: false,
    resolution: {
      selected,
      resolutionContentDigest: binding.resolutionContentDigest,
      questionPresentationDigest: binding.questionPresentationDigest,
      evidencePresentedDigest: binding.evidencePresentedDigest,
      dependencyBindingDigest: dep,
    },
  };
}

function currencyDecision(normalized: NormalizedDecisionInputs): CanonicalDecisionInput {
  return decisionFor(normalized, "dec_currency", "spec.app.currency", "currency", "USD");
}

function timezoneDecision(normalized: NormalizedDecisionInputs): CanonicalDecisionInput {
  return decisionFor(normalized, "dec_timezone", "spec.app.timezone", "timezone", "UTC");
}

function grantCovering(decisions: CanonicalDecisionInput[]) {
  return {
    action: "grant" as const,
    coveredDecisionIds: decisions.map((decision) => decision.decisionId),
    resolutionContentDigests: decisions.map((decision) => decision.resolution!.resolutionContentDigest),
    dependencyBindingDigests: decisions.map((decision) => decision.resolution!.dependencyBindingDigest),
    questionPresentationDigests: decisions.map((decision) => decision.resolution!.questionPresentationDigest),
    evidencePresentedDigests: decisions.map((decision) => decision.resolution!.evidencePresentedDigest),
  };
}

async function setupAdmittedOrg(emailPrefix: string) {
  const org = newOrg();
  await registerOperatorUser({
    organizationId: org.id,
    email: `${emailPrefix}@example.com`,
    password: "admission password",
  });
  const login = await authenticateOperator({
    organizationId: org.id,
    email: `${emailPrefix}@example.com`,
    password: "admission password",
  });
  const revision = makeRevision(org.id);
  const normalized = deriveNormalizedDecisionInputsFromRevision(revision.id);
  const decisions = [currencyDecision(normalized), timezoneDecision(normalized)];
  saveDecisionLedger(ledgerInput(org.id, revision.id, normalized, decisions));
  const grant = recordAuthorizationEventForSession(
    login!.sessionToken,
    grantCovering(decisions),
  );
  return {
    org,
    login: login!,
    revision,
    normalized,
    decision: decisions[0],
    decisions,
    grant,
  };
}

describe("R-006 M5 — admission checkpoint, input freeze, and barriers", () => {
  test("checkpoint claim requires verification and refusal writes nothing or claims nothing", async () => {
    const { org, login } = await setupAdmittedOrg("claim");
    const db = getDb();
    const beforeCounts = () => ({
      checkpoints: (db.prepare("SELECT COUNT(*) AS n FROM decision_admission_checkpoints").get() as { n: number }).n,
      transitions: (db.prepare("SELECT COUNT(*) AS n FROM decision_admission_transitions").get() as { n: number }).n,
    });

    // Inactive scope preserves legacy behavior and claims nothing.
    const inactive = enforceEntryPointAdmission({
      organizationId: org.id,
      entryPoint: "test:inactive",
      operationKind: "generate",
    });
    expect(inactive.enforced).toBe(false);
    expect(inactive.proceed).toBe(true);
    expect(getEnforcementPhase(org.id, "test:inactive")).toBe("inactive");
    expect(beforeCounts()).toEqual({ checkpoints: 0, transitions: 0 });

    // Enforced scope with valid state admits and claims atomically with onClaim.
    runShadowDiagnostic({ organizationId: org.id, entryPoint: "test:enforce" });
    setEnforcementPhase({
      organizationId: org.id,
      entryPoint: "test:enforce",
      phase: "enforce",
      sessionToken: login.sessionToken,
    });
    let claimedCalls = 0;
    const admitted = enforceEntryPointAdmission({
      organizationId: org.id,
      entryPoint: "test:enforce",
      operationKind: "generate",
      iterationId: 101,
      onClaim: () => {
        claimedCalls++;
      },
    });
    expect(admitted.enforced).toBe(true);
    expect(admitted.admitted).toBe(true);
    expect(admitted.proceed).toBe(true);
    expect(admitted.checkpoint?.iterationId).toBe(101);
    expect(admitted.checkpoint?.status).toBe("claimed");
    expect(claimedCalls).toBe(1);
    expect(beforeCounts().checkpoints).toBe(1);

    // Double active claim for the same operation key refuses without side effects.
    const conflict = enforceEntryPointAdmission({
      organizationId: org.id,
      entryPoint: "test:enforce",
      operationKind: "generate",
      iterationId: 101,
      onClaim: () => {
        claimedCalls++;
      },
    });
    expect(conflict.proceed).toBe(false);
    expect(conflict.blockingCode).toBe("ACTIVE_CHECKPOINT_EXISTS");
    expect(claimedCalls).toBe(1);
    expect(beforeCounts().checkpoints).toBe(1);

    // Shadow and rolled_back block new admissions without writing state.
    setEnforcementPhase({
      organizationId: org.id,
      entryPoint: "test:shadow",
      phase: "shadow",
      sessionToken: login.sessionToken,
    });
    const shadow = enforceEntryPointAdmission({
      organizationId: org.id,
      entryPoint: "test:shadow",
      operationKind: "generate",
      iterationId: 102,
    });
    expect(shadow.proceed).toBe(false);
    expect(shadow.phase).toBe("shadow");
    expect(shadow.blockingCode).toBe("SHADOW_DIAGNOSTIC_ONLY");
    expect(shadow.checkpoint).toBeNull();

    runShadowDiagnostic({ organizationId: org.id, entryPoint: "test:rollback" });
    setEnforcementPhase({
      organizationId: org.id,
      entryPoint: "test:rollback",
      phase: "enforce",
      sessionToken: login.sessionToken,
    });
    rollbackEnforcement(org.id, "test:rollback", login.sessionToken);
    const rolledBack = enforceEntryPointAdmission({
      organizationId: org.id,
      entryPoint: "test:rollback",
      operationKind: "generate",
      iterationId: 103,
    });
    expect(rolledBack.proceed).toBe(false);
    expect(rolledBack.phase).toBe("rolled_back");
    expect(rolledBack.blockingCode).toBe("ENFORCEMENT_ROLLED_BACK");
    expect(beforeCounts().checkpoints).toBe(1);
  });

  test("invalid decision state refuses admission with zero writes and zero onClaim calls", async () => {
    const { org, login, decision, grant } = await setupAdmittedOrg("invalid");
    recordAuthorizationEventForSession(login.sessionToken, {
      action: "revoke",
      coveredDecisionIds: ["dec_currency"],
      resolutionContentDigests: [decision.resolution!.resolutionContentDigest],
      dependencyBindingDigests: [decision.resolution!.dependencyBindingDigest],
      questionPresentationDigests: [decision.resolution!.questionPresentationDigest],
      evidencePresentedDigests: [decision.resolution!.evidencePresentedDigest],
      targetEventId: grant.eventId,
    });
    runShadowDiagnostic({ organizationId: org.id, entryPoint: "test:invalid" });
    setEnforcementPhase({
      organizationId: org.id,
      entryPoint: "test:invalid",
      phase: "enforce",
      sessionToken: login.sessionToken,
    });
    const db = getDb();
    const before = (db.prepare("SELECT COUNT(*) AS n FROM decision_admission_checkpoints").get() as { n: number }).n;
    let claimedCalls = 0;
    const outcome = enforceEntryPointAdmission({
      organizationId: org.id,
      entryPoint: "test:invalid",
      operationKind: "generate",
      iterationId: 201,
      onClaim: () => {
        claimedCalls++;
      },
    });
    expect(outcome.proceed).toBe(false);
    expect(outcome.admitted).toBe(false);
    expect(outcome.primaryReason).toBe("R005_AUTHORIZATION_REQUIRED");
    expect(outcome.checkpoint).toBeNull();
    expect(claimedCalls).toBe(0);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM decision_admission_checkpoints").get() as { n: number }).n,
    ).toBe(before);
  });

  test("frozen manifest, ledger, and authorization drift refuse at guard; guarded turns never call the model", async () => {
    const { org, login, decision, decisions, grant } = await setupAdmittedOrg("guard");
    const load = () => loadAdmissionStateDocumentForOrganization(org.id);
    const admitted = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "test:guard",
      operationKind: "pipeline",
      iterationId: 301,
      loadStateDocument: load,
    });
    expect(admitted.admitted).toBe(true);
    const checkpointId = admitted.checkpoint!.checkpointId;

    // Guard passes on unchanged state.
    const ok = guardCheckpoint({
      checkpointId,
      organizationId: org.id,
      entryPoint: "test:guard",
      operationKind: "pipeline",
      iterationId: 301,
      loadStateDocument: load,
    });
    expect(ok.allowed).toBe(true);

    // Manifest drift: input manifest changed after checkpoint.
    const driftedDoc = load();
    (driftedDoc.inputManifest as Record<string, unknown>).digest = digestCanonicalJson({ drifted: true });
    const turnResult = withGuardedTurn(
      {
        checkpointId,
        organizationId: org.id,
        entryPoint: "test:guard",
        operationKind: "pipeline",
        iterationId: 301,
        loadStateDocument: () => driftedDoc,
      },
      () => {
        throw new Error("model turn must not run");
      },
    );
    expect(turnResult.allowed).toBe(false);
    expect(turnResult.result).toBeNull();
    expect(turnResult.refusal?.primaryReason).toBe("R005_INPUT_CHANGED");
    expect(turnResult.refusal?.blockingCode).toContain("MANIFEST_DRIFT");

    // Authorization revocation between turns stops at the next guard.
    let modelCalls = 0;
    const firstTurn = guardedTurnForOperation(
      {
        checkpointId,
        organizationId: org.id,
        entryPoint: "test:guard",
        operationKind: "pipeline",
        iterationId: 301,
        loadStateDocument: load,
      },
      () => {
        modelCalls++;
        return "turn-1";
      },
    );
    expect(firstTurn.allowed).toBe(true);
    expect(firstTurn.result).toBe("turn-1");
    expect(modelCalls).toBe(1);

    recordAuthorizationEventForSession(login.sessionToken, {
      action: "revoke",
      coveredDecisionIds: ["dec_currency"],
      resolutionContentDigests: [decision.resolution!.resolutionContentDigest],
      dependencyBindingDigests: [decision.resolution!.dependencyBindingDigest],
      questionPresentationDigests: [decision.resolution!.questionPresentationDigest],
      evidencePresentedDigests: [decision.resolution!.evidencePresentedDigest],
      targetEventId: grant.eventId,
    });
    const secondTurn = guardedTurnForOperation(
      {
        checkpointId,
        organizationId: org.id,
        entryPoint: "test:guard",
        operationKind: "pipeline",
        iterationId: 301,
        loadStateDocument: load,
      },
      () => {
        modelCalls++;
        return "turn-2";
      },
    );
    expect(secondTurn.allowed).toBe(false);
    expect(secondTurn.result).toBeNull();
    expect(secondTurn.refusal?.primaryReason).toBe("R005_AUTHORIZATION_REQUIRED");
    expect(secondTurn.refusal?.blockingCode).toBe("AUTHORIZATION_STATE_DRIFT");
    expect(modelCalls).toBe(1);

    // Revoke checkpoint, consume once; consumed/revoked checkpoints refuse later turns.
    const consumed = consumeCheckpoint(checkpointId);
    expect(consumed.status).toBe("consumed");
    expect(() => consumeCheckpoint(checkpointId)).toThrow(/already consumed/);
    expect(
      guardCheckpoint({
        checkpointId,
        organizationId: org.id,
        entryPoint: "test:guard",
        loadStateDocument: load,
      }).allowed,
    ).toBe(false);
    const other = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "test:guard",
      operationKind: "pipeline",
      iterationId: 302,
      loadStateDocument: load,
    });
    expect(other.admitted).toBe(false); // grant was revoked above

    // Fresh grant then checkpoint revoke propagation.
    recordAuthorizationEventForSession(login.sessionToken, {
      ...grantCovering(decisions),
      targetEventId: null,
    });
    const third = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "test:guard",
      operationKind: "pipeline",
      iterationId: 302,
      loadStateDocument: load,
    });
    expect(third.admitted).toBe(true);
    revokeCheckpoint(third.checkpoint!.checkpointId, "R005_AUTHORIZATION_REQUIRED");
    const afterRevoke = guardCheckpoint({
      checkpointId: third.checkpoint!.checkpointId,
      organizationId: org.id,
      entryPoint: "test:guard",
      loadStateDocument: load,
    });
    expect(afterRevoke.allowed).toBe(false);
    expect(afterRevoke.primaryReason).toBe("R005_AUTHORIZATION_REQUIRED");
  });

  test("parallel setup materialization digest and commit SHA are bound in the checkpoint manifest", async () => {
    const { org } = await setupAdmittedOrg("setup");
    const load = () => loadAdmissionStateDocumentForOrganization(org.id);
    const materializationDigest = digestCanonicalJson({ files: ["seed.ts", "app-spec.json"] });
    const admitted = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "test:parallel",
      operationKind: "pipeline",
      iterationId: 401,
      loadStateDocument: load,
      setupMaterializationDigest: materializationDigest,
    });
    expect(admitted.admitted).toBe(true);
    const checkpointId = admitted.checkpoint!.checkpointId;
    expect(admitted.checkpoint!.setupMaterializationDigest).toBe(materializationDigest);

    const beforeFork = guardCheckpoint({
      checkpointId,
      organizationId: org.id,
      entryPoint: "test:parallel",
      loadStateDocument: load,
      setupMaterializationDigest: materializationDigest,
      requireSetupCommit: true,
    });
    expect(beforeFork.allowed).toBe(false);
    if (beforeFork.allowed) throw new Error("expected refusal");
    expect(beforeFork.blockingCode).toBe("SETUP_COMMIT_NOT_RECORDED");

    expect(() =>
      recordSetupCommit(checkpointId, {
        setupMaterializationDigest: digestCanonicalJson({ files: ["changed.ts"] }),
        setupCommitSha: "abc123",
      }),
    ).toThrow(/R005_INPUT_CHANGED/);
    const recorded = recordSetupCommit(checkpointId, {
      setupMaterializationDigest: materializationDigest,
      setupCommitSha: "abc123def",
    });
    expect(recorded.setupCommitSha).toBe("abc123def");

    const ready = guardCheckpoint({
      checkpointId,
      organizationId: org.id,
      entryPoint: "test:parallel",
      loadStateDocument: load,
      setupMaterializationDigest: materializationDigest,
      setupCommitSha: "abc123def",
      requireSetupCommit: true,
    });
    expect(ready.allowed).toBe(true);

    const commitDrift = guardCheckpoint({
      checkpointId,
      organizationId: org.id,
      entryPoint: "test:parallel",
      loadStateDocument: load,
      setupMaterializationDigest: materializationDigest,
      setupCommitSha: "different-sha",
    });
    expect(commitDrift.allowed).toBe(false);
    if (commitDrift.allowed) throw new Error("expected refusal");
    expect(commitDrift.blockingCode).toBe("SETUP_COMMIT_DRIFT");

    const contentDrift = guardCheckpoint({
      checkpointId,
      organizationId: org.id,
      entryPoint: "test:parallel",
      loadStateDocument: load,
      setupMaterializationDigest: digestCanonicalJson({ files: ["seed.ts", "extra.ts"] }),
    });
    expect(contentDrift.allowed).toBe(false);
    if (contentDrift.allowed) throw new Error("expected refusal");
    expect(contentDrift.blockingCode).toBe("SETUP_MATERIALIZATION_DRIFT");
  });

  test("promotion/release bind both original lineage checkpoint and version-specific manifest", async () => {
    const { org } = await setupAdmittedOrg("lineage");
    const load = () => loadAdmissionStateDocumentForOrganization(org.id);
    const generation = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "generateInitialVersion",
      operationKind: "generate",
      iterationId: 501,
      loadStateDocument: load,
    });
    expect(generation.admitted).toBe(true);
    const lineage = generation.checkpoint!;
    consumeCheckpoint(lineage.checkpointId);

    const missingLineage = admitPromotionOrRelease({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      loadStateDocument: load,
      lineageCheckpointId: "",
      versionManifestDigest: digestCanonicalJson({ versionId: 1 }),
    });
    expect(missingLineage.admitted).toBe(false);
    expect(missingLineage.verification.primaryReason).toBe("R005_LEDGER_INTEGRITY");

    const unknownLineage = admitPromotionOrRelease({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      loadStateDocument: load,
      lineageCheckpointId: "chk_missing",
      versionManifestDigest: digestCanonicalJson({ versionId: 1 }),
    });
    expect(unknownLineage.admitted).toBe(false);

    const missingVersionManifest = admitPromotionOrRelease({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      loadStateDocument: load,
      lineageCheckpointId: lineage.checkpointId,
      versionManifestDigest: "",
    });
    expect(missingVersionManifest.admitted).toBe(false);

    const versionManifestDigest = digestCanonicalJson({ versionId: 1, commit: "abc123" });
    const promotion = admitPromotionOrRelease({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      loadStateDocument: load,
      lineageCheckpointId: lineage.checkpointId,
      versionManifestDigest,
    });
    expect(promotion.admitted).toBe(true);
    expect(promotion.checkpoint?.manifest.lineageCheckpointId).toBe(lineage.checkpointId);
    expect(promotion.checkpoint?.manifest.lineageManifestDigest).toBe(lineage.manifestDigest);
    expect(promotion.checkpoint?.manifest.versionManifestDigest).toBe(versionManifestDigest);
    const promotionGuard = guardCheckpoint({
      checkpointId: promotion.checkpoint!.checkpointId,
      organizationId: org.id,
      entryPoint: "approveVersion",
      loadStateDocument: load,
    });
    expect(promotionGuard.allowed).toBe(true);
    expect(listAdmissionTransitions(lineage.checkpointId).map((t) => t.eventKind)).toEqual([
      "claim",
      "consume",
    ]);
    expect(listAdmissionCheckpoints(org.id).length).toBe(2);
  });

  test("wired promotion barrier enforces admitted lineage and forwards onClaim", async () => {
    const { org, login } = await setupAdmittedOrg("wired-lineage");
    const load = () => loadAdmissionStateDocumentForOrganization(org.id);
    runShadowDiagnostic({ organizationId: org.id, entryPoint: "approveVersion" });
    setEnforcementPhase({
      organizationId: org.id,
      entryPoint: "approveVersion",
      phase: "enforce",
      sessionToken: login.sessionToken,
    });
    const manifestDigest = versionManifestDigestFor({
      versionId: 1,
      commitSha: "c".repeat(40),
      artifactDigest: null,
    });

    const noLineage = enforcePromotionOrReleaseAdmission({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      attemptKey: "version-1",
      loadStateDocument: load,
      lineageCheckpointId: latestAdmittedLineageCheckpoint(org.id)?.checkpointId ?? "",
      versionManifestDigest: manifestDigest,
    });
    expect(noLineage.proceed).toBe(false);
    expect(noLineage.primaryReason).toBe("R005_LEDGER_INTEGRITY");

    const generation = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "generateInitialVersion",
      operationKind: "generate",
      iterationId: 601,
      loadStateDocument: load,
    });
    expect(generation.admitted).toBe(true);
    const lineage = latestAdmittedLineageCheckpoint(org.id);
    expect(lineage?.checkpointId).toBe(generation.checkpoint!.checkpointId);

    let claimedCalls = 0;
    const admitted = enforcePromotionOrReleaseAdmission({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      attemptKey: "version-2",
      loadStateDocument: load,
      lineageCheckpointId: lineage!.checkpointId,
      versionManifestDigest: manifestDigest,
      onClaim: () => {
        claimedCalls++;
      },
    });
    expect(admitted.proceed).toBe(true);
    expect(claimedCalls).toBe(1);
    expect(admitted.checkpoint?.manifest.lineageCheckpointId).toBe(lineage!.checkpointId);
    expect(admitted.checkpoint?.manifest.versionManifestDigest).toBe(manifestDigest);

    // Revoked lineage is not admissible for promotion.
    revokeCheckpoint(lineage!.checkpointId, "R005_INPUT_CHANGED");
    const revokedLineage = enforcePromotionOrReleaseAdmission({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      attemptKey: "version-3",
      loadStateDocument: load,
      lineageCheckpointId: lineage!.checkpointId,
      versionManifestDigest: manifestDigest,
    });
    expect(revokedLineage.proceed).toBe(false);
    expect(revokedLineage.primaryReason).toBe("R005_LEDGER_INTEGRITY");
  });

  test("F-09: activation transition requires an owner session and revokes claimed checkpoints", async () => {
    const { org, login } = await setupAdmittedOrg("activation-revoke");
    const db = getDb();
    const running = db
      .prepare(
        "INSERT INTO customization_iterations (organization_id, status, phase, attempt) VALUES (?, 'running', 'plan', 0) RETURNING id",
      )
      .get(org.id) as { id: number };
    const load = () => loadAdmissionStateDocumentForOrganization(org.id);
    const claimed = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "generateInitialVersion",
      operationKind: "generate",
      iterationId: running.id,
      loadStateDocument: load,
    });
    expect(claimed.admitted).toBe(true);
    const checkpointId = claimed.checkpoint!.checkpointId;

    // Forged session cannot run the transition and changes nothing.
    expect(() => prepareActivationTransition(org.id, "forged-token")).toThrow(
      /R005_AUTHORIZATION_INVALID/,
    );
    expect(getAdmissionCheckpoint(checkpointId)?.status).toBe("claimed");
    expect(
      (db.prepare("SELECT status FROM customization_iterations WHERE id = ?").get(running.id) as { status: string }).status,
    ).toBe("running");

    runShadowDiagnostic({ organizationId: org.id, entryPoint: "generateInitialVersion" });
    expect(() =>
      activateStagedEnforcement({
        organizationId: org.id,
        entryPoints: ["generateInitialVersion"],
        sessionToken: "forged-token",
      }),
    ).toThrow(/R005_AUTHORIZATION_INVALID/);
    expect(getEnforcementPhase(org.id, "generateInitialVersion")).toBe("inactive");

    activateStagedEnforcement({
      organizationId: org.id,
      entryPoints: ["generateInitialVersion"],
      sessionToken: login.sessionToken,
    });
    expect(getEnforcementPhase(org.id, "generateInitialVersion")).toBe("enforce");
    expect(
      (db.prepare("SELECT status FROM customization_iterations WHERE id = ?").get(running.id) as { status: string }).status,
    ).toBe("paused");
    expect(getAdmissionCheckpoint(checkpointId)?.status).toBe("revoked");

    const guard = guardCheckpoint({
      checkpointId,
      organizationId: org.id,
      entryPoint: "generateInitialVersion",
      loadStateDocument: load,
    });
    expect(guard.allowed).toBe(false);
    if (!guard.allowed) {
      expect(guard.blockingCode).toBe("CHECKPOINT_REVOKED");
    }
  });

  test("F-10: promotion refusal merges reason classes and requires bound generation lineage", async () => {
    const { org, login, decisions, grant } = await setupAdmittedOrg("lineage-bound");
    const load = () => loadAdmissionStateDocumentForOrganization(org.id);

    // Non-generation checkpoint cannot serve as lineage.
    const nonGeneration = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      iterationId: 701,
      loadStateDocument: load,
    });
    expect(nonGeneration.admitted).toBe(true);
    const nonGenerationLineage = admitPromotionOrRelease({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      attemptKey: "non-generation",
      loadStateDocument: load,
      lineageCheckpointId: nonGeneration.checkpoint!.checkpointId,
      versionManifestDigest: digestCanonicalJson({ versionId: 7 }),
    });
    expect(nonGenerationLineage.admitted).toBe(false);
    expect(nonGenerationLineage.verification.diagnostics.map((d) => d.code)).toContain(
      "MISSING_LINEAGE_CHECKPOINT",
    );

    // Ledger digest mismatch between lineage checkpoint and current ledger.
    const generationLineage = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "generateInitialVersion",
      operationKind: "generate",
      iterationId: 702,
      loadStateDocument: load,
    });
    expect(generationLineage.admitted).toBe(true);
    const lineageCheckpointId = generationLineage.checkpoint!.checkpointId;
    getDb()
      .prepare(
        "UPDATE decision_admission_checkpoints SET ledger_digest = ? WHERE checkpoint_id = ?",
      )
      .run(digestCanonicalJson({ tampered: true }), lineageCheckpointId);
    const mismatched = admitPromotionOrRelease({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      attemptKey: "ledger-digest-mismatch",
      loadStateDocument: load,
      lineageCheckpointId,
      versionManifestDigest: digestCanonicalJson({ versionId: 8 }),
    });
    expect(mismatched.admitted).toBe(false);
    expect(mismatched.verification.primaryReason).toBe("R005_LEDGER_INTEGRITY");
    expect(mismatched.verification.diagnostics.map((d) => d.code)).toContain(
      "LINEAGE_LEDGER_DIGEST_MISMATCH",
    );

    // Verification reasons are merged (precedence-ordered) into the failure.
    recordAuthorizationEventForSession(login.sessionToken, {
      action: "revoke",
      coveredDecisionIds: decisions.map((decision) => decision.decisionId),
      resolutionContentDigests: decisions.map(
        (decision) => decision.resolution!.resolutionContentDigest,
      ),
      dependencyBindingDigests: decisions.map(
        (decision) => decision.resolution!.dependencyBindingDigest,
      ),
      questionPresentationDigests: decisions.map(
        (decision) => decision.resolution!.questionPresentationDigest,
      ),
      evidencePresentedDigests: decisions.map(
        (decision) => decision.resolution!.evidencePresentedDigest,
      ),
      targetEventId: grant.eventId,
    });
    const merged = admitPromotionOrRelease({
      organizationId: org.id,
      entryPoint: "approveVersion",
      operationKind: "promotion",
      attemptKey: "merged-reasons",
      loadStateDocument: load,
      lineageCheckpointId: "",
      versionManifestDigest: digestCanonicalJson({ versionId: 9 }),
    });
    expect(merged.admitted).toBe(false);
    expect(merged.verification.primaryReason).toBe("R005_LEDGER_INTEGRITY");
    expect(merged.verification.reasonClasses).toEqual(
      expect.arrayContaining(["R005_LEDGER_INTEGRITY", "R005_AUTHORIZATION_REQUIRED"]),
    );
    expect(merged.verification.diagnostics.map((d) => d.code)).toContain(
      "MISSING_LINEAGE_CHECKPOINT",
    );
  });
});
