import { describe, expect, test } from "vitest";
import {
  BASELINE_CAPABILITY_CATALOGUE,
  BASELINE_SHA,
  UI_COMPOSITION_REGISTRY,
  applyCatalogueVerification,
  diffCatalogues,
  validateBaselineCatalogue,
  validateCompositionRegistry,
  verifyCatalogueAgainstTree,
  type BaselineCapabilityCatalogue,
} from "./catalogue";
import {
  DOMAIN_MODEL_SCHEMA,
  DOMAIN_MODEL_VERSION,
  validateDomainModel,
  type DomainModel,
} from "./domain-model";
import {
  CAPABILITY_MAPPING_SCHEMA,
  CAPABILITY_MAPPING_VERSION,
  validateCapabilityMapping,
} from "./capability-mapping";
import {
  UI_SPEC_SCHEMA,
  UI_SPEC_VERSION,
  validateUiSpec,
  type UiSpec,
} from "./ui-spec";
import { compileDomainApplication } from "./compiler";
import {
  backwardTrace,
  deriveTraceability,
  forwardTrace,
  requirementsForNode,
  traceabilityNodeIndex,
  validateTraceabilityGraph,
} from "./traceability";
import {
  DOMAIN_ARTIFACT_PATHS,
  DOMAIN_ARTIFACT_PATHS_ALL,
  buildDomainArchitectureFiles,
  compareDomainArchitectureFiles,
  validateDomainArchitectureBundle,
} from "./bundle";
import { evaluateDomainArchitecture } from "./evaluation";
import { planIncrementalRegeneration } from "./incremental";
import {
  DOMAIN_ARCHITECTURE_FIXTURES,
  getDomainArchitectureFixture,
  type DomainArchitectureFixture,
} from "./fixtures";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function fixture(id: string): DomainArchitectureFixture {
  return clone(getDomainArchitectureFixture(id));
}

describe("Layer 1 baseline capability catalogue", () => {
  test("curated catalogue and composition registry validate", () => {
    const catalogue = validateBaselineCatalogue(BASELINE_CAPABILITY_CATALOGUE);
    expect(catalogue.ok).toBe(true);
    expect(catalogue.issues).toEqual([]);
    expect(catalogue.catalogue?.baselineSha).toBe(BASELINE_SHA);
    expect(catalogue.catalogue?.capabilities.length).toBeGreaterThanOrEqual(10);
    const invariants = catalogue.catalogue!.capabilities.filter((c) => c.protected);
    expect(invariants.length).toBeGreaterThan(0);
    for (const cap of invariants) {
      expect(cap.protectedInvariants?.length).toBeGreaterThan(0);
    }
    const registry = validateCompositionRegistry(UI_COMPOSITION_REGISTRY);
    expect(registry.ok).toBe(true);
    expect(registry.issues).toEqual([]);
    expect(registry.registry?.pageArchetypes.length).toBeGreaterThan(0);
  });

  test("catalogue entries describe capabilities with verifiable implementation references", () => {
    const paths = new Set<string>();
    for (const cap of BASELINE_CAPABILITY_CATALOGUE.capabilities) {
      expect(cap.id).toMatch(/^[a-z][a-z0-9_-]*$/);
      expect(cap.responsibility.length).toBeGreaterThan(10);
      expect(cap.contractVersion).toBe("1.0.0");
      expect(cap.implementations.length).toBeGreaterThan(0);
      for (const impl of cap.implementations) paths.add(impl.path);
    }
    const verification = verifyCatalogueAgainstTree(BASELINE_CAPABILITY_CATALOGUE, {
      sha: BASELINE_SHA,
      paths,
    });
    expect(verification.ok).toBe(true);
    expect(verification.baselineMatch).toBe(true);
    expect(verification.capabilities.every((c) => c.status === "verified")).toBe(true);
  });

  test("capability identity survives implementation-location moves; verification flags stale", () => {
    const moved = clone(BASELINE_CAPABILITY_CATALOGUE);
    const cap = moved.capabilities.find((c) => c.id === "work-item-management")!;
    const oldPath = cap.implementations[0]!.path;
    cap.implementations[0]!.path = "frontend/features/renamed-work-items.ts";
    const identityBefore = { id: cap.id, contractVersion: cap.contractVersion };
    // Baseline tree no longer contains the old path.
    const paths = new Set<string>();
    for (const c of moved.capabilities) {
      for (const impl of c.implementations) {
        if (impl.path !== "frontend/features/renamed-work-items.ts") paths.add(impl.path);
      }
    }
    const verification = verifyCatalogueAgainstTree(moved, { sha: BASELINE_SHA, paths });
    expect(verification.ok).toBe(false);
    const capStatus = verification.capabilities.find((c) => c.id === cap.id)!;
    expect(capStatus.status).toBe("stale");
    expect(capStatus.missingPaths).toEqual(["frontend/features/renamed-work-items.ts"]);
    expect({ id: cap.id, contractVersion: cap.contractVersion }).toEqual(identityBefore);
    expect(oldPath).not.toBe("frontend/features/renamed-work-items.ts");
    const applied = applyCatalogueVerification(moved, verification);
    const appliedCap = applied.capabilities.find((c) => c.id === cap.id)!;
    expect(appliedCap.compatibility.status).toBe("stale");
    expect(appliedCap.id).toBe(cap.id);
  });

  test("catalogue versioning detects incompatible baseline changes but not path moves", () => {
    const movedOnly = clone(BASELINE_CAPABILITY_CATALOGUE);
    movedOnly.capabilities[0]!.implementations[0]!.path = "frontend/moved-auth.ts";
    const movedDiff = diffCatalogues(BASELINE_CAPABILITY_CATALOGUE, movedOnly);
    expect(movedDiff.compatible).toBe(true);
    expect(movedDiff.implementationMoved.length).toBe(1);
    expect(movedDiff.implementationMoved[0]!.id).toBe(BASELINE_CAPABILITY_CATALOGUE.capabilities[0]!.id);

    const bumped: BaselineCapabilityCatalogue = clone(BASELINE_CAPABILITY_CATALOGUE);
    bumped.capabilities[0]!.contractVersion = "2.0.0";
    const removed: BaselineCapabilityCatalogue = clone(BASELINE_CAPABILITY_CATALOGUE);
    const removedId = removed.capabilities[removed.capabilities.length - 1]!.id;
    removed.capabilities.pop();
    const breakingDiff = diffCatalogues(BASELINE_CAPABILITY_CATALOGUE, bumped);
    expect(breakingDiff.compatible).toBe(false);
    expect(breakingDiff.contractVersionChanged[0]!.id).toBe(BASELINE_CAPABILITY_CATALOGUE.capabilities[0]!.id);
    const removedDiff = diffCatalogues(BASELINE_CAPABILITY_CATALOGUE, removed);
    expect(removedDiff.compatible).toBe(false);
    expect(removedDiff.removed).toContain(removedId);
  });

  test("verification against a different baseline SHA reports incompatible", () => {
    const paths = new Set<string>();
    for (const cap of BASELINE_CAPABILITY_CATALOGUE.capabilities) {
      for (const impl of cap.implementations) paths.add(impl.path);
    }
    const result = verifyCatalogueAgainstTree(BASELINE_CAPABILITY_CATALOGUE, {
      sha: "f".repeat(40),
      paths,
    });
    expect(result.ok).toBe(false);
    expect(result.baselineMatch).toBe(false);
    expect(result.capabilities.every((c) => c.status === "incompatible")).toBe(true);
  });
});

