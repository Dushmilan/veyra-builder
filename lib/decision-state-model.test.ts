import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  PD02_DEFAULT_POLICY,
  PD04_EQUIVALENCE_POLICY,
  R006_POLICY_MANIFEST_VERSIONS,
  R006_RULE_REGISTRY,
  assertNoRenameAuthorizationTransfer,
  assertSupportedM1Versions,
  assertSupportedRuleRegistryVersion,
  computeDecisionDependencyProjection,
  computeDiscoveryInputProjection,
  deriveDecisionId,
  deriveExpectedDecisionSet,
  evaluateConflictGroupCoherence,
  deriveConflictGroups,
  digestNormalizedInputs,
  findSemanticEquivalenceMapping,
  normalizeDecisionInputs,
  policyManifestPinDigest,
  recomputeCarriedForwardDecisions,
} from "./decision-state-model";
import { DECISION_STATE_VERSIONS, EQUIVALENCE_POLICY_VERSION } from "./decision-state-primitives";

const BASE_FIXTURE = JSON.parse(
  readFileSync(join(process.cwd(), "docs/experiments/R-005-fixtures/base.json"), "utf8"),
) as {
  inputs: { normalized: Record<string, unknown> };
  pinnedDiscovery: { decisionIds: string[] };
  inputManifest: {
    excludedFieldPolicy: { policyVersion: string; excludedFields: string[] };
  };
};

function baseNormalized() {
  return normalizeDecisionInputs(BASE_FIXTURE.inputs.normalized);
}

