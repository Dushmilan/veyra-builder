import { describe, expect, test } from "vitest";
import {
  DECISION_STATE_VERSIONS,
  canonicalJson,
  digestCanonicalJson,
} from "./decision-state-primitives";
import {
  PD02_DEFAULT_POLICY,
  R005_REASON_ORDER,
  assertNoRenameAuthorizationTransfer,
  assumptionClassForDecisionPath,
  canonicalInputManifestDigest,
  computeDecisionDependencyProjection,
  computeDiscoveryInputProjection,
  computeResolutionBindingDigests,
  deriveDecisionId,
  isConsequentialPath,
  normalizeDecisionInputs,
  quoteContentDigestFor,
} from "./decision-state-model";
import {
  verifyDecisionState,
  type DecisionStateDocument,
} from "./decision-state-verifier";

/**
 * M4 clause coverage for R-005 clauses that have no direct fixture references
 * plus remaining atom gaps. PERSIST-5 / ENFORCE-1/2/3 executable barrier tests
 * live in the M5 admission test suite; they are referenced here in the
 * cross-suite clause coverage inventory.
 */

function buildProductionDocument(): DecisionStateDocument {
  const normalizedRaw = {
    businessDescription: "Caf\u00e9 wholesale roaster. All times are UTC.",
    visualDirection: "",
    profile: { businessName: "Caf\u00e9 Co", businessType: "services", tagline: "Beans" },
    blueprint: { "spec.app.currency": "USD" },
  };
  const normalized = normalizeDecisionInputs(normalizedRaw);
  const projection = computeDiscoveryInputProjection(normalized, PD02_DEFAULT_POLICY);
  const artifactDigest = digestCanonicalJson({ artifact: "production-pinned", projection: projection.digest });
  const dependencyBindingDigest = computeDecisionDependencyProjection({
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
    question: "currency",
    options: null,
    evidencePresented: "none",
  });
  const resolution = {
    selected: "USD",
    resolutionContentDigest: binding.resolutionContentDigest,
    questionPresentationDigest: binding.questionPresentationDigest,
    evidencePresentedDigest: binding.evidencePresentedDigest,
    dependencyBindingDigest,
    question: "currency",
    evidencePresented: "none",
  };
  const manifestBase = {
    discoveryInputProjectionDigest: projection.digest,
    excludedFieldPolicy: {
      policyVersion: PD02_DEFAULT_POLICY.policyVersion,
      excludedFields: [],
    },
  };
  const inputManifest = {
    ...manifestBase,
    digest: canonicalInputManifestDigest(manifestBase, normalized),
  };
  const decision = {
    decisionId: "dec_currency",
    path: "spec.app.currency",
    origin: "inferred",
    assumptionClass: "currency",
    conflictGroup: null,
    evidenceRef: null,
    storedBlockingFlag: false,
    resolution,
  };
  const snapshot = {
    schemaVersion: 1,
    decisionCount: 1,
    blockingCount: 0,
    expectedSetDigest: digestCanonicalJson({ expectedIds: ["dec_currency"] }),
    decisions: [JSON.parse(JSON.stringify(decision))],
    conflictGroupResolutions: [],
  };
  return {
    fixtureVersion: "production-clause-test",
    synthetic: false,
    organizationId: "org-42",
    evaluationTime: "2026-12-25T00:00:00.000Z",
    versions: { ...DECISION_STATE_VERSIONS, equivalencePolicyVersion: "1.0.0" },
    inputs: { normalized: normalizedRaw },
    inputManifest,
    admission: { checkpoint: null },
    pinnedDiscovery: {
      artifactPresent: true,
      artifactDigest,
      artifactSchemaVersion: 2,
      inputProjectionDigest: projection.digest,
      decisionIds: [],
    },
    ledger: {
      presence: "recorded",
      schemaVersion: 1,
      contractVersion: DECISION_STATE_VERSIONS.contract,
      normalizationVersion: DECISION_STATE_VERSIONS.normalization,
      derivationRuleSetVersion: DECISION_STATE_VERSIONS.derivationRuleSet,
      expectedSetDigest: snapshot.expectedSetDigest,
      storedVerificationProof: null,
      decisions: [decision],
      conflictGroupResolutions: [],
      snapshot,
    },
    authorization: {
      scopeOrganizationId: "org-42",
      principals: {
        "human-op": {
          kind: "human",
          organizationId: "org-42",
          roles: ["owner"],
          permissions: ["decision:authorize"],
          revoked: false,
        },
      },
      events: [
        {
          eventId: "evt_prod_grant",
          organizationId: "org-42",
          action: "grant",
          coveredDecisionIds: ["dec_currency"],
          actor: {
            principalId: "human-op",
            kind: "human",
            organizationId: "org-42",
            role: "owner",
            permissionRef: "decision:authorize",
            authenticated: true,
          },
          channelRef: "session-production-1",
          timestamp: "2026-12-24T23:00:00.000Z",
          resolutionContentDigests: [resolution.resolutionContentDigest],
          dependencyBindingDigests: [resolution.dependencyBindingDigest],
          questionPresentationDigests: [resolution.questionPresentationDigest],
          evidencePresentedDigests: [resolution.evidencePresentedDigest],
          conflictGroupId: null,
          groupResolutionDigest: null,
          priorEventId: null,
          targetEventId: null,
          expiresAt: null,
        },
      ],
    },
    customerStatedEvidence: {},
  };
}

