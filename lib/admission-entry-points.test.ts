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
import { loadAdmissionStateDocumentForOrganization } from "./admission-state-loader";
import {
  admitAndClaimOperation,
  guardCheckpoint,
} from "./admission-checkpoint";
import {
  guardIterationModelTurn,
} from "./admission-barrier";
import {
  rollbackEnforcement,
  setEnforcementPhase,
} from "./decision-activation";
import { generateInitialVersion } from "../worker/generate";
import { startIteration } from "../worker/iterations";
import { resumeIteration, retryEscalated, overrideEscalation, runPipeline } from "../worker/pipeline";
import { approveVersion } from "../worker/release";
import { promoteCandidate } from "../worker/publish";
import { rollbackProduction } from "../worker/release";

const DB = join(tmpdir(), `veyra-admission-entry-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-admission-entry-data-${process.pid}`);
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
    name: `Entry Org ${counter}`,
    slug: `entry-org-${counter}`,
    businessType: "services",
    tokenBudget: 500000,
  });
}

function minimalBlueprint() {
  return {
    spec: {
      specVersion: 1 as const,
      app: { name: "Entry App", tagline: "Entry", timezone: "UTC", currency: "USD" },
      entities: [],
      rules: [],
      dashboards: [],
      navigation: [],
    },
    setupForm: { sections: [] },
  };
}

const ownerTokens = new Map<number, string>();
let ownerSeq = 0;
async function ownerTokenFor(orgId: number): Promise<string> {
  const existing = ownerTokens.get(orgId);
  if (existing) return existing;
  ownerSeq++;
  const email = `entry-owner-${orgId}-${ownerSeq}@example.com`;
  await registerOperatorUser({
    organizationId: orgId,
    email,
    password: "entry owner password",
  });
  const login = await authenticateOperator({
    organizationId: orgId,
    email,
    password: "entry owner password",
  });
  if (!login) throw new Error("entry owner login failed");
  ownerTokens.set(orgId, login.sessionToken);
  return login.sessionToken;
}

async function enableEntryPoint(
  orgId: number,
  entryPoint: string,
  phase: "enforce" | "shadow" | "inactive" | "rolled_back" = "enforce",
): Promise<string> {
  const token = await ownerTokenFor(orgId);
  if (phase === "enforce") {
    runShadowDiagnostic({ organizationId: orgId, entryPoint });
  }
  setEnforcementPhase({
    organizationId: orgId,
    entryPoint,
    phase,
    sessionToken: token,
  });
  return token;
}

function snapshotCounts() {
  const db = getDb();
  const count = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    jobs: count("jobs"),
    iterations: count("customization_iterations"),
    iterationFeedback: count("iteration_feedback"),
    feedback: count("feedback_items"),
    stages: count("iteration_stages"),
    versions: count("preview_versions"),
    approvals: count("customer_approvals"),
    tokens: (db.prepare("SELECT COALESCE(SUM(tokens_reserved), 0) AS n FROM customization_sessions").get() as { n: number }).n,
    checkpoints: count("decision_admission_checkpoints"),
    transitions: count("decision_admission_transitions"),
  };
}

function seedFeedbackForOrg(org: { id: number; slug: string }): number {
  const db = getDb();
  const env = db
    .prepare(
      "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, 'preview', 'preview.test') RETURNING id",
    )
    .get(org.id) as { id: number };
  const version = db
    .prepare(
      "INSERT INTO preview_versions (environment_id, commit_sha) VALUES (?, ?) RETURNING id",
    )
    .get(env.id, "a".repeat(40)) as { id: number };
  const fb = db
    .prepare(
      "INSERT INTO feedback_items (organization_id, preview_version_id, message, status) VALUES (?, ?, 'change color', 'pending') RETURNING id",
    )
    .get(org.id, version.id) as { id: number };
  return fb.id;
}

function normalizedCurrency(): NormalizedDecisionInputs {
  return {
    businessDescription: "Sells coffee. Times are UTC.",
    visualDirection: "",
    profile: { businessName: "Entry Roaster", businessType: "services", tagline: "Beans" },
    blueprint: { "spec.app.currency": "USD" },
  };
}