describe("R-006 M1 — versioned identity, projection, and derivation", () => {
  test("same inputs and versions produce identical IDs, projections, and discovery digest", () => {
    const normalizedA = baseNormalized();
    const normalizedB = baseNormalized();
    expect(digestNormalizedInputs(normalizedA)).toBe(digestNormalizedInputs(normalizedB));

    const expectedA = deriveExpectedDecisionSet({
      normalized: normalizedA,
      pinnedDecisionIds: BASE_FIXTURE.pinnedDiscovery.decisionIds,
    });
    const expectedB = deriveExpectedDecisionSet({
      normalized: normalizedB,
      pinnedDecisionIds: BASE_FIXTURE.pinnedDiscovery.decisionIds,
    });
    expect(expectedA).toEqual(expectedB);
    expect(expectedA.expectedIds).toEqual([
      "dec_currency",
      "dec_rule_delete",
      "dec_rule_update",
      "dec_timezone",
    ]);

    const projectionA = computeDecisionDependencyProjection({
      decisionId: "dec_currency",
      path: "spec.app.currency",
      decisionClass: "currency",
      normalized: normalizedA,
    });
    const projectionB = computeDecisionDependencyProjection({
      decisionId: "dec_currency",
      path: "spec.app.currency",
      decisionClass: "currency",
      normalized: normalizedB,
    });
    expect(projectionA).toEqual(projectionB);

    expect(computeDiscoveryInputProjection(normalizedA).digest).toBe(
      computeDiscoveryInputProjection(normalizedB).digest,
    );
  });

  test("key order and Unicode NFC normalize to stable identity and digests", () => {
    const first = normalizeDecisionInputs({
      businessDescription: "Cafe\u0301 menu",
      visualDirection: "",
      profile: { businessName: "A", businessType: "services", tagline: "B" },
      blueprint: {
        "spec.app.currency": "USD",
        "spec.app.timezone": "UTC",
      },
    });
    const second = normalizeDecisionInputs({
      blueprint: {
        "spec.app.timezone": "UTC",
        "spec.app.currency": "USD",
      },
      profile: { tagline: "B", businessType: "services", businessName: "A" },
      visualDirection: "",
      businessDescription: "Caf\u00e9 menu",
    });
    expect(digestNormalizedInputs(first)).toBe(digestNormalizedInputs(second));
    const idA = deriveDecisionId({
      sourceKind: "derived_rule",
      canonicalPath: "spec.entities.orders.fields.status.options",
      decisionClass: "enum_values",
    });
    const idB = deriveDecisionId({
      sourceKind: "derived_rule",
      canonicalPath: "spec.entities.orders.fields.status.options",
      decisionClass: "enum_values",
    });
    expect(idA).toMatch(/^dec_[0-9a-f]{24}$/);
    expect(idA).toBe(idB);
    expect(idA).not.toBe(
      deriveDecisionId({
        sourceKind: "derived_rule",
        canonicalPath: "spec.entities.orders.fields.status.required",
        decisionClass: "enum_values",
      }),
    );
  });

  test("PD-02 narrow allowlist excludes unclassified fields fail-closed", () => {
    const normalized = baseNormalized();
    const defaultProjection = computeDiscoveryInputProjection(normalized, PD02_DEFAULT_POLICY);
    expect(defaultProjection.excludedFieldIds).toEqual([]);
    // blueprint output tagline is unclassified under PD-02 v1.0.0 (no exclusions)
    expect(defaultProjection.unclassifiedFieldIds).toContain("blueprint.spec.app.tagline");
    expect(defaultProjection.projectedValues["description"]).toContain("coffee roaster");
    expect(defaultProjection.projectedValues["profile.businessName"]).toBe("Synthetic Roaster");
    // consequential paths are decision inputs, not discovery inputs
    expect(defaultProjection.projectedValues["blueprint.spec.app.currency"]).toBeUndefined();
    expect(defaultProjection.projectedValues["blueprint.spec.rules.prevent_delivered_order_update"]).toBeUndefined();

    const excludedPolicy = {
      policyVersion: BASE_FIXTURE.inputManifest.excludedFieldPolicy.policyVersion,
      excludedFields: BASE_FIXTURE.inputManifest.excludedFieldPolicy.excludedFields,
    };
    const excludedProjection = computeDiscoveryInputProjection(normalized, excludedPolicy);
    expect(excludedProjection.projectedValues["blueprint.spec.app.tagline"]).toBeUndefined();
    expect(excludedProjection.excludedFieldIds).toEqual(["blueprint.spec.app.tagline"]);
    expect(excludedProjection.unclassifiedFieldIds).toEqual([]);
    expect(excludedProjection.digest).not.toBe(defaultProjection.digest);

    // Changing an excluded field does not change the discovery digest.
    const changedExcluded = normalizeDecisionInputs({
      ...BASE_FIXTURE.inputs.normalized,
      blueprint: {
        ...(BASE_FIXTURE.inputs.normalized.blueprint as Record<string, unknown>),
        "spec.app.tagline": "Changed tagline",
      },
    });
    expect(computeDiscoveryInputProjection(changedExcluded, excludedPolicy).digest).toBe(
      excludedProjection.digest,
    );
    // Removing the exclusion makes the same field change discovery-stale.
    expect(computeDiscoveryInputProjection(changedExcluded, PD02_DEFAULT_POLICY).digest).not.toBe(
      defaultProjection.digest,
    );

    // Brief discovery-relevant changes always change the projection.
    const changedDescription = normalizeDecisionInputs({
      ...BASE_FIXTURE.inputs.normalized,
      businessDescription: `${String(BASE_FIXTURE.inputs.normalized.businessDescription)} Extra.`,
    });
    expect(computeDiscoveryInputProjection(changedDescription, excludedPolicy).digest).not.toBe(
      excludedProjection.digest,
    );
  });

  test("expected set E is D_pinned union P_derived and additions create expected identities", () => {
    const normalized = baseNormalized();
    const base = deriveExpectedDecisionSet({
      normalized,
      pinnedDecisionIds: BASE_FIXTURE.pinnedDiscovery.decisionIds,
    });
    expect(base.expectedIds).toHaveLength(4);

    const addedNormalized = normalizeDecisionInputs({
      ...BASE_FIXTURE.inputs.normalized,
      blueprint: {
        ...(BASE_FIXTURE.inputs.normalized.blueprint as Record<string, unknown>),
        "spec.rules[2]": "guard=shipped;action=notify",
      },
    });
    const added = deriveExpectedDecisionSet({
      normalized: addedNormalized,
      pinnedDecisionIds: BASE_FIXTURE.pinnedDiscovery.decisionIds,
    });
    expect(added.expectedIds).toContain("dec_rule_2");
    expect(added.expectedIds).toHaveLength(5);
    expect(added.expectedSetDigest).not.toBe(base.expectedSetDigest);

    const empty = deriveExpectedDecisionSet({
      normalized: normalizeDecisionInputs({
        businessDescription: "",
        visualDirection: "",
        profile: { businessName: "", businessType: "services", tagline: "" },
        blueprint: {},
      }),
      pinnedDecisionIds: [],
    });
    expect(empty.expectedIds).toEqual([]);
  });

  test("dependency projections change with value, rule/version, and referenced brief field", () => {
    const normalized = baseNormalized();
    const currency = computeDecisionDependencyProjection({
      decisionId: "dec_currency",
      path: "spec.app.currency",
      decisionClass: "currency",
      normalized,
    });
    expect(currency.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const changedCurrency = normalizeDecisionInputs({
      ...BASE_FIXTURE.inputs.normalized,
      blueprint: {
        ...(BASE_FIXTURE.inputs.normalized.blueprint as Record<string, unknown>),
        "spec.app.currency": "EUR",
      },
    });
    const projectChanged = computeDecisionDependencyProjection({
      decisionId: "dec_currency",
      path: "spec.app.currency",
      decisionClass: "currency",
      normalized: changedCurrency,
    });
    expect(projectChanged.digest).not.toBe(currency.digest);

    const changedRule = normalizeDecisionInputs({
      ...BASE_FIXTURE.inputs.normalized,
      blueprint: {
        ...(BASE_FIXTURE.inputs.normalized.blueprint as Record<string, unknown>),
        "spec.rules.prevent_delivered_order_update": "guard=pending;action=lock_update",
      },
    });
    const ruleBase = computeDecisionDependencyProjection({
      decisionId: "dec_rule_update",
      path: "spec.rules.prevent_delivered_order_update",
      decisionClass: "rule",
      conflictGroup: "delivered_order_rule_semantics",
      normalized,
    });
    const ruleChanged = computeDecisionDependencyProjection({
      decisionId: "dec_rule_update",
      path: "spec.rules.prevent_delivered_order_update",
      decisionClass: "rule",
      conflictGroup: "delivered_order_rule_semantics",
      normalized: changedRule,
    });
    expect(ruleChanged.digest).not.toBe(ruleBase.digest);

    const versionChanged = computeDecisionDependencyProjection({
      decisionId: "dec_currency",
      path: "spec.app.currency",
      decisionClass: "currency",
      normalized,
      versions: {
        ...DECISION_STATE_VERSIONS,
        schema: DECISION_STATE_VERSIONS.schema,
        equivalencePolicyVersion: EQUIVALENCE_POLICY_VERSION,
      },
    });
    expect(versionChanged.digest).toBe(currency.digest);

    const briefRef = computeDecisionDependencyProjection({
      decisionId: "dec_currency",
      path: "spec.app.currency",
      decisionClass: "currency",
      normalized,
      referencedBriefFields: ["businessDescription"],
    });
    expect(briefRef.digest).not.toBe(currency.digest);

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

  test("PD-04 rename/move equivalence fails closed with no authorization transfer", () => {
    expect(PD04_EQUIVALENCE_POLICY.semanticEquivalenceMappingsProvided).toBe(false);
    expect(findSemanticEquivalenceMapping("spec.app.currency", "spec.app.currency_renamed")).toBeNull();
    expect(() =>
      assertNoRenameAuthorizationTransfer("spec.app.currency", "spec.app.currency_renamed"),
    ).toThrow(/no declared equivalence mapping/);
    expect(() => assertNoRenameAuthorizationTransfer("spec.app.currency", "spec.app.currency")).not.toThrow();
    expect(() =>
      findSemanticEquivalenceMapping("a", "b", "9.9.9"),
    ).toThrow(/unsupported equivalence policy/);
  });

  test("carry-forward preserves only unchanged identity/path/dependency bindings", () => {
    const normalized = baseNormalized();
    const expected = deriveExpectedDecisionSet({
      normalized,
      pinnedDecisionIds: BASE_FIXTURE.pinnedDiscovery.decisionIds,
    });
    const previous = [
      {
        decisionId: "dec_currency",
        path: "spec.app.currency",
        origin: "inferred",
        assumptionClass: "currency",
        conflictGroup: null,
        evidenceRef: null,
        storedBlockingFlag: false,
        resolution: {
          selected: "USD",
          resolutionContentDigest: "sha256:" + "1".repeat(64),
          questionPresentationDigest: "sha256:" + "2".repeat(64),
          evidencePresentedDigest: "sha256:" + "3".repeat(64),
          dependencyBindingDigest: "digest-currency-stable",
        },
      },
      {
        decisionId: "dec_rule_update",
        path: "spec.rules.prevent_delivered_order_update",
        origin: "unresolved",
        assumptionClass: "rule",
        conflictGroup: "delivered_order_rule_semantics",
        evidenceRef: null,
        storedBlockingFlag: false,
        resolution: {
          selected: "delivered_orders_locked",
          resolutionContentDigest: "sha256:" + "4".repeat(64),
          questionPresentationDigest: "sha256:" + "5".repeat(64),
          evidencePresentedDigest: "sha256:" + "6".repeat(64),
          dependencyBindingDigest: "digest-rule-old",
        },
      },
      {
        decisionId: "dec_stale_extra",
        path: "spec.rules.stale_extra",
        origin: "inferred",
        assumptionClass: "rule",
        conflictGroup: null,
        evidenceRef: null,
        storedBlockingFlag: false,
        resolution: null,
      },
    ] as const;

    const result = recomputeCarriedForwardDecisions({
      previousDecisions: previous,
      expected,
      projectionDigestFor: (decision) =>
        decision.decisionId === "dec_currency" ? "digest-currency-stable" : "digest-rule-new",
    });
    const byId = new Map(result.decisions.map((d) => [d.decisionId, d]));
    expect(byId.get("dec_currency")?.resolution?.selected).toBe("USD");
    expect(result.preservedDecisionIds).toEqual(["dec_currency"]);
    // changed dependency digest resets resolution and keeps status blocking
    expect(byId.get("dec_rule_update")?.resolution).toBeNull();
    expect(byId.get("dec_rule_update")?.origin).toBe("unresolved");
    expect(byId.get("dec_rule_update")?.storedBlockingFlag).toBe(true);
    expect(result.resetDecisionIds).toContain("dec_rule_update");
    // newly expected decisions start unresolved with no authorization
    expect(byId.get("dec_rule_delete")?.resolution).toBeNull();
    expect(byId.get("dec_timezone")?.resolution).toBeNull();
    expect(result.droppedDecisionIds).toEqual(["dec_stale_extra"]);
    expect(JSON.stringify(result.decisions)).not.toMatch(/authorization|resolvedBy|resolvedAt/);
  });

  test("conflict-group derivation/predicate are deterministic and fail closed on incoherence", () => {
    const decisions = [
      { decisionId: "dec_rule_b", conflictGroup: "g" },
      { decisionId: "dec_rule_a", conflictGroup: "g" },
      { decisionId: "dec_rule_c", conflictGroup: null },
    ];
    expect(deriveConflictGroups(decisions)).toEqual(
      deriveConflictGroups(decisions),
    );
    expect(deriveConflictGroups(decisions)).toEqual([
      {
        groupId: "g",
        memberDecisionIds: ["dec_rule_a", "dec_rule_b"],
        predicateVersion: "R005-CONFLICT-GROUP-COHERENCE-1",
      },
    ]);
    const coherent = evaluateConflictGroupCoherence({
      groupId: "g",
      memberResolutions: [
        { decisionId: "dec_rule_a", selected: "locked", resolutionContentDigest: "sha256:a" },
        { decisionId: "dec_rule_b", selected: "locked", resolutionContentDigest: "sha256:b" },
      ],
      groupResolution: {
        groupId: "g",
        memberContentDigests: ["sha256:b", "sha256:a"],
        groupResolutionDigest: "sha256:g",
        selected: "locked",
      },
    });
    expect(coherent.coherent).toBe(true);
    const incoherent = evaluateConflictGroupCoherence({
      groupId: "g",
      memberResolutions: [
        { decisionId: "dec_rule_a", selected: "editable", resolutionContentDigest: "sha256:a" },
        { decisionId: "dec_rule_b", selected: "locked", resolutionContentDigest: "sha256:b" },
      ],
      groupResolution: {
        groupId: "g",
        memberContentDigests: ["sha256:b", "sha256:a"],
        groupResolutionDigest: "sha256:g",
        selected: "locked",
      },
    });
    expect(incoherent.coherent).toBe(false);
    expect(incoherent.code).toBe("CONFLICT_GROUP_INCOHERENT");
    expect(
      evaluateConflictGroupCoherence({
        groupId: "g",
        memberResolutions: [],
        groupResolution: null,
      }).coherent,
    ).toBe(false);
  });

  test("unsupported required versions fail closed", () => {
    expect(() => assertSupportedM1Versions(DECISION_STATE_VERSIONS)).not.toThrow();
    expect(() =>
      assertSupportedM1Versions({ ...DECISION_STATE_VERSIONS, derivationRuleSet: "r005-rules-2" }),
    ).toThrow(/R005_SCHEMA_UNSUPPORTED/);
    expect(() => assertSupportedRuleRegistryVersion("2.0.0")).toThrow(/R005_SCHEMA_UNSUPPORTED/);
    expect(R006_RULE_REGISTRY.registryDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(policyManifestPinDigest()).toBe(policyManifestPinDigest());
    expect(R006_POLICY_MANIFEST_VERSIONS.equivalencePolicyVersion).toBe("1.0.0");
  });
});
