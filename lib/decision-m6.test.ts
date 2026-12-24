import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, getDb, runMigrations } from "./db";
import { createOrganization } from "./orgs";
import { compileDiscoveredBlueprint } from "./app-spec-contract";
import { saveBriefRevision } from "./customization-brief";
import { normalizeProvenance } from "./app-spec-contract";
import { saveSpecProvenance } from "./spec-provenance-store";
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
import {
  classifyRevisionDecisionState,
  getOperatorRevisionDiagnostic,
  listDecisionBacklog,
} from "./decision-remediation";
import {
  listShadowDiagnostics,
  runShadowDiagnostic,
} from "./decision-shadow";
import {
  activateStagedEnforcement,
  assessActivationReadiness,
  getOperatorBacklogVisibility,
  isContractBoundarySatisfiedForOrg,
  listActivationIterationAudit,
  prepareActivationTransition,
  REQUIRED_ENTRY_POINT_COVERAGE,
} from "./decision-activation-readiness";
import {
  getEnforcementPhase,
  rollbackEnforcement,
  setEnforcementPhase,
} from "./decision-activation";
import { runProductionCarryForwardHarness } from "./production-carry-forward-harness";

const DB = join(tmpdir(), `veyra-m6-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-m6-data-${process.pid}`);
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
    name: `M6 Org ${counter}`,
    slug: `m6-org-${counter}`,
    businessType: "services",
    tokenBudget: 500000,
  });
}