describe("R-006 M5 — entry-point barriers (ENFORCE-1/2, PERSIST-5)", () => {
  test("generateInitialVersion refuses before job creation/provisioning/model calls, leaving state untouched", async () => {
    const org = newOrg();
    await enableEntryPoint(org.id, "generateInitialVersion");
    const before = snapshotCounts();
    let provisionCalls = 0;
    let agentCalls = 0;
    await expect(
      generateInitialVersion(org.slug, {
        provisionOrg: async () => {
          provisionCalls++;
          throw new Error("provision must not run");
        },
        agent: async () => {
          agentCalls++;
          throw new Error("model must not be called");
        },
      } as never),
    ).rejects.toThrow(/admission barrier refused \(generateInitialVersion/);
    expect(provisionCalls).toBe(0);
    expect(agentCalls).toBe(0);
    expect(snapshotCounts()).toEqual(before);
  });

  test("startIteration rolls back iteration claim and touches no token budget on refusal", async () => {
    const org = newOrg();
    const feedbackId = seedFeedbackForOrg(org);
    await enableEntryPoint(org.id, "startIteration");
    const before = snapshotCounts();
    let modelCalls = 0;
    await expect(
      startIteration(org.slug, [feedbackId], {
        pipeline: {
          agent: async () => {
            modelCalls++;
            throw new Error("model must not run");
          },
        },
      } as never),
    ).rejects.toThrow(/admission barrier refused \(startIteration/);
    expect(modelCalls).toBe(0);
    expect(snapshotCounts()).toEqual(before);
  });

  test("runPipeline, resume, retry, and override entry points refuse with zero state/model changes", async () => {
    const org = newOrg();
    const db = getDb();
    const iteration = db
      .prepare(
        "INSERT INTO customization_iterations (organization_id, status, phase, attempt) VALUES (?, 'running', NULL, 0) RETURNING id",
      )
      .get(org.id) as { id: number };
    await enableEntryPoint(org.id, "runPipeline");
    const beforeRun = snapshotCounts();
    let modelCalls = 0;
    await expect(
      runPipeline({
        iterationId: iteration.id,
        slug: org.slug,
        kind: "iteration",
        feedbackIds: [],
        profile: undefined,
        brief: null,
        deps: {
          agent: async () => {
            modelCalls++;
            throw new Error("model must not run");
          },
        },
      } as never),
    ).rejects.toThrow(/admission barrier refused \(runPipeline/);
    expect(modelCalls).toBe(0);
    expect(snapshotCounts()).toEqual(beforeRun);

    // Resume entry point (paused iteration).
    const paused = db
      .prepare(
        "INSERT INTO customization_iterations (organization_id, status, phase, attempt) VALUES (?, 'paused', 'plan', 0) RETURNING id",
      )
      .get(org.id) as { id: number };
    await enableEntryPoint(org.id, "resumeIteration");
    const beforeResume = snapshotCounts();
    await expect(resumeIteration(paused.id)).rejects.toThrow(/admission barrier refused \(resumeIteration/);
    expect(
      (db.prepare("SELECT status FROM customization_iterations WHERE id = ?").get(paused.id) as { status: string }).status,
    ).toBe("paused");
    expect(snapshotCounts()).toEqual(beforeResume);

    // Retry escalated entry point.
    const escalated = db
      .prepare(
        "INSERT INTO customization_iterations (organization_id, status, phase, attempt) VALUES (?, 'escalated', 'review', 1) RETURNING id",
      )
      .get(org.id) as { id: number };
    await enableEntryPoint(org.id, "retryEscalated");
    const beforeRetry = snapshotCounts();
    await expect(retryEscalated(escalated.id)).rejects.toThrow(/admission barrier refused \(retryEscalated/);
    expect(
      (db.prepare("SELECT status FROM customization_iterations WHERE id = ?").get(escalated.id) as { status: string }).status,
    ).toBe("escalated");
    expect(snapshotCounts()).toEqual(beforeRetry);

    // Override escalation entry point preserves actor/reason validation but
    // refuses before writing stage artifacts/state.
    await enableEntryPoint(org.id, "overrideEscalation");
    const beforeOverride = snapshotCounts();
    await expect(
      overrideEscalation(escalated.id, "operator@example.com", "Short reason over ten chars"),
    ).rejects.toThrow(/admission barrier refused \(overrideEscalation/);
    expect(snapshotCounts()).toEqual(beforeOverride);

    // Rollback configuration also stops new admissions for an enforced scope.
    rollbackEnforcement(org.id, "runPipeline", await ownerTokenFor(org.id));
    await expect(
      runPipeline({
        iterationId: iteration.id,
        slug: org.slug,
        kind: "iteration",
        feedbackIds: [],
        profile: undefined,
        brief: null,
        deps: {},
      } as never),
    ).rejects.toThrow(/ENFORCEMENT_ROLLED_BACK/);
  });

  test("promotion and release entry points refuse before approvals/release side effects", async () => {
    const org = newOrg();
    const db = getDb();
    const env = db
      .prepare(
        "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, 'preview', 'preview.test') RETURNING id",
      )
      .get(org.id) as { id: number };
    const version = db
      .prepare(
        "INSERT INTO preview_versions (environment_id, commit_sha, artifact_digest) VALUES (?, ?, ?) RETURNING id",
      )
      .get(env.id, "b".repeat(40), digestCanonicalJson({ artifact: "release" })) as { id: number };

    await enableEntryPoint(org.id, "approveVersion");
    const before = snapshotCounts();
    await expect(approveVersion(version.id)).rejects.toThrow(/admission barrier refused \(approveVersion/);
    expect(snapshotCounts()).toEqual(before);

    await enableEntryPoint(org.id, "promoteCandidate");
    await expect(promoteCandidate(version.id)).rejects.toThrow(/admission barrier refused \(promoteCandidate/);
    expect(snapshotCounts()).toEqual(before);

    await enableEntryPoint(org.id, "rollbackProduction");
    await expect(rollbackProduction(org.slug)).rejects.toThrow(/admission barrier refused \(rollbackProduction/);
    expect(snapshotCounts()).toEqual(before);
  });

  test("per-turn model guard requires an active checkpoint when enforcement is active and stops after revocation", async () => {
    const org = newOrg();
    await registerOperatorUser({
      organizationId: org.id,
      email: "turn-owner@example.com",
      password: "turn password",
    });
    const login = await authenticateOperator({
      organizationId: org.id,
      email: "turn-owner@example.com",
      password: "turn password",
    });
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: "Turn guard business",
      blueprint: minimalBlueprint(),
    });
    const normalized = deriveNormalizedDecisionInputsFromRevision(revision.id);
    const dep = computeDecisionDependencyProjection({
      decisionId: "dec_currency",
      path: "spec.app.currency",
      decisionClass: "currency",
      normalized,
    }).digest;
    const binding = computeResolutionBindingDigests({
      decisionId: "dec_currency",
      path: "spec.app.currency",
      decisionClass: "currency",
      conflictGroup: null,
      origin: "inferred",
      evidenceRef: null,
      selected: "USD",
      explanation: null,
      question: null,
      options: null,
      evidencePresented: null,
    });
    const resolution = {
      selected: "USD",
      resolutionContentDigest: binding.resolutionContentDigest,
      questionPresentationDigest: binding.questionPresentationDigest,
      evidencePresentedDigest: binding.evidencePresentedDigest,
      dependencyBindingDigest: dep,
    };
    const decision: CanonicalDecisionInput = {
      decisionId: "dec_currency",
      path: "spec.app.currency",
      origin: "inferred",
      assumptionClass: "currency",
      conflictGroup: null,
      evidenceRef: null,
      storedBlockingFlag: false,
      resolution,
    };
    const timezoneDep = computeDecisionDependencyProjection({
      decisionId: "dec_timezone",
      path: "spec.app.timezone",
      decisionClass: "timezone",
      normalized,
    }).digest;
    const timezoneBinding = computeResolutionBindingDigests({
      decisionId: "dec_timezone",
      path: "spec.app.timezone",
      decisionClass: "timezone",
      conflictGroup: null,
      origin: "inferred",
      evidenceRef: null,
      selected: "UTC",
      explanation: null,
      question: null,
      options: null,
      evidencePresented: null,
    });
    const timezoneResolution = {
      selected: "UTC",
      resolutionContentDigest: timezoneBinding.resolutionContentDigest,
      questionPresentationDigest: timezoneBinding.questionPresentationDigest,
      evidencePresentedDigest: timezoneBinding.evidencePresentedDigest,
      dependencyBindingDigest: timezoneDep,
    };
    const timezoneDecision: CanonicalDecisionInput = {
      decisionId: "dec_timezone",
      path: "spec.app.timezone",
      origin: "inferred",
      assumptionClass: "timezone",
      conflictGroup: null,
      evidenceRef: null,
      storedBlockingFlag: false,
      resolution: timezoneResolution,
    };
    const projection = computeDiscoveryInputProjection(normalized, PD02_DEFAULT_POLICY);
    const manifestBase = {
      discoveryInputProjectionDigest: projection.digest,
      excludedFieldPolicy: {
        policyVersion: PD02_DEFAULT_POLICY.policyVersion,
        excludedFields: [],
      },
    };
    const ledgerInput: SaveDecisionLedgerInput = {
      organizationId: org.id,
      revisionId: revision.id,
      inputManifest: {
        ...manifestBase,
        digest: canonicalInputManifestDigest(manifestBase, normalized),
      },
      normalizedInputs: normalized,
      discoveryArtifact: {
        artifactDigest: digestCanonicalJson({ artifact: "turn", projection: projection.digest }),
        artifactSchemaVersion: 2,
        inputProjectionDigest: projection.digest,
        decisionIds: [],
      },
      decisions: [decision, timezoneDecision],
    };
    saveDecisionLedger(ledgerInput);
    const grant = recordAuthorizationEventForSession(login!.sessionToken, {
      action: "grant",
      coveredDecisionIds: ["dec_currency", "dec_timezone"],
      resolutionContentDigests: [
        resolution.resolutionContentDigest,
        timezoneResolution.resolutionContentDigest,
      ],
      dependencyBindingDigests: [
        resolution.dependencyBindingDigest,
        timezoneResolution.dependencyBindingDigest,
      ],
      questionPresentationDigests: [
        resolution.questionPresentationDigest,
        timezoneResolution.questionPresentationDigest,
      ],
      evidencePresentedDigests: [
        resolution.evidencePresentedDigest,
        timezoneResolution.evidencePresentedDigest,
      ],
    });

    const iteration = getDb()
      .prepare(
        "INSERT INTO customization_iterations (organization_id, status, phase, attempt) VALUES (?, 'running', 'implement', 0) RETURNING id",
      )
      .get(org.id) as { id: number };
    const load = () => loadAdmissionStateDocumentForOrganization(org.id);

    // Inactive scopes keep legacy behavior (no checkpoint required).
    expect(
      guardIterationModelTurn({ organizationId: org.id, iterationId: iteration.id }).checked,
    ).toBe(false);

    await enableEntryPoint(org.id, "generateInitialVersion");
    // Partial enforcement of only the generation entry point activates the
    // per-turn guard for all generation-affecting work (F-08).
    const noCheckpoint = guardIterationModelTurn({
      organizationId: org.id,
      iterationId: iteration.id,
    });
    expect(noCheckpoint.checked).toBe(true);
    expect(noCheckpoint.allowed).toBe(false);
    expect(noCheckpoint.blockingCode).toBe("NO_ACTIVE_ITERATION_CHECKPOINT");

    const claimed = admitAndClaimOperation({
      organizationId: org.id,
      entryPoint: "generateInitialVersion",
      operationKind: "generate",
      iterationId: null,
      loadStateDocument: load,
    });
    expect(claimed.admitted).toBe(true);
    // Guard falls back to the claimed initial-generation checkpoint when no
    // iteration-specific checkpoint exists for this iteration.
    const allowedTurn = guardIterationModelTurn({
      organizationId: org.id,
      iterationId: iteration.id,
    });
    expect(allowedTurn.allowed).toBe(true);
    expect(allowedTurn.checkpoint?.checkpointId).toBe(claimed.checkpoint!.checkpointId);

    // Rollback stops new admissions but already-admitted turns stay guarded
    // (revocation still propagates at guards instead of silently disabling them).
    rollbackEnforcement(org.id, "generateInitialVersion", await ownerTokenFor(org.id));
    const rolledBackTurn = guardIterationModelTurn({
      organizationId: org.id,
      iterationId: iteration.id,
    });
    expect(rolledBackTurn.checked).toBe(true);
    expect(rolledBackTurn.allowed).toBe(true);

    // Revocation between turns refuses the next model turn.
    recordAuthorizationEventForSession(login!.sessionToken, {
      action: "revoke",
      coveredDecisionIds: ["dec_currency"],
      resolutionContentDigests: [resolution.resolutionContentDigest],
      dependencyBindingDigests: [resolution.dependencyBindingDigest],
      questionPresentationDigests: [resolution.questionPresentationDigest],
      evidencePresentedDigests: [resolution.evidencePresentedDigest],
      targetEventId: grant.eventId,
    });
    const refusedTurn = guardIterationModelTurn({
      organizationId: org.id,
      iterationId: iteration.id,
    });
    expect(refusedTurn.allowed).toBe(false);
    expect(refusedTurn.primaryReason).toBe("R005_AUTHORIZATION_REQUIRED");
    const guard = guardCheckpoint({
      checkpointId: claimed.checkpoint!.checkpointId,
      organizationId: org.id,
      entryPoint: "generateInitialVersion",
      loadStateDocument: load,
    });
    expect(guard.allowed).toBe(false);
  });
});