describe("Layer 2 domain model", () => {
  test("three business fixtures produce valid, meaningfully different domain models", () => {
    for (const fixtureInput of DOMAIN_ARCHITECTURE_FIXTURES) {
      const result = validateDomainModel(fixtureInput.domain);
      expect(result.ok, result.issues.map((i) => i.message).join("; ")).toBe(true);
      expect(result.domain).not.toBeNull();
    }
    const [wholesale, physio, joinery] = DOMAIN_ARCHITECTURE_FIXTURES;
    const entitySets = DOMAIN_ARCHITECTURE_FIXTURES.map(
      (f) => new Set(f.domain.entities.map((e) => e.id))
    );
    const workflowSets = DOMAIN_ARCHITECTURE_FIXTURES.map(
      (f) => new Set(f.domain.workflows.map((w) => w.id))
    );
    const roleSets = DOMAIN_ARCHITECTURE_FIXTURES.map(
      (f) => new Set(f.domain.roles.map((r) => r.id).filter((id) => id !== "owner"))
    );
    const capSets = DOMAIN_ARCHITECTURE_FIXTURES.map(
      (f) => new Set(f.domain.capabilities.map((c) => c.id))
    );
    for (let i = 0; i < 3; i++) {
      for (let j = i + 1; j < 3; j++) {
        for (const a of entitySets[i]!) expect(entitySets[j]!.has(a)).toBe(false);
        for (const a of workflowSets[i]!) expect(workflowSets[j]!.has(a)).toBe(false);
        for (const a of roleSets[i]!) expect(roleSets[j]!.has(a)).toBe(false);
        for (const a of capSets[i]!) expect(capSets[j]!.has(a)).toBe(false);
      }
    }
    expect(wholesale.domain.business.domain).not.toBe(physio.domain.business.domain);
    expect(physio.domain.business.domain).not.toBe(joinery.domain.business.domain);
    expect(wholesale.domain.entities.map((e) => e.id)).toContain("purchase_order");
    expect(physio.domain.entities.map((e) => e.id)).toContain("appointment");
    expect(joinery.domain.entities.map((e) => e.id)).toContain("commission");
  });

  test("ownership, relationships, workflows and unresolved decisions fail closed", () => {
    const base = fixture("wholesale");

    const badOwner = fixture("wholesale");
    badOwner.domain.entities[0]!.ownership.writableBy = ["inventory"];
    badOwner.domain.entities[0]!.ownership.ownerContext = "purchasing";
    expect(validateDomainModel(badOwner.domain).ok).toBe(false);

    const orphanContext = fixture("wholesale");
    orphanContext.domain.entities[0]!.context = "missing-context";
    expect(validateDomainModel(orphanContext.domain).ok).toBe(false);

    const badField = fixture("wholesale");
    badField.domain.entities[0]!.fields.push({
      key: "supplier",
      label: "Supplier",
      type: "relation",
      relationTo: "nonexistent",
    });
    expect(validateDomainModel(badField.domain).ok).toBe(false);

    const badWorkflow = fixture("wholesale");
    badWorkflow.domain.workflows[0]!.transitions.push({ from: "ordered", to: "ghost" });
    expect(validateDomainModel(badWorkflow.domain).ok).toBe(false);

    const badRule = fixture("wholesale");
    badRule.domain.rules[0]!.entity = "ghost";
    expect(validateDomainModel(badRule.domain).ok).toBe(false);

    const unresolved = fixture("wholesale");
    unresolved.domain.capabilities.push({
      id: "cap-returns",
      name: "Customer returns",
      description: "Return handling policy is not yet decided.",
      context: "sales",
      priority: "must",
      provenance: { source: "unresolved", requirementRefs: ["req-role-views"] },
    });
    expect(validateDomainModel(unresolved.domain).ok).toBe(false);
    unresolved.domain.unresolvedDecisions = [
      {
        id: "returns-policy",
        question: "How should wholesale returns be authorized and restocked?",
        context: "sales",
        affects: ["capability:cap-returns"],
        requirementRefs: ["req-role-views"],
      },
    ];
    expect(validateDomainModel(unresolved.domain).ok).toBe(true);

    const inferredNoRef = fixture("wholesale");
    inferredNoRef.domain.entities[0]!.provenance = { source: "inferred", requirementRefs: [] };
    expect(validateDomainModel(inferredNoRef.domain).ok).toBe(false);

    const baseValid = validateDomainModel(base.domain);
    expect(baseValid.ok).toBe(true);
    expect(base.domain.entities[0]!.ownership.ownerContext).toBe("inventory");
    expect(base.domain.entities[0]!.ownership.invariants.length).toBeGreaterThan(0);
  });

  test("domain model is independent of baseline features", () => {
    const domain = getDomainArchitectureFixture("physiotherapy").domain;
    const serialized = JSON.stringify(domain);
    expect(serialized).not.toContain("baseline");
    expect(domain.capabilities.map((c) => c.id)).not.toContain("work-item-management");
    expect(domain.contexts.length).toBeGreaterThan(1);
    // Single-context businesses are valid without artificial context splitting.
    const single = fixture("joinery");
    single.domain.contexts = [single.domain.contexts[0]!];
    for (const cap of single.domain.capabilities) cap.context = single.domain.contexts[0]!.id;
    for (const entity of single.domain.entities) {
      entity.context = single.domain.contexts[0]!.id;
      entity.ownership.ownerContext = single.domain.contexts[0]!.id;
      entity.ownership.readableBy = [single.domain.contexts[0]!.id];
      entity.ownership.writableBy = [single.domain.contexts[0]!.id];
    }
    for (const wf of single.domain.workflows) wf.context = single.domain.contexts[0]!.id;
    for (const rule of single.domain.rules) rule.context = single.domain.contexts[0]!.id;
    expect(validateDomainModel(single.domain).ok).toBe(true);
  });
});