function minimalBlueprint() {
  return compileDiscoveredBlueprint({
    spec: {
      specVersion: 1 as const,
      app: { name: "M6 App", tagline: "M6", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "items",
          name: "Item",
          pluralName: "Items",
          titleField: "title",
          fields: [{ key: "title", label: "Title", type: "text", required: true }],
          views: [{ key: "all", name: "All", type: "table", columns: ["title"] }],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Items", entity: "items" }],
    },
    setupForm: { sections: [] },
  });
}

function currencyOnlyBlueprint() {
  return {
    spec: {
      specVersion: 1 as const,
      app: { name: "M6 App", tagline: "M6", timezone: "UTC", currency: "USD" },
      entities: [],
      rules: [],
      dashboards: [],
      navigation: [],
    },
    setupForm: { sections: [] },
  };
}

function ledgerSnapshot() {
  const db = getDb();
  const ledgers = db.prepare("SELECT ledger_digest FROM decision_ledgers ORDER BY id").all() as Array<{ ledger_digest: string }>;
  const decisions = db.prepare("SELECT COUNT(*) AS n FROM decision_ledger_decisions").get() as { n: number };
  const auth = db.prepare("SELECT COUNT(*) AS n FROM authorization_events").get() as { n: number };
  const checkpoints = db.prepare("SELECT COUNT(*) AS n FROM decision_admission_checkpoints").get() as { n: number };
  return {
    ledgerDigest: digestCanonicalJson(ledgers),
    ledgerCount: ledgers.length,
    decisions: decisions.n,
    authEvents: auth.n,
    checkpoints: checkpoints.n,
  };
}

describe("R-006 M6 — legacy remediation, shadow diagnostics, activation readiness, carry-forward harness", () => {
  test("PD-05 legacy revisions remain unverified with visible categories and operator diagnostics; no implicit upgrade or prose leak", () => {
    const org = newOrg();
    const secretProse = "CONFIDENTIAL_CUSTOMER_PROSE_12345";
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: secretProse,
      blueprint: minimalBlueprint(),
    });
    saveSpecProvenance(revision.id, org.id, normalizeProvenance(minimalBlueprint(), []));

    const classification = classifyRevisionDecisionState(revision.id);
    expect(classification.source).toBe("legacy");
    expect(classification.state).toBe("legacy_unverified");
    expect(classification.admissible).toBe(false);
    expect(classification.blocked).toBe(true);
    expect(classification.reasonClasses).toContain("R005_LEDGER_INTEGRITY");
    expect(classification.categories.map((c) => c.category)).toContain(
      "rows_missing_stable_decision_id",
    );
    expect(classification.nextAction).toMatch(/re-record|re-authorize|rediscover/i);
    expect(JSON.stringify(classification)).not.toContain(secretProse);
    expect(JSON.stringify(classification)).not.toMatch(/password|token/i);

    const missingRevision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: "unrecorded secret text",
      blueprint: minimalBlueprint(),
    });
    const missingClass = classifyRevisionDecisionState(missingRevision.id);
    expect(missingClass.reasonClasses).toContain("R005_STATE_UNRECORDED");
    expect(missingClass.categories.map((c) => c.category)).toContain("unrecorded_latest_revision");

    const backlog = listDecisionBacklog(org.id);
    expect(backlog.length).toBeGreaterThanOrEqual(2);
    expect(backlog.every((entry) => entry.blocked)).toBe(true);
    expect(JSON.stringify(backlog)).not.toContain(secretProse);
    expect(getOperatorRevisionDiagnostic(revision.id).revisionId).toBe(revision.id);

    // Legacy rows remain historical evidence untouched.
    const legacyCount = (
      getDb().prepare("SELECT COUNT(*) AS n FROM spec_decisions WHERE revision_id = ?").get(revision.id) as { n: number }
    ).n;
    expect(legacyCount).toBeGreaterThan(0);
    expect(classifyRevisionDecisionState(revision.id).source).toBe("legacy");
  });

  test("PD-05 classifies all observed legacy categories including explicit empty JSON, operator_confirmed, and blocking disagreement", () => {
    const org = newOrg();
    const rev = saveBriefRevision({
      organizationId: org.id,
      businessDescription: "categories",
      blueprint: minimalBlueprint(),
    });
    // Explicit provenance_json with zero rows.
    getDb()
      .prepare(
        "UPDATE customization_brief_revisions SET provenance_json = ?, contract_version = 2 WHERE id = ?",
      )
      .run(JSON.stringify({ version: 1, decisions: [] }), rev.id);
    const empty = classifyRevisionDecisionState(rev.id);
    expect(empty.categories.map((c) => c.category)).toContain("json_present_zero_rows");
    expect(empty.reasonClasses).toContain("R005_LEDGER_INCOMPLETE");

    // Legacy operator_confirmed origin with caller resolver strings.
    const rev2 = saveBriefRevision({
      organizationId: org.id,
      businessDescription: "operator confirmed",
      blueprint: minimalBlueprint(),
    });
    getDb()
      .prepare(
        `INSERT INTO spec_decisions
          (revision_id, organization_id, path, origin, assumption_class, evidence, question,
           blocking, decision_id, resolved_by, resolved_at)
         VALUES (?, ?, 'spec.app.currency', 'operator_confirmed', 'currency', NULL, NULL, 0, NULL, 'operator', '2026-12-24T00:00:00.000Z')`,
      )
      .run(rev2.id, org.id);
    getDb()
      .prepare("UPDATE customization_brief_revisions SET provenance_json = ?, contract_version = 2 WHERE id = ?")
      .run(JSON.stringify({ version: 1, decisions: [] }), rev2.id);
    const legacy = classifyRevisionDecisionState(rev2.id);
    expect(legacy.categories.map((c) => c.category)).toEqual(
      expect.arrayContaining([
        "rows_missing_stable_decision_id",
        "legacy_operator_confirmed",
      ]),
    );
    expect(legacy.reasonClasses).toContain("R005_AUTHORIZATION_REQUIRED");

    // Stored metadata missing actor/timestamp/evidence.
    const rev3 = saveBriefRevision({
      organizationId: org.id,
      businessDescription: "missing metadata",
      blueprint: minimalBlueprint(),
    });
    getDb()
      .prepare(
        `INSERT INTO spec_decisions
          (revision_id, organization_id, path, origin, assumption_class, evidence, question,
           blocking, decision_id, resolved_by, resolved_at)
         VALUES (?, ?, 'spec.app.timezone', 'customer_stated', 'timezone', NULL, NULL, 0, 'dec_timezone', NULL, NULL)`,
      )
      .run(rev3.id, org.id);
    getDb()
      .prepare("UPDATE customization_brief_revisions SET provenance_json = ?, contract_version = 2 WHERE id = ?")
      .run(JSON.stringify({ version: 1, decisions: [] }), rev3.id);
    const missingMetadata = classifyRevisionDecisionState(rev3.id);
    expect(missingMetadata.categories.map((c) => c.category)).toContain(
      "missing_actor_or_timestamp_or_evidence",
    );
  });

  test("PD-06 shadow diagnostics record telemetry only and never write verified state or mutate decisions/auth/checkpoints", async () => {
    const org = newOrg();
    await registerOperatorUser({
      organizationId: org.id,
      email: "m6-owner@example.com",
      password: "m6 password",
    });
    const login = await authenticateOperator({
      organizationId: org.id,
      email: "m6-owner@example.com",
      password: "m6 password",
    });
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: "shadow business",
      blueprint: currencyOnlyBlueprint(),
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
    const input: SaveDecisionLedgerInput = {
      organizationId: org.id,
      revisionId: revision.id,
      inputManifest: {
        ...manifestBase,
        digest: canonicalInputManifestDigest(manifestBase, normalized),
      },
      normalizedInputs: normalized,
      discoveryArtifact: {
        artifactDigest: digestCanonicalJson({ artifact: "shadow", projection: projection.digest }),
        artifactSchemaVersion: 2,
        inputProjectionDigest: projection.digest,
        decisionIds: [],
      },
      decisions: [decision, timezoneDecision],
    };
    saveDecisionLedger(input);
    recordAuthorizationEventForSession(login!.sessionToken, {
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
    setEnforcementPhase({
      organizationId: org.id,
      entryPoint: "shadow-entry",
      phase: "shadow",
      sessionToken: login!.sessionToken,
    });
    const before = ledgerSnapshot();
    const shadow = runShadowDiagnostic({
      organizationId: org.id,
      revisionId: revision.id,
      entryPoint: "shadow-entry",
    });
    expect(shadow.wouldWriteVerifiedComplete).toBe(false);
    expect(shadow.mutatedDecisionState).toBe(false);
    expect(shadow.startedGeneration).toBe(false);
    expect(shadow.diagnostic.verdict).toBe("admit");
    expect(shadow.diagnostic.admissionWouldSucceed).toBe(true);
    expect(ledgerSnapshot()).toEqual(before);
    // No verified_complete persisted anywhere in telemetry row.
    const raw = getDb()
      .prepare("SELECT * FROM decision_shadow_diagnostics WHERE id = ?")
      .get(shadow.diagnostic.id) as Record<string, unknown>;
    expect(JSON.stringify(raw)).not.toContain("verified_complete");
    expect(listShadowDiagnostics(org.id)).toHaveLength(1);
    // Attempt to mutate append-only shadow table fails.
    expect(() =>
      getDb().prepare("UPDATE decision_shadow_diagnostics SET verdict = 'refuse' WHERE id = ?").run(shadow.diagnostic.id),
    ).toThrow(/append-only/);
  });

  test("PD-06 staged activation requires shadow first, explicit coverage, records events, and rollback stops new admissions without marking legacy verified", async () => {
    const org = newOrg();
    await registerOperatorUser({
      organizationId: org.id,
      email: "activation-owner@example.com",
      password: "activation password",
    });
    const login = await authenticateOperator({
      organizationId: org.id,
      email: "activation-owner@example.com",
      password: "activation password",
    });
    const legacyRevision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: "rollback legacy",
      blueprint: minimalBlueprint(),
    });
    expect(getEnforcementPhase(org.id, "generateInitialVersion")).toBe("inactive");
    expect(isContractBoundarySatisfiedForOrg(org.id)).toBe(false);
    const initial = assessActivationReadiness(org.id);
    expect(initial.activated).toBe(false);
    expect(initial.contractBoundarySatisfied).toBe(false);
    expect(initial.shadowPhaseObserved).toBe(false);
    expect(initial.reasons.join(" ")).toMatch(/no explicit activation event/);

    // F-07: activation requires authenticated owner session and recorded
    // shadow diagnostics; a shadow scope label alone is not observation.
    setEnforcementPhase({
      organizationId: org.id,
      entryPoint: "runIterationAsync",
      phase: "shadow",
      sessionToken: login!.sessionToken,
    });
    expect(assessActivationReadiness(org.id).shadowPhaseObserved).toBe(false);
    expect(() =>
      setEnforcementPhase({
        organizationId: org.id,
        entryPoint: "generateInitialVersion",
        phase: "enforce",
        sessionToken: login!.sessionToken,
      }),
    ).toThrow(/requires recorded shadow diagnostics/);
    expect(() =>
      setEnforcementPhase({
        organizationId: org.id,
        entryPoint: "generateInitialVersion",
        phase: "enforce",
        sessionToken: "forged-token",
      }),
    ).toThrow(/R005_AUTHORIZATION_INVALID/);
    expect(() =>
      setEnforcementPhase({
        organizationId: org.id,
        entryPoint: "generateInitialVersion",
        phase: "enforce",
      } as never),
    ).toThrow(/authenticated operator session is required/);
    expect(getEnforcementPhase(org.id, "generateInitialVersion")).toBe("inactive");

    // Staged activation without shadow diagnostics fails closed.
    expect(() =>
      activateStagedEnforcement({
        organizationId: org.id,
        entryPoints: ["generateInitialVersion"],
        sessionToken: login!.sessionToken,
      }),
    ).toThrow(/shadow diagnostics/);

    // Shadow observed per entry point, then staged activation of explicit coverage.
    const shadow = runShadowDiagnostic({
      organizationId: org.id,
      revisionId: legacyRevision.id,
      entryPoint: "generateInitialVersion",
    });
    expect(shadow.diagnostic.verdict).toBe("refuse");
    expect(shadow.diagnostic.reasonClasses).toContain("R005_STATE_UNRECORDED");
    runShadowDiagnostic({
      organizationId: org.id,
      revisionId: legacyRevision.id,
      entryPoint: "startIteration",
    });
    expect(() =>
      activateStagedEnforcement({
        organizationId: org.id,
        entryPoints: ["generateInitialVersion", "startIteration"],
        sessionToken: "forged-token",
      }),
    ).toThrow(/R005_AUTHORIZATION_INVALID/);
    expect(getEnforcementPhase(org.id, "generateInitialVersion")).toBe("inactive");
    activateStagedEnforcement({
      organizationId: org.id,
      entryPoints: ["generateInitialVersion", "startIteration"],
      sessionToken: login!.sessionToken,
    });
    expect(getEnforcementPhase(org.id, "generateInitialVersion")).toBe("enforce");
    expect(getEnforcementPhase(org.id, "startIteration")).toBe("enforce");
    expect(getEnforcementPhase(org.id, "runPipeline")).toBe("inactive");
    const partial = assessActivationReadiness(org.id);
    expect(partial.activated).toBe(true);
    expect(partial.contractBoundarySatisfied).toBe(false);
    expect(partial.missingEntryPoints.length).toBeGreaterThan(0);
    expect(partial.shadowPhaseObserved).toBe(true);

    // Rollback stops new admissions and never marks legacy revision verified.
    rollbackEnforcement(org.id, "generateInitialVersion", login!.sessionToken, "rollback test");
    expect(getEnforcementPhase(org.id, "generateInitialVersion")).toBe("rolled_back");
    const afterRollback = classifyRevisionDecisionState(legacyRevision.id);
    expect(afterRollback.admissible).toBe(false);
    expect(afterRollback.state).not.toBe("verified_complete");
    const visibility = getOperatorBacklogVisibility(org.id);
    expect(visibility.rolledBackEntryPoints).toContain("generateInitialVersion");
    expect(visibility.blockedRevisions.length).toBeGreaterThan(0);
    expect(JSON.stringify(visibility)).not.toContain("rollback legacy");
  });

  test("PD-06 activation transition pauses in-flight iterations with audit visibility and no grandfathering", async () => {
    const org = newOrg();
    await registerOperatorUser({
      organizationId: org.id,
      email: "transition-owner@example.com",
      password: "transition password",
    });
    const login = await authenticateOperator({
      organizationId: org.id,
      email: "transition-owner@example.com",
      password: "transition password",
    });
    const db = getDb();
    const running = db
      .prepare(
        "INSERT INTO customization_iterations (organization_id, status, phase, attempt) VALUES (?, 'running', 'plan', 0) RETURNING id",
      )
      .get(org.id) as { id: number };
    const paused = db
      .prepare(
        "INSERT INTO customization_iterations (organization_id, status, phase, attempt) VALUES (?, 'paused', 'review', 1) RETURNING id",
      )
      .get(org.id) as { id: number };
    const escalated = db
      .prepare(
        "INSERT INTO customization_iterations (organization_id, status, phase, attempt) VALUES (?, 'escalated', 'review', 2) RETURNING id",
      )
      .get(org.id) as { id: number };
    expect(() => prepareActivationTransition(org.id, "forged-token")).toThrow(
      /R005_AUTHORIZATION_INVALID/,
    );
    const transition = prepareActivationTransition(org.id, login!.sessionToken);
    expect(transition.grandfatheredIterations).toBe(0);
    expect(transition.inFlightIterations.map((i) => i.iterationId)).toEqual([
      running.id,
      paused.id,
      escalated.id,
    ]);
    expect(
      transition.inFlightIterations.every((i) => i.grantCheckpointReusable === false),
    ).toBe(true);
    expect(
      (db.prepare("SELECT status FROM customization_iterations WHERE id = ?").get(running.id) as { status: string }).status,
    ).toBe("paused");
    const audit = listActivationIterationAudit(org.id);
    expect(audit).toHaveLength(3);
    expect(audit.find((a) => a.iterationId === running.id)?.action).toBe(
      "paused_for_activation",
    );
    expect(audit.every((a) => a.action !== "grandfathered")).toBe(true);
    expect(REQUIRED_ENTRY_POINT_COVERAGE.length).toBeGreaterThanOrEqual(11);
  });

  test("faithful production carry-forward harness invokes real action and reports not_evaluated without Next request context", async () => {
    const org = newOrg();
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: "harness business",
      blueprint: minimalBlueprint(),
    });
    const result = await runProductionCarryForwardHarness({
      organizationId: org.id,
      slug: org.slug,
      action: "saveBlueprint",
      formData: {
        blueprintJson: JSON.stringify(minimalBlueprint()),
        businessDescription: "harness business updated",
        visualDirection: "",
      },
    });
    expect(result.harnessVersion).toBe("r006-pcf-harness-1");
    expect(result.before.revisionCount).toBeGreaterThanOrEqual(1);
    expect(result.evidenceStatus).toBe("not_evaluated");
    expect(result.classification).toBe("next_request_context_missing");
    expect(result.productionCarryForwardBehavior).toBe("not_evaluated");
    // Harness never claims legacy revision became canonical verified.
    const classified = classifyRevisionDecisionState(revision.id);
    expect(classified.admissible).toBe(false);
    expect(result.before.canonicalLedgerCount).toBe(0);
    expect(result.after.canonicalLedgerCount).toBeGreaterThanOrEqual(0);
  });

  test("carry-forward harness never reports conformant from an action failure without a new revision", async () => {
    const org = newOrg();
    saveBriefRevision({
      organizationId: org.id,
      businessDescription: "harness failure business",
      blueprint: minimalBlueprint(),
    });
    const result = await runProductionCarryForwardHarness({
      organizationId: org.id,
      slug: org.slug,
      action: "saveBlueprint",
      formData: { blueprintJson: JSON.stringify(minimalBlueprint()) },
      invokeWithRequestContext: async () => {
        throw new Error("validation failed: description required");
      },
    });
    expect(result.evidenceStatus).toBe("not_evaluated");
    expect(result.classification).toBe("action_failed_no_state_change");
    expect(result.productionCarryForwardBehavior).toBe("not_evaluated");
    expect(result.before.revisionCount).toBe(result.after.revisionCount);
  });
});