describe("R-006 M4 — clauses without direct fixture references", () => {
  test("CANON-1/CANON-2: production verifier recomputes RFC8785/NFC/SHA-256 digests and enforces strict digest format", () => {
    const doc = buildProductionDocument();
    const admitted = verifyDecisionState(doc, { mode: "production" });
    expect(admitted.verdict).toBe("admit");
    expect(admitted.state).toBe("verified_complete");
    expect(admitted.reasonClasses).toEqual([]);

    const decision = (doc.ledger!.decisions as Array<Record<string, unknown>>)[0];
    const resolution = decision.resolution as Record<string, unknown>;
    expect(String(resolution.dependencyBindingDigest)).toMatch(/^sha256:[0-9a-f]{64}$/);

    const opaqueDigest = buildProductionDocument();
    (opaqueDigest.pinnedDiscovery as Record<string, unknown>).artifactDigest = "digestRef:opaque";
    const refusedOpaque = verifyDecisionState(opaqueDigest, { mode: "production" });
    expect(refusedOpaque.admitted).toBe(false);
    expect(refusedOpaque.reasonClasses).toContain("R005_DISCOVERY_INVALID");

    // NFC-normalized equivalent profile text produces identical canonical JSON/digest.
    const nfc = normalizeDecisionInputs({
      businessDescription: "Caf\u00e9",
      visualDirection: "",
      profile: { businessName: "A", businessType: "services", tagline: "B" },
      blueprint: {},
    });
    const nfdRaw = normalizeDecisionInputs({
      businessDescription: "Cafe\u0301",
      visualDirection: "",
      profile: { businessName: "A", businessType: "services", tagline: "B" },
      blueprint: {},
    });
    expect(canonicalJson(nfc)).toBe(canonicalJson(nfdRaw));
    expect(digestCanonicalJson(nfc)).toBe(digestCanonicalJson(nfdRaw));
  });

  test("PD-01 role boundary: production verifier permits only the organization-owner authorizer role", () => {
    const doc = buildProductionDocument();
    (doc.authorization!.principals as Record<string, Record<string, unknown>>)["human-op"].roles = ["operator"];
    const event = (doc.authorization!.events as Array<Record<string, unknown>>)[0];
    (event.actor as Record<string, unknown>).role = "operator";
    const result = verifyDecisionState(doc, { mode: "production" });
    expect(result.admitted).toBe(false);
    expect(result.reasonClasses).toContain("R005_AUTHORIZATION_INVALID");
  });

  test("ID-1: stable decision IDs are required; missing decisions fail closed as invalid/integrity", () => {
    const idA = deriveDecisionId({
      sourceKind: "derived_rule",
      canonicalPath: "spec.rules.alpha",
      decisionClass: "rule",
    });
    const idB = deriveDecisionId({
      sourceKind: "derived_rule",
      canonicalPath: "spec.rules.alpha",
      decisionClass: "rule",
    });
    expect(idA).toBe(idB);

    const doc = buildProductionDocument();
    delete ((doc.ledger!.decisions as Array<Record<string, unknown>>)[0]).decisionId;
    const result = verifyDecisionState(doc, { mode: "production" });
    expect(result.admitted).toBe(false);
    expect(result.reasonClasses).toContain("R005_LEDGER_INTEGRITY");
  });

  test("COMP-6: rename/move without versioned equivalence mapping does not transfer resolution or authorization", () => {
    expect(() =>
      assertNoRenameAuthorizationTransfer("spec.app.currency", "spec.app.currency_renamed"),
    ).toThrow(/no declared equivalence mapping/);

    const doc = buildProductionDocument();
    const blueprint = (doc.inputs!.normalized as Record<string, unknown>).blueprint as Record<string, unknown>;
    delete blueprint["spec.app.currency"];
    blueprint["spec.app.currency_renamed"] = "USD";
    // Old resolution/authorization still bind the old path; renamed target requires fresh decision.
    const result = verifyDecisionState(doc, { mode: "production" });
    expect(result.admitted).toBe(false);
    expect(result.reasonClasses).toContain("R005_DEPENDENCY_STALE");
  });

  test("FRESH-4: unbounded/global decision scope fails closed rather than using a bare path list", () => {
    const normalized = normalizeDecisionInputs({
      businessDescription: "",
      visualDirection: "",
      profile: { businessName: "", businessType: "services", tagline: "" },
      blueprint: { "spec.app.currency": "USD" },
    });
    expect(() =>
      computeDecisionDependencyProjection({
        decisionId: "dec_currency",
        path: "spec.app.currency",
        decisionClass: "currency",
        normalized,
        scope: "global",
      }),
    ).toThrow(/unbounded\/global/);
  });

  test("REASON-2: reason classes are stable API values ordered by precedence; diagnostics are structured", () => {
    expect([...R005_REASON_ORDER]).toEqual([
      "R005_INPUT_CHANGED",
      "R005_SCHEMA_UNSUPPORTED",
      "R005_STATE_UNRECORDED",
      "R005_DISCOVERY_INVALID",
      "R005_LEDGER_INTEGRITY",
      "R005_LEDGER_INCOMPLETE",
      "R005_SET_INCONSISTENT",
      "R005_DISCOVERY_STALE",
      "R005_DEPENDENCY_STALE",
      "R005_AUTHORIZATION_INVALID",
      "R005_AUTHORIZATION_REQUIRED",
    ]);
    const doc = buildProductionDocument();
    (doc.ledger as Record<string, unknown>).expectedSetDigest = digestCanonicalJson({ wrong: true });
    (doc.ledger!.snapshot as Record<string, unknown>).expectedSetDigest = digestCanonicalJson({ wrong: true });
    const result = verifyDecisionState(doc, { mode: "production" });
    expect(result.primaryReason).toBe(result.reasonClasses[0]);
    expect(result.diagnostics.every((d) => typeof d.reasonClass === "string" && typeof d.code === "string")).toBe(true);
    // Downstream branches on the class value, never a human message.
    expect(result.reasonClasses).toContain("R005_LEDGER_INTEGRITY");
  });

  test("TRUST-1/TRUST-2/TRUST-3: recomputation is authoritative; stored flags/proofs are evidence only; boundary is deterministic and anchor-independent", () => {
    const doc = buildProductionDocument();
    // Stored proof alone cannot make an invalid ledger admissible.
    (doc.ledger as Record<string, unknown>).storedVerificationProof = "verified_complete";
    (doc.ledger!.decisions as Array<Record<string, unknown>>)[0].storedBlockingFlag = true;
    const tampered = verifyDecisionState(doc, { mode: "production" });
    expect(tampered.admitted).toBe(false);
    expect(tampered.reasonClasses).toContain("R005_LEDGER_INTEGRITY");

    // Deterministic recomputation independent of extra external-anchor fields (TRUST-2 scope boundary).
    const a = buildProductionDocument();
    const b = buildProductionDocument();
    (b as Record<string, unknown>).externalAnchorSignature = "untrusted-extra-field";
    const resultA = verifyDecisionState(a, { mode: "production" });
    const resultB = verifyDecisionState(b, { mode: "production" });
    expect(resultA).toEqual(resultB);
    expect(resultA.admitted).toBe(true);
  });

  test("F-01/F-03/F-04/F-05: production recomputes resolution/quote bindings and enforces strict digests and version pins", () => {
    const baseline = verifyDecisionState(buildProductionDocument(), { mode: "production" });
    expect(baseline.admitted).toBe(true);

    // F-01: editing resolution content/origin without changing stored digests fails.
    const editedContent = buildProductionDocument();
    const editedDecision = (editedContent.ledger!.decisions as Array<Record<string, unknown>>)[0];
    const editedResolution = editedDecision.resolution as Record<string, unknown>;
    editedResolution.selected = "EUR";
    const editedSnapshot = (editedContent.ledger!.snapshot!.decisions as Array<Record<string, unknown>>)[0];
    (editedSnapshot.resolution as Record<string, unknown>).selected = "EUR";
    const contentResult = verifyDecisionState(editedContent, { mode: "production" });
    expect(contentResult.admitted).toBe(false);
    expect(contentResult.diagnostics.map((d) => d.code)).toContain(
      "RESOLUTION_CONTENT_DIGEST_MISMATCH",
    );

    const editedOrigin = buildProductionDocument();
    (editedOrigin.ledger!.decisions as Array<Record<string, unknown>>)[0].origin = "baseline_derived";
    ((editedOrigin.ledger!.snapshot!.decisions as Array<Record<string, unknown>>)[0]).origin = "baseline_derived";
    expect(verifyDecisionState(editedOrigin, { mode: "production" }).admitted).toBe(false);

    // F-03: customer_stated quote digest must equal the canonical quote content digest.
    const quoteExact = "All times are UTC.";
    const buildQuoteDocument = (quoteDigest: string) => {
      const doc = buildProductionDocument();
      const decision = (doc.ledger!.decisions as Array<Record<string, unknown>>)[0];
      decision.origin = "customer_stated";
      decision.evidenceRef = "q1";
      decision.resolution = null;
      decision.storedBlockingFlag = false;
      const snapshotDecision = (doc.ledger!.snapshot!.decisions as Array<Record<string, unknown>>)[0];
      snapshotDecision.origin = "customer_stated";
      snapshotDecision.evidenceRef = "q1";
      snapshotDecision.resolution = null;
      snapshotDecision.storedBlockingFlag = false;
      (doc.ledger!.snapshot as Record<string, unknown>).blockingCount = 0;
      (doc.authorization as Record<string, unknown>).events = [];
      doc.customerStatedEvidence = {
        q1: {
          sourceArtifactDigest: (doc.pinnedDiscovery as Record<string, unknown>).artifactDigest,
          exactQuote: quoteExact,
          quoteContentDigest: quoteDigest,
          matchesPinnedArtifact: true,
        },
      };
      return doc;
    };
    const validQuote = buildQuoteDocument(quoteContentDigestFor(quoteExact));
    expect(verifyDecisionState(validQuote, { mode: "production" }).admitted).toBe(true);
    const bogusQuote = buildQuoteDocument(`sha256:${"0".repeat(64)}`);
    const bogusResult = verifyDecisionState(bogusQuote, { mode: "production" });
    expect(bogusResult.admitted).toBe(false);
    expect(bogusResult.diagnostics.map((d) => d.code)).toContain(
      "CUSTOMER_STATED_EVIDENCE_INVALID",
    );

    // F-04: opaque/non-sha digests on resolution, events, and manifest fail closed.
    const opaque = buildProductionDocument();
    const opaqueDecision = (opaque.ledger!.decisions as Array<Record<string, unknown>>)[0];
    const opaqueResolution = opaqueDecision.resolution as Record<string, unknown>;
    opaqueResolution.resolutionContentDigest = "not-a-sha256-digest";
    opaqueResolution.questionPresentationDigest = "also-not-a-digest";
    opaqueResolution.evidencePresentedDigest = "opaque-evidence-ref";
    const opaqueSnapshot = (opaque.ledger!.snapshot!.decisions as Array<Record<string, unknown>>)[0];
    const opaqueSnapshotResolution = opaqueSnapshot.resolution as Record<string, unknown>;
    opaqueSnapshotResolution.resolutionContentDigest = "not-a-sha256-digest";
    opaqueSnapshotResolution.questionPresentationDigest = "also-not-a-digest";
    opaqueSnapshotResolution.evidencePresentedDigest = "opaque-evidence-ref";
    const opaqueEvent = (opaque.authorization!.events as Array<Record<string, unknown>>)[0];
    opaqueEvent.resolutionContentDigests = ["not-a-sha256-digest"];
    opaqueEvent.questionPresentationDigests = ["also-not-a-digest"];
    opaqueEvent.evidencePresentedDigests = ["opaque-evidence-ref"];
    (opaque.inputManifest as Record<string, unknown>).digest = "opaque-manifest-ref";
    const opaqueResult = verifyDecisionState(opaque, { mode: "production" });
    expect(opaqueResult.admitted).toBe(false);
    expect(opaqueResult.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining([
        "RESOLUTION_DIGEST_FORMAT_INVALID",
        "EVENT_DIGEST_FORMAT_INVALID",
        "INPUT_MANIFEST_DIGEST_INVALID",
      ]),
    );

    // F-05: missing equivalencePolicyVersion, unknown excluded-field policy version,
    // and non-canonical manifest digests fail closed.
    const missingEquivalence = buildProductionDocument();
    delete (missingEquivalence.versions as Record<string, unknown>).equivalencePolicyVersion;
    const missingEqResult = verifyDecisionState(missingEquivalence, { mode: "production" });
    expect(missingEqResult.admitted).toBe(false);
    expect(missingEqResult.reasonClasses).toContain("R005_SCHEMA_UNSUPPORTED");
    expect(missingEqResult.diagnostics.map((d) => d.code)).toContain(
      "EQUIVALENCE_POLICY_VERSION_REQUIRED",
    );

    const unknownExcluded = buildProductionDocument();
    (
      (unknownExcluded.inputManifest as Record<string, unknown>).excludedFieldPolicy as Record<
        string,
        unknown
      >
    ).policyVersion = "unknown-policy-9.9.9";
    const unknownExcludedResult = verifyDecisionState(unknownExcluded, { mode: "production" });
    expect(unknownExcludedResult.admitted).toBe(false);
    expect(unknownExcludedResult.reasonClasses).toContain("R005_SCHEMA_UNSUPPORTED");
    expect(unknownExcludedResult.diagnostics.map((d) => d.code)).toContain(
      "EXCLUSION_POLICY_VERSION_UNSUPPORTED",
    );

    const wrongManifest = buildProductionDocument();
    (wrongManifest.inputManifest as Record<string, unknown>).digest = digestCanonicalJson({
      wrong: true,
    });
    const wrongManifestResult = verifyDecisionState(wrongManifest, { mode: "production" });
    expect(wrongManifestResult.admitted).toBe(false);
    expect(wrongManifestResult.reasonClasses).toContain("R005_LEDGER_INTEGRITY");
    expect(wrongManifestResult.diagnostics.map((d) => d.code)).toContain(
      "INPUT_MANIFEST_DIGEST_INVALID",
    );

    // R-01: manifest discovery projection digest must be strict sha256 and
    // equal the recomputed discovery input projection, even with a recomputed
    // manifest digest.
    for (const badProjectionDigest of [
      "opaque-discovery-projection",
      digestCanonicalJson({ wrongDiscoveryProjection: true }),
    ]) {
      const doc = buildProductionDocument();
      const manifest = doc.inputManifest as Record<string, unknown>;
      manifest.discoveryInputProjectionDigest = badProjectionDigest;
      manifest.digest = canonicalInputManifestDigest(
        manifest,
        normalizeDecisionInputs(doc.inputs!.normalized),
      );
      const result = verifyDecisionState(doc, { mode: "production" });
      expect(result.admitted).toBe(false);
      expect(result.reasonClasses).toContain("R005_LEDGER_INTEGRITY");
      expect(result.diagnostics.map((d) => d.code)).toContain(
        "INPUT_MANIFEST_DISCOVERY_PROJECTION_INVALID",
      );
    }

    // R-02: production events validate groupResolutionDigest strictly and
    // reject a group digest without a conflict group id.
    const opaqueGroupDigest = buildProductionDocument();
    const opaqueGroupEvent = (opaqueGroupDigest.authorization!.events as Array<
      Record<string, unknown>
    >)[0];
    opaqueGroupEvent.groupResolutionDigest = "opaque-event-group-digest";
    const opaqueGroupResult = verifyDecisionState(opaqueGroupDigest, { mode: "production" });
    expect(opaqueGroupResult.admitted).toBe(false);
    expect(opaqueGroupResult.reasonClasses).toContain("R005_AUTHORIZATION_INVALID");
    expect(opaqueGroupResult.diagnostics.map((d) => d.code)).toContain(
      "EVENT_GROUP_DIGEST_FORMAT_INVALID",
    );

    const orphanGroupDigest = buildProductionDocument();
    const orphanGroupEvent = (orphanGroupDigest.authorization!.events as Array<
      Record<string, unknown>
    >)[0];
    orphanGroupEvent.groupResolutionDigest = digestCanonicalJson({ group: "orphan" });
    const orphanGroupResult = verifyDecisionState(orphanGroupDigest, { mode: "production" });
    expect(orphanGroupResult.admitted).toBe(false);
    expect(orphanGroupResult.reasonClasses).toContain("R005_AUTHORIZATION_INVALID");
    expect(orphanGroupResult.diagnostics.map((d) => d.code)).toContain(
      "EVENT_GROUP_DIGEST_WITHOUT_CONFLICT_GROUP",
    );

    // R-03: production manifests must explicitly pin the supported
    // excluded-field policy version (no code-constant fallback).
    const missingExcludedPolicy = buildProductionDocument();
    const missingPolicyManifest = missingExcludedPolicy.inputManifest as Record<string, unknown>;
    delete missingPolicyManifest.excludedFieldPolicy;
    missingPolicyManifest.digest = canonicalInputManifestDigest(
      missingPolicyManifest,
      normalizeDecisionInputs(missingExcludedPolicy.inputs!.normalized),
    );
    const missingPolicyResult = verifyDecisionState(missingExcludedPolicy, {
      mode: "production",
    });
    expect(missingPolicyResult.admitted).toBe(false);
    expect(missingPolicyResult.reasonClasses).toContain("R005_SCHEMA_UNSUPPORTED");
    expect(missingPolicyResult.diagnostics.map((d) => d.code)).toContain(
      "EXCLUSION_POLICY_REQUIRED",
    );

    const missingExcludedPolicyVersion = buildProductionDocument();
    const missingVersionManifest = missingExcludedPolicyVersion.inputManifest as Record<
      string,
      unknown
    >;
    delete (missingVersionManifest.excludedFieldPolicy as Record<string, unknown>).policyVersion;
    missingVersionManifest.digest = canonicalInputManifestDigest(
      missingVersionManifest,
      normalizeDecisionInputs(missingExcludedPolicyVersion.inputs!.normalized),
    );
    const missingVersionResult = verifyDecisionState(missingExcludedPolicyVersion, {
      mode: "production",
    });
    expect(missingVersionResult.admitted).toBe(false);
    expect(missingVersionResult.reasonClasses).toContain("R005_SCHEMA_UNSUPPORTED");
    expect(missingVersionResult.diagnostics.map((d) => d.code)).toContain(
      "EXCLUSION_POLICY_VERSION_REQUIRED",
    );
  });

  test("F-11: M1 discovery path and rule-class parity covers dashboard brackets and workflow status transitions", () => {
    expect(isConsequentialPath("spec.dashboards[0]")).toBe(true);
    expect(isConsequentialPath("spec.dashboards[0].title")).toBe(true);
    expect(assumptionClassForDecisionPath("spec.dashboards[0]")).toBe("dashboard_semantics");
    expect(assumptionClassForDecisionPath("spec.entities.orders.workflow")).toBe(
      "status_transitions",
    );
    expect(assumptionClassForDecisionPath("spec.entities.orders.workflow.statuses")).toBe(
      "status_transitions",
    );
  });
});