describe("capability mapping", () => {
  test("all fixtures validate with five dispositions and completeness", () => {
    for (const fixtureInput of DOMAIN_ARCHITECTURE_FIXTURES) {
      const result = validateCapabilityMapping(fixtureInput.capabilityMapping, {
        domain: fixtureInput.domain,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
      });
      expect(result.ok, result.issues.map((i) => i.message).join("; ")).toBe(true);
    }
    const wholesale = fixture("wholesale");
    const dispositions = wholesale.capabilityMapping.mappings.map((m) => m.disposition);
    expect(dispositions).toContain("introduce");
    expect(dispositions).toContain("reuse");
  });

  test("missing, unknown, excluded-must and unacknowledged reuse fail closed", () => {
    const wholesale = fixture("wholesale");

    const missing = fixture("wholesale");
    missing.capabilityMapping.mappings = missing.capabilityMapping.mappings.filter(
      (m) => m.capabilityId !== "cap-sales-orders"
    );
    expect(
      validateCapabilityMapping(missing.capabilityMapping, {
        domain: missing.domain,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
      }).ok
    ).toBe(false);

    const unknownBaseline = fixture("wholesale");
    unknownBaseline.capabilityMapping.mappings[0]!.baselineCapabilities = ["no-such-capability"];
    expect(
      validateCapabilityMapping(unknownBaseline.capabilityMapping, {
        domain: unknownBaseline.domain,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
      }).ok
    ).toBe(false);

    const unacked = fixture("wholesale");
    const reuseEntry = unacked.capabilityMapping.mappings.find(
      (m) => m.capabilityId === "cap-purchase-documents"
    )!;
    delete reuseEntry.reuseLimitationsAcknowledged;
    const unackedResult = validateCapabilityMapping(unacked.capabilityMapping, {
      domain: unacked.domain,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    });
    expect(unackedResult.ok).toBe(false);
    expect(unackedResult.issues.some((i) => i.message.includes("reuseLimitationsAcknowledged"))).toBe(true);

    const excludedMust = fixture("wholesale");
    const mustEntry = excludedMust.capabilityMapping.mappings.find(
      (m) => m.capabilityId === "cap-supplier-management"
    )!;
    mustEntry.disposition = "exclude";
    mustEntry.destination = "excluded";
    mustEntry.baselineCapabilities = [];
    expect(
      validateCapabilityMapping(excludedMust.capabilityMapping, {
        domain: excludedMust.domain,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
      }).ok
    ).toBe(false);

    const protectedReplace = fixture("wholesale");
    const entry = protectedReplace.capabilityMapping.mappings.find(
      (m) => m.capabilityId === "cap-purchase-documents"
    )!;
    entry.disposition = "replace";
    entry.baselineCapabilities = ["app-spec-runtime"];
    expect(
      validateCapabilityMapping(protectedReplace.capabilityMapping, {
        domain: protectedReplace.domain,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
      }).ok
    ).toBe(false);
    entry.protectedApprovalRef = "approval-123";
    expect(
      validateCapabilityMapping(protectedReplace.capabilityMapping, {
        domain: protectedReplace.domain,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
      }).ok
    ).toBe(true);

    const introduceWithBaseline = fixture("wholesale");
    introduceWithBaseline.capabilityMapping.mappings[0]!.baselineCapabilities = [
      "document-management",
    ];
    expect(
      validateCapabilityMapping(introduceWithBaseline.capabilityMapping, {
        domain: introduceWithBaseline.domain,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
      }).ok
    ).toBe(false);

    expect(wholesale.capabilityMapping.schema).toBe(CAPABILITY_MAPPING_SCHEMA);
    expect(wholesale.capabilityMapping.mappingVersion).toBe(CAPABILITY_MAPPING_VERSION);
    expect(wholesale.domain.schema).toBe(DOMAIN_MODEL_SCHEMA);
    expect(wholesale.domain.domainModelVersion).toBe(DOMAIN_MODEL_VERSION);
  });
});

describe("Layer 3 UI specification and compilation", () => {
  test("UI spec validation rejects invented fields, dangling navigation, direct DB access and unjustified bypasses", () => {
    const wholesale = fixture("wholesale");
    const ctx = {
      domain: wholesale.domain,
      registry: UI_COMPOSITION_REGISTRY,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    };
    expect(validateUiSpec(wholesale.uiSpec, ctx).ok).toBe(true);

    const inventedField = fixture("wholesale");
    inventedField.uiSpec.pages[0]!.sections[1]!.fields = ["made_up_field"];
    const invented = validateUiSpec(inventedField.uiSpec, {
      domain: inventedField.domain,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(invented.ok).toBe(false);
    expect(invented.issues.some((i) => i.message.includes("invented business fields"))).toBe(true);

    const danglingNav = fixture("wholesale");
    danglingNav.uiSpec.navigation[0]!.target = { type: "page", id: "does-not-exist" };
    expect(
      validateUiSpec(danglingNav.uiSpec, {
        domain: danglingNav.domain,
        registry: UI_COMPOSITION_REGISTRY,
      }).ok
    ).toBe(false);

    const danglingCapabilityNav = fixture("wholesale");
    danglingCapabilityNav.uiSpec.navigation[0]!.capability = "cap-missing";
    expect(
      validateUiSpec(danglingCapabilityNav.uiSpec, {
        domain: danglingCapabilityNav.domain,
        registry: UI_COMPOSITION_REGISTRY,
      }).ok
    ).toBe(false);

    const directDb = fixture("wholesale");
    (directDb.uiSpec.pages[0]!.sections[0] as unknown as Record<string, unknown>).dataAccess =
      "direct_db";
    const dbResult = validateUiSpec(directDb.uiSpec, {
      domain: directDb.domain,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(dbResult.ok).toBe(false);
    expect(dbResult.issues.some((i) => i.message.includes("direct database access"))).toBe(true);

    const arbitraryPermission = fixture("wholesale");
    (
      arbitraryPermission.uiSpec.pages[0]!.sections[0] as unknown as Record<string, unknown>
    ).permissionLogic = "role === 'admin'";
    expect(
      validateUiSpec(arbitraryPermission.uiSpec, {
        domain: arbitraryPermission.domain,
        registry: UI_COMPOSITION_REGISTRY,
      }).ok
    ).toBe(false);

    const unknownRole = fixture("wholesale");
    unknownRole.uiSpec.pages[0]!.roles = ["ghost_role"];
    expect(
      validateUiSpec(unknownRole.uiSpec, {
        domain: unknownRole.domain,
        registry: UI_COMPOSITION_REGISTRY,
      }).ok
    ).toBe(false);

    // Custom component without justification fails; with justification passes.
    const unjustified = fixture("wholesale");
    const customPage = unjustified.uiSpec.pages.find((p) => p.id === "restock-board")!;
    customPage.sections[0]!.component = "reorder_heatmap";
    expect(
      validateUiSpec(unjustified.uiSpec, {
        domain: unjustified.domain,
        registry: UI_COMPOSITION_REGISTRY,
      }).ok
    ).toBe(false);
    customPage.customComponents = [
      {
        id: "reorder_heatmap",
        registryEquivalent: "action_toolbar",
        justification: "Shows reorder urgency heatmap not covered by registry components",
      },
    ];
    expect(
      validateUiSpec(unjustified.uiSpec, {
        domain: unjustified.domain,
        registry: UI_COMPOSITION_REGISTRY,
      }).ok
    ).toBe(true);

    // app_spec pages may only use app_spec-renderer components.
    const appSpecCustom = fixture("wholesale");
    appSpecCustom.uiSpec.pages[0]!.sections[0]!.component = "action_toolbar";
    expect(
      validateUiSpec(appSpecCustom.uiSpec, {
        domain: appSpecCustom.domain,
        registry: UI_COMPOSITION_REGISTRY,
      }).ok
    ).toBe(false);
  });

  test("role experience landingPage may target a page or a dashboard", () => {
    const wholesale = fixture("wholesale");
    const ctx = {
      domain: wholesale.domain,
      registry: UI_COMPOSITION_REGISTRY,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    };
    wholesale.uiSpec.roleExperiences[0]!.landingPage = "inventory-overview";
    const validated = validateUiSpec(wholesale.uiSpec, ctx);
    expect(validated.ok, validated.issues.map((i) => i.message).join("; ")).toBe(true);

    const files = buildDomainArchitectureFiles({
      domain: wholesale.domain,
      capabilityMapping: wholesale.capabilityMapping,
      uiSpec: wholesale.uiSpec,
    });
    expect(files.ok, files.issues.map((i) => i.message).join("; ")).toBe(true);
    const graph = files.traceability!;
    expect(validateTraceabilityGraph(graph).ok).toBe(true);
    expect(
      graph.edges.some(
        (e) =>
          e.from === `role:${wholesale.uiSpec.roleExperiences[0]!.role}` &&
          e.to === "dashboard:inventory-overview" &&
          e.relation === "lands_on"
      )
    ).toBe(true);

    const unknown = fixture("wholesale");
    unknown.uiSpec.roleExperiences[0]!.landingPage = "does-not-exist";
    const invalid = validateUiSpec(unknown.uiSpec, {
      domain: unknown.domain,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.issues.some((i) => i.message.includes("unknown page or dashboard"))).toBe(true);
  });

  test("dashboard card filters validate against entity fields and compile into App Spec cards", () => {
    const wholesale = fixture("wholesale");
    wholesale.uiSpec.dashboards[0]!.sections[1]!.card = {
      type: "list",
      entity: "purchase_order",
      limit: 10,
      filter: {
        any: [
          { field: "status", op: "in", value: ["draft", "ordered"] },
          { not: { field: "expected_date", op: "is_empty" } },
        ],
      },
    };
    const validated = validateUiSpec(wholesale.uiSpec, {
      domain: wholesale.domain,
      registry: UI_COMPOSITION_REGISTRY,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    });
    expect(validated.ok, validated.issues.map((i) => i.message).join("; ")).toBe(true);
    const compiled = compileDomainApplication({
      domain: wholesale.domain,
      capabilityMapping: wholesale.capabilityMapping,
      uiSpec: wholesale.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    });
    expect(compiled.ok, compiled.issues.map((i) => i.message).join("; ")).toBe(true);
    const card = compiled.appSpec!.dashboards[0]!.cards[1]!;
    expect(card.filter).toEqual({
      any: [
        { field: "status", op: "in", value: ["draft", "ordered"] },
        { not: { field: "expected_date", op: "is_empty" } },
      ],
    });

    const unknownField = fixture("wholesale");
    unknownField.uiSpec.dashboards[0]!.sections[1]!.card = {
      type: "list",
      entity: "purchase_order",
      filter: { field: "made_up", op: "eq", value: "draft" },
    };
    const badField = validateUiSpec(unknownField.uiSpec, {
      domain: unknownField.domain,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(badField.ok).toBe(false);
    expect(
      badField.issues.some(
        (i) => i.path.endsWith("card.filter.field") && i.message.includes("unknown field")
      )
    ).toBe(true);

    const badOp = fixture("wholesale");
    badOp.uiSpec.dashboards[0]!.sections[1]!.card = {
      type: "list",
      entity: "purchase_order",
      filter: { field: "status", op: "bogus" as never, value: "draft" },
    };
    const invalidOp = validateUiSpec(badOp.uiSpec, {
      domain: badOp.domain,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(invalidOp.ok).toBe(false);
    expect(invalidOp.issues.some((i) => i.message.includes("unknown condition op"))).toBe(true);

    const missingValue = fixture("wholesale");
    missingValue.uiSpec.dashboards[0]!.sections[1]!.card = {
      type: "list",
      entity: "purchase_order",
      filter: { field: "status", op: "in" },
    };
    const invalidValue = validateUiSpec(missingValue.uiSpec, {
      domain: missingValue.domain,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(invalidValue.ok).toBe(false);
    expect(invalidValue.issues.some((i) => i.message.includes("value is required"))).toBe(true);
  });

  test("compiler emits valid App Spec v1 plus explicit custom-frontend requirements and total assignment", () => {
    for (const input of DOMAIN_ARCHITECTURE_FIXTURES) {
      const result = compileDomainApplication({
        domain: input.domain,
        capabilityMapping: input.capabilityMapping,
        uiSpec: input.uiSpec,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
      });
      expect(result.ok, result.issues.map((i) => i.message).join("; ")).toBe(true);
      expect(result.appSpec).not.toBeNull();
      expect(result.unassignedRequirements).toEqual([]);
      expect(result.assignments.length).toBe(input.domain.requirements.length);
      for (const assignment of result.assignments) {
        expect(assignment.destinations.length).toBeGreaterThan(0);
      }
    }

    const wholesale = compileDomainApplication({
      domain: getDomainArchitectureFixture("wholesale").domain,
      capabilityMapping: getDomainArchitectureFixture("wholesale").capabilityMapping,
      uiSpec: getDomainArchitectureFixture("wholesale").uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    });
    expect(wholesale.appSpec!.entities.map((e) => e.key).sort()).toEqual([
      "product",
      "purchase_order",
      "sales_order",
      "stock_movement",
      "supplier",
    ]);
    expect(wholesale.appSpec!.dashboards.map((d) => d.key)).toEqual(["inventory-overview"]);
    expect(wholesale.customFrontend.some((r) => r.id === "page:restock-board")).toBe(true);
    expect(wholesale.customFrontend.some((r) => r.id === "capability:cap-low-stock-alert")).toBe(true);
    expect(wholesale.appSpec!.entities.find((e) => e.key === "purchase_order")!.workflow?.states.map((s) => s.key)).toContain("received");
    const purchaseWorkflow = wholesale.appSpec!.entities.find((e) => e.key === "purchase_order")!.workflow!;
    expect(purchaseWorkflow.transitions.find((t) => t.to === "ordered")?.roles).toEqual(["manager"]);
    // Workflow status is managed by transitions; it must not be required on
    // record creation payloads (the runtime initializes the initial state).
    const purchaseStatus = wholesale.appSpec!.entities
      .find((e) => e.key === "purchase_order")!
      .fields.find((f) => f.key === "status");
    expect(purchaseStatus?.type).toBe("select");
    expect(purchaseStatus?.required).not.toBe(true);
    expect(purchaseStatus?.options).toEqual(
      expect.arrayContaining(["draft", "ordered", "received", "cancelled"])
    );

    const physio = compileDomainApplication({
      domain: getDomainArchitectureFixture("physiotherapy").domain,
      capabilityMapping: getDomainArchitectureFixture("physiotherapy").capabilityMapping,
      uiSpec: getDomainArchitectureFixture("physiotherapy").uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    });
    expect(physio.ok).toBe(true);
    expect(physio.customFrontend.some((r) => r.id === "page:today-visits")).toBe(true);
    expect(physio.appSpec!.entities.find((e) => e.key === "appointment")!.views.some((v) => v.type === "calendar")).toBe(true);

    const joinery = compileDomainApplication({
      domain: getDomainArchitectureFixture("joinery").domain,
      capabilityMapping: getDomainArchitectureFixture("joinery").capabilityMapping,
      uiSpec: getDomainArchitectureFixture("joinery").uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    });
    expect(joinery.ok).toBe(true);
    expect(joinery.customFrontend.some((r) => r.id === "page:workshop-floor")).toBe(true);
  });

  test("unsupported semantics are explicit, not silently dropped", () => {
    const wholesale = fixture("wholesale");
    // Second workflow on the same entity is not expressible in App Spec v1.
    wholesale.domain.workflows.push({
      id: "po-amendment",
      name: "Purchase order amendment workflow",
      entity: "purchase_order",
      context: "purchasing",
      initial: "requested",
      states: [
        { key: "requested", label: "Requested", category: "not_started" },
        { key: "amended", label: "Amended", category: "done" },
      ],
      transitions: [{ from: "requested", to: "amended" }],
      capabilities: ["cap-purchase-orders"],
      provenance: { source: "customer_stated", requirementRefs: ["req-purchase-orders"] },
    });
    // Platform-unsupported and unresolved pages remain explicit destinations.
    wholesale.uiSpec.pages.push({
      id: "route-optimizer",
      domainContext: "inventory",
      purpose: "Optimize delivery routes across warehouses.",
      roles: ["warehouse_manager"],
      capabilities: ["cap-low-stock-alert"],
      archetype: "role-landing",
      expressibility: "platform_unsupported",
      sections: [],
      requirementRefs: ["req-stock-visibility"],
    });
    wholesale.uiSpec.pages.push({
      id: "returns-review",
      domainContext: "sales",
      purpose: "Review wholesale returns (policy unresolved).",
      roles: ["owner"],
      capabilities: [],
      archetype: "list-workspace",
      expressibility: "unresolved",
      sections: [],
      requirementRefs: [],
    });
    const result = compileDomainApplication({
      domain: wholesale.domain,
      capabilityMapping: wholesale.capabilityMapping,
      uiSpec: wholesale.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    });
    expect(result.ok, result.issues.map((i) => i.message).join("; ")).toBe(true);
    expect(result.customFrontend.some((r) => r.id === "workflow:po-amendment")).toBe(true);
    expect(result.workflowDecisions.find((d) => d.workflowId === "po-amendment")?.destination).toBe("custom_frontend");
    expect(result.platformExtensions.some((r) => r.id === "page:route-optimizer")).toBe(true);
    expect(result.unresolved.some((r) => r.id === "page:returns-review")).toBe(true);
  });

  test("malformed compile inputs return validation issues instead of throwing", () => {
    const result = compileDomainApplication({
      domain: { requirements: [] } as never,
      capabilityMapping: { mappings: [] } as never,
      uiSpec: {} as never,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
    });
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.appSpec).toBeNull();
    expect(() =>
      compileDomainApplication({
        domain: {} as never,
        capabilityMapping: {} as never,
        uiSpec: {} as never,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
      })
    ).not.toThrow();
  });
});

describe("traceability and artifact ownership", () => {
  test("traceability graph is bidirectional and sealed artifacts detect tampering", () => {
    const wholesale = getDomainArchitectureFixture("wholesale");
    const files = buildDomainArchitectureFiles(
      {
        domain: wholesale.domain,
        capabilityMapping: wholesale.capabilityMapping,
        uiSpec: wholesale.uiSpec,
      },
      { sourceRevision: "iteration-7" }
    );
    expect(files.ok, files.issues.map((i) => i.message).join("; ")).toBe(true);
    expect(Object.keys(files.files).sort()).toEqual([...DOMAIN_ARTIFACT_PATHS_ALL].sort());
    for (const path of DOMAIN_ARTIFACT_PATHS_ALL) {
      const artifact = files.parsedFiles[path] as Record<string, unknown>;
      expect(artifact.owner).toBe("pipeline");
      expect(artifact.sourceRevision).toBe("iteration-7");
      expect(artifact.integrity).toBeDefined();
    }
    const graph = files.traceability!;
    expect(validateTraceabilityGraph(graph).ok).toBe(true);
    const fromReq = forwardTrace(graph, "req:req-stock-visibility");
    expect(fromReq).toContain("capability:cap-inventory-health");
    expect(fromReq).toContain("page:inventory-health");
    expect(fromReq).toContain("app_spec_entity:product");
    expect(fromReq).toContain("impl:page:restock-board");
    expect(fromReq).toContain("baseline:document-management");
    const back = backwardTrace(graph, "page:inventory-health");
    expect(back).toContain("req:req-stock-visibility");
    expect(requirementsForNode(graph, "page:purchase-orders")).toEqual(["req-purchase-orders"]);
    // Role-based requirements do not leak into the sales page's upstream set.
    expect(requirementsForNode(graph, "page:sales-orders")).toEqual(["req-sales-orders"]);
    expect(requirementsForNode(graph, "page:inventory-health")).toContain("req-stock-visibility");
    const index = traceabilityNodeIndex(graph);
    expect(index.get("mapping:map-cap-purchase-documents")?.kind).toBe("mapping");

    // Sealed sidecars validate as a bundle; tampering breaks the seal.
    const sealedBundle = {
      domain: files.parsedFiles[DOMAIN_ARTIFACT_PATHS.domain],
      capabilityMapping: files.parsedFiles[DOMAIN_ARTIFACT_PATHS.capabilityMapping],
      uiSpec: files.parsedFiles[DOMAIN_ARTIFACT_PATHS.uiSpec],
    };
    expect(validateDomainArchitectureBundle(sealedBundle).ok).toBe(true);
    const tampered = clone(sealedBundle);
    (tampered.uiSpec as { application: { name: string } }).application.name = "Tampered";
    const tamperedValidation = validateDomainArchitectureBundle(tampered);
    expect(tamperedValidation.ok).toBe(false);
    expect(tamperedValidation.issues.some((i) => i.message.includes("integrity"))).toBe(true);

    // Gate comparison: matching committed files pass, modified/missing fail.
    const matching = compareDomainArchitectureFiles(files.parsedFiles, files.parsedFiles);
    expect(matching.ok).toBe(true);
    const modified: Record<string, unknown | null> = { ...files.parsedFiles };
    modified[DOMAIN_ARTIFACT_PATHS.uiSpec] = {
      ...(modified[DOMAIN_ARTIFACT_PATHS.uiSpec] as Record<string, unknown>),
      uiSpecVersion: "9.9.9",
    };
    const diff = compareDomainArchitectureFiles(modified, files.parsedFiles);
    expect(diff.ok).toBe(false);
    expect(diff.issues[0]!.path).toBe(DOMAIN_ARTIFACT_PATHS.uiSpec);
    const missing: Record<string, unknown | null> = { ...files.parsedFiles };
    delete (missing as Record<string, unknown>)[DOMAIN_ARTIFACT_PATHS.domain];
    const missingResult = compareDomainArchitectureFiles(missing, files.parsedFiles);
    expect(missingResult.ok).toBe(false);
    expect(missingResult.issues.some((i) => i.message.includes("missing"))).toBe(true);
  });

  test("dashboard traceability edges use the compiler's truncated App Spec key", () => {
    const wholesale = fixture("wholesale");
    const longId = `inventory-overview-${"x".repeat(52)}`;
    expect(longId.length).toBeGreaterThan(64);
    expect(longId.length).toBeLessThanOrEqual(80);
    const dashboard = wholesale.uiSpec.dashboards.find((d) => d.id === "inventory-overview")!;
    dashboard.id = longId;
    const nav = wholesale.uiSpec.navigation.find((n) => n.id === "nav-overview")!;
    nav.target = { type: "dashboard", id: longId };
    const files = buildDomainArchitectureFiles({
      domain: wholesale.domain,
      capabilityMapping: wholesale.capabilityMapping,
      uiSpec: wholesale.uiSpec,
    });
    expect(files.ok, files.issues.map((i) => i.message).join("; ")).toBe(true);
    expect(files.compilation?.compiledDashboardIds).toEqual([longId]);
    expect(files.compilation?.appSpec?.dashboards[0]?.key).toBe(longId.slice(0, 64));
    expect(validateTraceabilityGraph(files.traceability!).ok).toBe(true);
    const edge = files.traceability!.edges.find(
      (e) => e.from === `dashboard:${longId}` && e.relation === "compiled_to"
    );
    expect(edge?.to).toBe(`app_spec_dashboard:${longId.slice(0, 64)}`);
  });
});

describe("independent evaluation and negative controls", () => {
  test("structural evaluation passes on all fixtures and is deterministic", () => {
    for (const input of DOMAIN_ARCHITECTURE_FIXTURES) {
      const report = evaluateDomainArchitecture({
        domain: input.domain,
        capabilityMapping: input.capabilityMapping,
        uiSpec: input.uiSpec,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
        registry: UI_COMPOSITION_REGISTRY,
      });
      expect(report.structuralValidation.ok).toBe(true);
      expect(report.domainToUiTraceability.structuralCoverage).toBe(100);
      expect(report.domainToUiTraceability.missingRequirements).toEqual([]);
      expect(report.uiQuality.dimensions.domain_alignment.status).toBe("pass");
      expect(report.uiQuality.dimensions.composition.status).toBe("pass");
      expect(report.baselineIntegrity.status).toBe("pass");
      expect(report.ok, JSON.stringify(report, null, 2)).toBe(true);
      const repeat = evaluateDomainArchitecture({
        domain: input.domain,
        capabilityMapping: input.capabilityMapping,
        uiSpec: input.uiSpec,
        catalogue: BASELINE_CAPABILITY_CATALOGUE,
        registry: UI_COMPOSITION_REGISTRY,
      });
      expect(repeat).toEqual(report);
    }
    expect(UI_SPEC_SCHEMA).toBe("veyra-ui-spec-1");
    expect(UI_SPEC_VERSION).toBe("1.0.0");
  });

  test("domain-to-UI traceability coverage uses validated requirements / applicable requirements", () => {
    const wholesale = getDomainArchitectureFixture("wholesale");
    const report = evaluateDomainArchitecture({
      domain: wholesale.domain,
      capabilityMapping: wholesale.capabilityMapping,
      uiSpec: wholesale.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
      workflowEvidence: [
        { id: "wf-inventory", kind: "workflow", passed: true, requirementRefs: ["req-stock-visibility", "req-purchase-orders"] },
        { id: "wf-sales", kind: "workflow", passed: false, requirementRefs: ["req-sales-orders"] },
      ],
    });
    const total = wholesale.domain.requirements.length;
    expect(report.domainToUiTraceability.totalRequirements).toBe(total);
    expect(report.domainToUiTraceability.validatedRequirements.sort()).toEqual(
      ["req-purchase-orders", "req-stock-visibility"].sort()
    );
    expect(report.domainToUiTraceability.validatedCoverage).toBeCloseTo((2 / total) * 100, 5);
    expect(report.domainToUiTraceability.status).toBe("fail");

    const passing = evaluateDomainArchitecture({
      domain: wholesale.domain,
      capabilityMapping: wholesale.capabilityMapping,
      uiSpec: wholesale.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
      workflowEvidence: [
        {
          id: "wf-all",
          kind: "workflow",
          passed: true,
          requirementRefs: wholesale.domain.requirements.map((r) => r.id),
        },
      ],
    });
    expect(passing.domainToUiTraceability.validatedCoverage).toBe(100);
    expect(passing.domainToUiTraceability.status).toBe("pass");
  });

  test("domain fidelity and reuse precision compare against evaluator references and judgments", () => {
    const wholesale = getDomainArchitectureFixture("wholesale");
    const perfect = evaluateDomainArchitecture({
      domain: wholesale.domain,
      capabilityMapping: wholesale.capabilityMapping,
      uiSpec: wholesale.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
      referenceDomain: {
        capabilities: [
          { id: "cap-inventory-health", name: "Inventory health", priority: "must" },
          { name: "Purchase order management", priority: "must" },
        ],
        entities: [
          { id: "product", name: "Product" },
          { id: "purchase_order", name: "Purchase order" },
        ],
        workflows: [{ name: "Purchase order lifecycle", entity: "purchase_order" }],
      },
      reuseJudgments: [
        { capabilityId: "cap-purchase-documents", baselineCapabilityId: "document-management", fits: true },
      ],
    });
    expect(perfect.domainFidelity.status).toBe("pass");
    expect(perfect.domainFidelity.score).toBe(1);
    expect(perfect.capabilityMapping.status).toBe("pass");
    expect(perfect.capabilityMapping.reusePrecision).toBe(1);

    const missedMust = evaluateDomainArchitecture({
      domain: wholesale.domain,
      capabilityMapping: wholesale.capabilityMapping,
      uiSpec: wholesale.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
      referenceDomain: {
        capabilities: [
          { name: "Inventory health", priority: "must" },
          { name: "Payroll processing", priority: "must" },
        ],
        entities: [{ name: "Product" }],
      },
    });
    expect(missedMust.domainFidelity.status).toBe("fail");
    expect(missedMust.domainFidelity.mustCapabilitiesMatched).toBe(false);

    const unfit = evaluateDomainArchitecture({
      domain: wholesale.domain,
      capabilityMapping: wholesale.capabilityMapping,
      uiSpec: wholesale.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
      reuseJudgments: [
        { capabilityId: "cap-purchase-documents", baselineCapabilityId: "document-management", fits: false },
      ],
    });
    expect(unfit.capabilityMapping.status).toBe("fail");
    expect(unfit.capabilityMapping.reusePrecision).toBe(0);
  });

  test("negative controls fail: generic UI with unimplemented requirement, unjustified reuse, invented fields", () => {
    // Generic baseline-style UI: requirement only mapped as capability, never realized in UI/workflow.
    const input = fixture("wholesale");
    input.domain.requirements.push({
      id: "req-unrealized",
      statement: "Some requirement is only nominally mapped to a capability with no UI/workflow.",
      priority: "must",
    });
    input.domain.capabilities.push({
      id: "cap-unrealized",
      name: "Unrealized capability",
      description: "Has no page, entity, workflow or rule.",
      context: "inventory",
      priority: "should",
      provenance: { source: "customer_stated", requirementRefs: ["req-unrealized"] },
    });
    input.capabilityMapping.mappings.push({
      id: "map-cap-unrealized",
      capabilityId: "cap-unrealized",
      disposition: "reuse",
      baselineCapabilities: ["search-infrastructure"],
      destination: "app_spec",
      rationale: "Nominally reuse search without implementing any domain UI.",
      requirementRefs: ["req-unrealized"],
      reuseLimitationsAcknowledged: true,
    });
    const report = evaluateDomainArchitecture({
      domain: input.domain,
      capabilityMapping: input.capabilityMapping,
      uiSpec: input.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(report.domainToUiTraceability.missingRequirements).toContain("req-unrealized");
    expect(report.domainToUiTraceability.status).toBe("fail");
    expect(report.ok).toBe(false);

    // Wrong reuse: unacknowledged reuse limitation.
    const badReuse = fixture("wholesale");
    const reuse = badReuse.capabilityMapping.mappings.find(
      (m) => m.capabilityId === "cap-purchase-documents"
    )!;
    delete reuse.reuseLimitationsAcknowledged;
    const badReuseReport = evaluateDomainArchitecture({
      domain: badReuse.domain,
      capabilityMapping: badReuse.capabilityMapping,
      uiSpec: badReuse.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(badReuseReport.structuralValidation.ok).toBe(false);
    expect(badReuseReport.ok).toBe(false);

    // Invented field fails UI quality/domain alignment.
    const invented = fixture("wholesale");
    invented.uiSpec.pages[0]!.sections[1]!.fields = ["invented_business_field"];
    const inventedReport = evaluateDomainArchitecture({
      domain: invented.domain,
      capabilityMapping: invented.capabilityMapping,
      uiSpec: invented.uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(inventedReport.structuralValidation.ok).toBe(false);
    expect(inventedReport.uiQuality.dimensions.domain_alignment.status).toBe("fail");
    expect(inventedReport.ok).toBe(false);

    // Behavior evidence can fail a structurally passing dimension.
    const behavior = evaluateDomainArchitecture({
      domain: getDomainArchitectureFixture("wholesale").domain,
      capabilityMapping: getDomainArchitectureFixture("wholesale").capabilityMapping,
      uiSpec: getDomainArchitectureFixture("wholesale").uiSpec,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
      uiBehaviorEvidence: {
        accessibility: { passed: false, evidence: ["keyboard trap in restock board"] },
      },
    });
    expect(behavior.uiQuality.dimensions.accessibility.status).toBe("fail");
    expect(behavior.ok).toBe(false);
  });

  test("malformed evaluation inputs report validation failures instead of throwing", () => {
    const report = evaluateDomainArchitecture({
      domain: {} as never,
      capabilityMapping: {} as never,
      uiSpec: {} as never,
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(report.ok).toBe(false);
    expect(report.structuralValidation.ok).toBe(false);
    expect(report.structuralValidation.issues.length).toBeGreaterThan(0);
    expect(report.domainToUiTraceability.status).toBe("not_evaluated");
    expect(report.uiQuality.dimensions.domain_alignment.status).toBe("fail");
    expect(report.baselineIntegrity.status).toBe("fail");
  });
});

describe("Phase 6 incremental regeneration impact", () => {
  test("domain change updates only related UI/workflows and lists unaffected areas", () => {
    const previous = getDomainArchitectureFixture("wholesale");
    const next = fixture("wholesale");
    next.uiSpec.pages.find((p) => p.id === "inventory-health")!.purpose =
      "Monitor stock health and product records with replenishment status.";
    const result = planIncrementalRegeneration({
      previous: {
        domain: previous.domain,
        capabilityMapping: previous.capabilityMapping,
        uiSpec: previous.uiSpec,
      },
      next: {
        domain: next.domain,
        capabilityMapping: next.capabilityMapping,
        uiSpec: next.uiSpec,
      },
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(result.ok, result.issues.map((i) => i.message).join("; ")).toBe(true);
    const plan = result.plan!;
    expect(plan.changed.pages).toEqual(["inventory-health"]);
    expect(plan.impacted.pages).toEqual(["inventory-health"]);
    expect(plan.unaffected.pages).toContain("purchase-orders");
    expect(plan.unaffected.pages).toContain("sales-orders");
    expect(plan.affectedRequirementRefs).toContain("req-stock-visibility");
    expect(plan.regressionRequirementRefs).toContain("req-stock-visibility");
    expect(plan.regenerationTargets.pages).toEqual(["inventory-health"]);
  });

  test("capability or entity change scopes impacted pages and compiled App Spec artifacts", () => {
    const previous = getDomainArchitectureFixture("wholesale");
    const next = fixture("wholesale");
    next.domain.capabilities.find((c) => c.id === "cap-sales-orders")!.description =
      "Capture, confirm and fulfil wholesale customer sales orders with dispatch tracking.";
    const result = planIncrementalRegeneration({
      previous: {
        domain: previous.domain,
        capabilityMapping: previous.capabilityMapping,
        uiSpec: previous.uiSpec,
      },
      next: {
        domain: next.domain,
        capabilityMapping: next.capabilityMapping,
        uiSpec: next.uiSpec,
      },
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(result.ok).toBe(true);
    const plan = result.plan!;
    expect(plan.impacted.capabilities).toContain("cap-sales-orders");
    expect(plan.impacted.pages).toContain("sales-orders");
    expect(plan.impacted.workflows).toContain("so-lifecycle");
    expect(plan.unaffected.pages).toContain("inventory-health");
    expect(plan.unaffected.pages).toContain("purchase-orders");
    expect(plan.unaffected.capabilities).toContain("cap-inventory-health");
    expect(plan.affectedRequirementRefs).toContain("req-sales-orders");
    expect(plan.impacted.appSpecEntities).toContain("sales_order");

    const entityChange = fixture("wholesale");
    entityChange.domain.entities.find((e) => e.id === "supplier")!.fields.push({
      key: "payment_terms",
      label: "Payment terms",
      type: "text",
    });
    const entityPlan = planIncrementalRegeneration({
      previous: {
        domain: previous.domain,
        capabilityMapping: previous.capabilityMapping,
        uiSpec: previous.uiSpec,
      },
      next: {
        domain: entityChange.domain,
        capabilityMapping: entityChange.capabilityMapping,
        uiSpec: entityChange.uiSpec,
      },
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(entityPlan.ok).toBe(true);
    expect(entityPlan.plan!.impacted.entities).toEqual(["supplier"]);
    expect(entityPlan.plan!.impacted.pages).toEqual(["suppliers"]);
    expect(entityPlan.plan!.impacted.appSpecEntities).toEqual(["supplier"]);
    expect(entityPlan.plan!.unaffected.pages).toContain("purchase-orders");
    expect(entityPlan.plan!.unaffected.pages).toContain("inventory-health");
  });

  test("workflow and rule changes propagate to entity pages and dashboards", () => {
    const previous = getDomainArchitectureFixture("wholesale");
    const next = fixture("wholesale");
    const workflow = next.domain.workflows.find((w) => w.id === "po-lifecycle")!;
    workflow.states.push({ key: "on_hold", label: "On hold", category: "active" });
    workflow.transitions.push({ from: "ordered", to: "on_hold", roles: ["purchasing_manager"] });
    const result = planIncrementalRegeneration({
      previous: {
        domain: previous.domain,
        capabilityMapping: previous.capabilityMapping,
        uiSpec: previous.uiSpec,
      },
      next: {
        domain: next.domain,
        capabilityMapping: next.capabilityMapping,
        uiSpec: next.uiSpec,
      },
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(result.ok, result.issues.map((i) => i.message).join("; ")).toBe(true);
    const plan = result.plan!;
    expect(plan.changed.workflows).toEqual(["po-lifecycle"]);
    expect(plan.impacted.entities).toContain("purchase_order");
    expect(plan.impacted.pages).toContain("purchase-orders");
    expect(plan.impacted.dashboards).toContain("inventory-overview");
    expect(plan.impacted.appSpecDashboards).toContain("inventory-overview");
    expect(plan.unaffected.pages).not.toContain("purchase-orders");

    const ruleNext = fixture("wholesale");
    ruleNext.domain.rules.find((r) => r.id === "reorder-rule")!.description =
      "Products at or below the reorder threshold must appear on the restock board.";
    const ruleResult = planIncrementalRegeneration({
      previous: {
        domain: previous.domain,
        capabilityMapping: previous.capabilityMapping,
        uiSpec: previous.uiSpec,
      },
      next: {
        domain: ruleNext.domain,
        capabilityMapping: ruleNext.capabilityMapping,
        uiSpec: ruleNext.uiSpec,
      },
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(ruleResult.ok, ruleResult.issues.map((i) => i.message).join("; ")).toBe(true);
    expect(ruleResult.plan!.impacted.dashboards).toContain("inventory-overview");
    expect(ruleResult.plan!.impacted.pages).toContain("inventory-health");
    expect(ruleResult.plan!.unaffected.pages).not.toContain("inventory-health");
  });

  test("incremental App Spec dashboards include only compiled dashboards with compiler keys", () => {
    const previous = fixture("wholesale");
    const customDashboard = {
      id: "custom-ops",
      name: "Custom ops",
      purpose: "Custom ops dashboard",
      roles: ["owner"],
      capabilities: ["cap-inventory-health"],
      expressibility: "custom_frontend" as const,
      sections: [
        {
          id: "ops",
          component: "action_toolbar",
          source: "inventory.ops",
          dataAccess: "domain_service" as const,
        },
      ],
      requirementRefs: ["req-stock-visibility"],
    };
    previous.uiSpec.dashboards.push(customDashboard);
    const next = fixture("wholesale");
    next.uiSpec.dashboards.push({
      ...customDashboard,
      sections: customDashboard.sections.map((section) => ({ ...section })),
      requirementRefs: [...customDashboard.requirementRefs],
      roles: [...customDashboard.roles],
      capabilities: [...customDashboard.capabilities],
      purpose: "Custom ops dashboard v2",
    });
    const result = planIncrementalRegeneration({
      previous: {
        domain: previous.domain,
        capabilityMapping: previous.capabilityMapping,
        uiSpec: previous.uiSpec,
      },
      next: {
        domain: next.domain,
        capabilityMapping: next.capabilityMapping,
        uiSpec: next.uiSpec,
      },
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(result.ok, result.issues.map((i) => i.message).join("; ")).toBe(true);
    expect(result.plan!.impacted.dashboards).toEqual(["custom-ops"]);
    expect(result.plan!.impacted.appSpecDashboards).toEqual([]);

    const longPrev = fixture("wholesale");
    const longId = `inventory-overview-${"x".repeat(52)}`;
    longPrev.uiSpec.dashboards[0]!.id = longId;
    longPrev.uiSpec.navigation.find((n) => n.id === "nav-overview")!.target = {
      type: "dashboard",
      id: longId,
    };
    const longNext = clone(longPrev);
    longNext.uiSpec.dashboards[0]!.purpose =
      "Monitor product stock counts and open purchase orders v2.";
    const longResult = planIncrementalRegeneration({
      previous: {
        domain: longPrev.domain,
        capabilityMapping: longPrev.capabilityMapping,
        uiSpec: longPrev.uiSpec,
      },
      next: {
        domain: longNext.domain,
        capabilityMapping: longNext.capabilityMapping,
        uiSpec: longNext.uiSpec,
      },
      catalogue: BASELINE_CAPABILITY_CATALOGUE,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(longResult.ok, longResult.issues.map((i) => i.message).join("; ")).toBe(true);
    expect(longResult.plan!.impacted.dashboards).toEqual([longId]);
    expect(longResult.plan!.impacted.appSpecDashboards).toEqual([longId.slice(0, 64)]);
  });
});

describe("validation diagnostics", () => {
  test("unknown domain field properties fail closed and name the allowed keys", () => {
    const wholesale = fixture("wholesale");
    (wholesale.domain.entities[0]!.fields[0] as unknown as Record<string, unknown>).default = "x";
    const result = validateDomainModel(wholesale.domain);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((i) => i.path.endsWith(".default"));
    expect(issue?.message).toContain('unknown property "default"');
    expect(issue?.message).toContain("key, label, type, required, options, relationTo, multiple");
  });

  test("non-object page view shapes fail closed", () => {
    const wholesale = fixture("wholesale");
    const page = wholesale.uiSpec.pages.find((p) => p.entity) ?? wholesale.uiSpec.pages[0]!;
    (page as unknown as Record<string, unknown>).view = "table";
    const result = validateUiSpec(wholesale.uiSpec, {
      domain: wholesale.domain,
      registry: UI_COMPOSITION_REGISTRY,
    });
    expect(result.ok).toBe(false);
    expect(
      result.issues.some(
        (i) => i.path.endsWith(".view") && i.message.includes("must be an object")
      )
    ).toBe(true);
  });
});

