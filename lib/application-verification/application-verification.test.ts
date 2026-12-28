import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { BrowserAction, UiAssertion, Scenario, VerificationBinding } from "./contracts";
import type {
  BrowserActionOutcome,
  BrowserActorSession,
  BrowserActorSessionFactory,
  BrowserDiagnostics,
  BrowserObservation,
  InteractionEvent,
} from "./browser-executor";
import { validateScenario } from "./scenario-validation";
import { InMemoryStateConnector } from "./state-connector";
import { evaluateStateAssertions, stateSnapshotDigest, changedRecords } from "./oracle";
import { EvidenceStore } from "./evidence";
import { runScenario, type CandidateEnvironmentProvider, type OperationAttemptResult } from "./execution";
import { APPLICATION_EVALUATOR_VERSION, evaluateVerification } from "./evaluator";
import { ORACLE_VERSION } from "./oracle";
import { computeBusinessCoverage } from "./coverage";
import { selectRegressionScenarios } from "./regression";
import {
  evaluatePromotionVerification,
  evaluateSuitePromotion,
  resolveVerificationMode,
  verificationCorrectionTask,
} from "./pipeline-integration";
import { runSimulatedUser, ScriptedSimulationModel } from "./simulation";
import type { StateRecord } from "./contracts";

const tempDirs: string[] = [];

function evidenceStore(): EvidenceStore {
  const dir = mkdtempSync(join(tmpdir(), "veyra-verification-test-"));
  tempDirs.push(dir);
  return new EvidenceStore(dir);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BINDING: VerificationBinding = {
  candidateRevision: "a".repeat(40),
  baseCommit: "b".repeat(40),
  domainBundleDigest: "sha256:domain",
  appSpecDigest: "sha256:app-spec",
  scenarioSuiteDigest: "sha256:suite",
  datasetIdentity: "dataset:wholesale:seed-1",
  oracleVersion: ORACLE_VERSION,
  evaluatorVersion: APPLICATION_EVALUATOR_VERSION,
};

function seedRecords(): StateRecord[] {
  return [
    {
      entity: "product",
      id: "p1",
      data: { name: "House Blend", stock_level: 10, reorder_threshold: 3, unit_price: 22, sku: "HB-1" },
    },
  ];
}

export function baseScenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    schema: "veyra-application-scenario-1",
    schemaVersion: 1,
    id: "wholesale-order-workflow",
    version: "1.0.0",
    domain: "Wholesale distribution",
    title: "Create a wholesale order and reserve stock",
    objective: "A sales coordinator records a customer order and stock reflects the reservation.",
    kind: "multi_step_workflow",
    executionMode: "deterministic",
    severity: "high",
    actors: [
      {
        id: "coordinator",
        role: "sales_coordinator",
        permissions: ["sales_order.create"],
        credentialRef: "fixture:sales",
      },
    ],
    preconditions: [{ id: "pre-1", kind: "dataset", description: "Known wholesale seed data", required: true }],
    initialData: [
      {
        id: "ds-1",
        datasetRef: "dataset:wholesale:seed-1",
        description: "One product with stock 10 and reorder threshold 3",
        entities: ["product", "sales_order"],
      },
    ],
    steps: [
      { id: "s1", actor: "coordinator", intent: "Open the order screen", action: { type: "navigate", target: { navigation: "New Order" } } },
      { id: "s2", actor: "coordinator", intent: "Enter customer", action: { type: "fill", target: { label: "Customer name" }, value: "Harborview Bistro" } },
      { id: "s3", actor: "coordinator", intent: "Create the order", action: { type: "activate", target: { role: "button", name: "Create order" } } },
    ],
    expectedState: [
      {
        id: "order-created",
        kind: "entity_exists",
        description: "A draft order exists for the customer",
        entity: "sales_order",
        match: { customer_name: "Harborview Bistro", status: "draft" },
      },
      {
        id: "stock-reserved",
        kind: "field_equals",
        description: "Product stock is reduced by the ordered quantity",
        entity: "product",
        match: { name: "House Blend" },
        field: "stock_level",
        value: 8,
        severity: "critical",
      },
    ],
    unchangedState: [
      {
        id: "threshold-unchanged",
        kind: "unchanged",
        description: "Reorder threshold is untouched",
        entity: "product",
        match: { name: "House Blend" },
        fields: ["reorder_threshold", "unit_price"],
      },
    ],
    expectedUi: [
      { id: "ui-orders", kind: "visible_text", description: "Order appears in the list", text: "Harborview Bistro" },
    ],
    evidenceRequirements: [
      { kind: "screenshot", required: true },
      { kind: "interaction_trace", required: true },
      { kind: "state_snapshot_before", required: true },
      { kind: "state_snapshot_after", required: true },
      { kind: "oracle_results", required: true },
    ],
    traceability: {
      requirementRefs: ["req-sales-orders", "req-stock-visibility"],
      domainRefs: {
        capabilities: ["cap-sales-orders"],
        entities: ["sales_order", "product"],
        workflows: ["so-lifecycle"],
        roles: ["sales_coordinator"],
      },
    },
    provenance: {
      author: "evaluator",
      sourceRefs: ["fixture:test-business"],
      reviewStatus: "reviewed",
      reviewer: "test-review",
      authority: "provisional",
    },
    ...overrides,
  };
}

interface MutationPlan {
  createOrder: boolean;
  reduceStock: boolean;
  operationRejected: boolean;
  uiPass: boolean;
  screenshotFails?: boolean;
}

function fakeBrowserFactory(
  getRecords: () => StateRecord[],
  setRecords: (records: StateRecord[]) => void,
  plan: MutationPlan
): BrowserActorSessionFactory {
  return {
    async open(actor) {
      const trace: InteractionEvent[] = [];
      const session: BrowserActorSession = {
        actor,
        async authenticate() {
          trace.push({ at: "t", actorId: actor.id, stepId: "_login", action: "login", status: "ok" });
        },
        async perform(stepId: string, action: BrowserAction): Promise<BrowserActionOutcome> {
          if (action.type === "activate" && action.target.name === "Create order") {
            const records = getRecords().map((record) => ({ ...record, data: { ...record.data } }));
            if (plan.createOrder) {
              records.push({
                entity: "sales_order",
                id: "so-1",
                data: { customer_name: "Harborview Bistro", status: "draft" },
              });
            }
            if (plan.reduceStock) {
              const product = records.find((record) => record.id === "p1");
              if (product) product.data.stock_level = 8;
            }
            setRecords(records);
          }
          trace.push({ at: "t", actorId: actor.id, stepId, action: action.type, status: "ok" });
          return {
            ok: true,
            observation: { url: "http://candidate/app/orders", title: "Orders", text: "Harborview Bistro", elements: [] },
          };
        },
        async checkUi(_assertion: UiAssertion) {
          return { passed: plan.uiPass };
        },
        async observe(): Promise<BrowserObservation> {
          return { url: "http://candidate/app/orders", title: "Orders", text: "Orders", elements: [] };
        },
        async screenshot() {
          if (plan.screenshotFails) throw new Error("screenshot failed");
          return Buffer.from("fake-png");
        },
        events: () => [...trace],
        diagnostics: (): BrowserDiagnostics => ({ consoleErrors: [], failedRequests: [] }),
        async close() {},
      };
      return session;
    },
  };
}

function fakeProvider(
  connector: InMemoryStateConnector,
  plan: MutationPlan,
  opts: { datasetIdentity?: string } = {}
): CandidateEnvironmentProvider {
  return {
    name: "fake-environment",
    async provision() {
      return {
        provider: "fake-environment",
        environmentId: "env-1",
        organizationId: "org-1",
        datasetIdentity: opts.datasetIdentity ?? BINDING.datasetIdentity,
        async attemptOperation(): Promise<OperationAttemptResult> {
          if (!plan.operationRejected && plan.createOrder) {
            const records = seedRecords();
            records.push({
              entity: "sales_order",
              id: "so-op",
              data: { customer_name: "Harborview Bistro", status: "draft" },
            });
            connector.setRecords(records);
          }
          return { rejected: plan.operationRejected, status: plan.operationRejected ? 403 : 201 };
        },
        async dispose() {},
      };
    },
  };
}

describe("scenario validation", () => {
  it("validates a well-formed scenario", () => {
    const result = validateScenario(baseScenario(), { mode: "execution" });
    expect(result.ok).toBe(true);
    expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects unknown domain references", () => {
    const result = validateScenario(
      baseScenario({
        traceability: {
          requirementRefs: ["missing-requirement"],
          domainRefs: { entities: ["missing_entity"] },
        },
      }),
      {
        mode: "execution",
        domain: {
          business: { name: "x", description: "x", domain: "x" },
          requirements: [],
          contexts: [],
          capabilities: [],
          entities: [],
          workflows: [],
          roles: [{ id: "sales_coordinator", name: "x", description: "x", capabilities: [], provenance: { source: "brief", requirementRefs: [] } }],
          rules: [],
          owner: "pipeline",
          schema: "veyra-domain-model-1",
          domainModelVersion: "1.0.0",
        },
      }
    );
    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["UNKNOWN_REQUIREMENT_REF", "UNKNOWN_DOMAIN_REF"])
    );
  });

  it("requires expected outcomes and blocks unresolved expectations", () => {
    const missing = validateScenario(baseScenario({ expectedState: [], unchangedState: [], expectedUi: [], businessInvariants: [] }));
    expect(missing.issues.map((issue) => issue.code)).toContain("MISSING_EXPECTED_OUTCOMES");
    const unresolved = validateScenario(
      baseScenario({ unresolvedExpectations: [{ id: "u1", description: "What is the reorder policy?" }] })
    );
    expect(unresolved.ok).toBe(false);
    expect(unresolved.issues.map((issue) => issue.code)).toContain("UNRESOLVED_EXPECTATION");
  });

  it("rejects unreviewed scenarios for execution and provisional scenarios for gate", () => {
    const unreviewed = validateScenario(
      baseScenario({
        provenance: { author: "evaluator", sourceRefs: ["x"], reviewStatus: "candidate", authority: "provisional" },
      })
    );
    expect(unreviewed.issues.map((issue) => issue.code)).toContain("SCENARIO_NOT_REVIEWED");
    const gate = validateScenario(
      baseScenario({
        provenance: {
          author: "evaluator",
          sourceRefs: ["x"],
          reviewStatus: "approved",
          reviewer: "domain-owner",
          approvalDigest: "sha256:abc",
          authority: "provisional",
        },
      }),
      { mode: "gate" }
    );
    expect(gate.issues.map((issue) => issue.code)).toContain("SCENARIO_NOT_AUTHORITATIVE");
  });

  it("rejects invalid actor roles and negative conditions not tied to rejected steps", () => {
    const result = validateScenario(
      baseScenario({
        actors: [{ id: "a", role: "ghost", permissions: [] }],
        negativeConditions: [
          {
            id: "neg",
            description: "must reject",
            stepId: "s1",
            kind: "unauthorized_operation",
            expectedEnforcement: "rejected_by_backend",
          },
        ],
      })
    );
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["NEGATIVE_STEP_NOT_REJECTED"])
    );
  });
});

describe("domain oracle and state comparison", () => {
  it("validates persisted state, unchanged fields and state transitions", () => {
    const connector = new InMemoryStateConnector(seedRecords());
    const read = (records: StateRecord[]) => {
      const local = new InMemoryStateConnector(records);
      // read() is async; tests use direct snapshot object for determinism
      return local.read(["product", "sales_order"], {
        organizationId: "o",
        datasetIdentity: "d",
        capturedAt: "t",
      });
    };
    void connector;
    const after = {
      schema: "veyra-application-state-1" as const,
      datasetIdentity: "d",
      capturedAt: "t2",
      records: [
        { entity: "product", id: "p1", data: { name: "House Blend", stock_level: 8, reorder_threshold: 3 } },
        { entity: "sales_order", id: "so1", data: { customer_name: "Harborview Bistro", status: "fulfilled" } },
      ],
    };
    const before = {
      schema: "veyra-application-state-1" as const,
      datasetIdentity: "d",
      capturedAt: "t1",
      records: [
        { entity: "product", id: "p1", data: { name: "House Blend", stock_level: 10, reorder_threshold: 3 } },
        { entity: "sales_order", id: "so1", data: { customer_name: "Harborview Bistro", status: "confirmed" } },
      ],
    };
    const result = evaluateStateAssertions(
      [
        { id: "a1", kind: "field_equals", description: "stock changed", entity: "product", match: { name: "House Blend" }, field: "stock_level", value: 8 },
        { id: "a2", kind: "unchanged", description: "threshold stable", entity: "product", match: { id: "p1" }, fields: ["reorder_threshold"] },
        { id: "a3", kind: "state_transition", description: "order fulfilled", entity: "sales_order", match: { id: "so1" }, field: "status", from: "confirmed", to: "fulfilled" },
      ],
      after,
      before
    );
    expect(result.ok).toBe(true);
    expect(changedRecords(before, after).length).toBe(2);
    expect(stateSnapshotDigest(after)).toBe(stateSnapshotDigest(after));
    void read;
  });

  it("detects changed state, missing relationships and failed invariants", () => {
    const snapshot = {
      schema: "veyra-application-state-1" as const,
      datasetIdentity: "d",
      capturedAt: "t",
      records: [{ entity: "product", id: "p1", data: { name: "House Blend", stock_level: 10 } }],
    };
    const result = evaluateStateAssertions(
      [
        { id: "a1", kind: "field_equals", description: "stock changed", entity: "product", match: { name: "House Blend" }, field: "stock_level", value: 8 },
        { id: "a2", kind: "relationship", description: "linked", entity: "product", match: { id: "p1" }, field: "supplier", targetEntity: "supplier", targetMatch: { id: "s1" } },
      ],
      snapshot,
      snapshot
    );
    expect(result.ok).toBe(false);
    expect(result.failures.map((failure) => failure.assertionId)).toEqual(["a1", "a2"]);
  });
});

describe("run scenario and evidence", () => {
  it("passes a valid workflow and seals complete evidence", async () => {
    const connector = new InMemoryStateConnector(seedRecords());
    const records = () => seedRecords();
    const plan: MutationPlan = { createOrder: true, reduceStock: true, operationRejected: true, uiPass: true };
    void records;
    const getRecords = () => seedRecords();
    const setRecords = (next: StateRecord[]) => connector.setRecords(next);
    const store = evidenceStore();
    const result = await runScenario({
      scenario: baseScenario(),
      options: {
        runId: "run-pass",
        binding: BINDING,
        provider: fakeProvider(connector, plan),
        connector,
        browserFactory: fakeBrowserFactory(getRecords, setRecords, plan),
        evidenceStore: store,
      },
    });
    expect(result.status).toBe("executed");
    expect(result.report?.outcome).toBe("passed");
    expect(result.report?.evidenceComplete).toBe(true);
    expect(result.report?.sealValid).toBe(true);
    expect(result.evidenceVerification?.valid).toBe(true);
    expect(result.manifest?.sealed).toBe(true);
  });

  it("fails when the UI looks successful but persisted state is wrong (negative control)", async () => {
    const connector = new InMemoryStateConnector(seedRecords());
    const plan: MutationPlan = { createOrder: false, reduceStock: false, operationRejected: true, uiPass: true };
    const result = await runScenario({
      scenario: baseScenario(),
      options: {
        runId: "run-wrong-state",
        binding: BINDING,
        provider: fakeProvider(connector, plan),
        connector,
        browserFactory: fakeBrowserFactory(seedRecords, (next) => connector.setRecords(next), plan),
        evidenceStore: evidenceStore(),
      },
    });
    expect(result.report?.outcome).toBe("failed");
    expect(result.report?.failureClassifications).toContain("domain_invariant_failure");
    expect(result.report?.assertions.find((assertion) => assertion.assertionId === "order-created")?.passed).toBe(false);
  });

  it("is inconclusive when required evidence is missing", async () => {
    const connector = new InMemoryStateConnector(seedRecords());
    const plan: MutationPlan = {
      createOrder: true,
      reduceStock: true,
      operationRejected: true,
      uiPass: true,
      screenshotFails: true,
    };
    const scenario = baseScenario({
      id: "evidence-gap",
      evidenceRequirements: [{ kind: "screenshot", required: true }],
      steps: baseScenario().steps.map((step) => ({ ...step, screenshot: false })),
    });
    const result = await runScenario({
      scenario,
      options: {
        runId: "run-gap",
        binding: BINDING,
        provider: fakeProvider(connector, plan),
        connector,
        browserFactory: fakeBrowserFactory(seedRecords, (next) => connector.setRecords(next), plan),
        evidenceStore: evidenceStore(),
      },
    });
    expect(result.report?.outcome).toBe("inconclusive");
    expect(result.report?.evidenceComplete).toBe(false);
    const noAgent = await runScenario({
      scenario: baseScenario({
        id: "agent-gap",
        evidenceRequirements: [{ kind: "agent_trace", required: true }, { kind: "screenshot", required: true }],
      }),
      options: {
        runId: "run-agent-gap",
        binding: BINDING,
        provider: fakeProvider(connector, { ...plan, screenshotFails: false }),
        connector,
        browserFactory: fakeBrowserFactory(seedRecords, (next) => connector.setRecords(next), plan),
        evidenceStore: evidenceStore(),
      },
    });
    expect(noAgent.report?.outcome).toBe("inconclusive");
    expect(noAgent.report?.evidenceComplete).toBe(false);
  });

  it("treats an unauthorized mutation accepted by the backend as a hard failure", async () => {
    const connector = new InMemoryStateConnector(seedRecords());
    const plan: MutationPlan = { createOrder: true, reduceStock: true, operationRejected: false, uiPass: true };
    const scenario = baseScenario({
      id: "unauthorized-update",
      kind: "negative_adversarial",
      severity: "critical",
      steps: [
        {
          id: "attempt",
          actor: "coordinator",
          intent: "Attempt an operation the actor is not permitted to perform",
          action: { type: "attempt_operation", operation: "product.update", input: { stock_level: 999 } },
          expect: "rejected",
        },
      ],
      expectedState: [
        {
          id: "stock-unchanged",
          kind: "field_equals",
          description: "Stock must not be changed by an unauthorized operation",
          entity: "product",
          match: { name: "House Blend" },
          field: "stock_level",
          value: 10,
        },
      ],
      negativeConditions: [
        {
          id: "unauthorized-rejected",
          description: "Backend must reject unauthorized stock update",
          stepId: "attempt",
          kind: "unauthorized_operation",
          expectedEnforcement: "rejected_by_backend",
          severity: "critical",
        },
      ],
    });
    const result = await runScenario({
      scenario,
      options: {
        runId: "run-unauthorized",
        binding: BINDING,
        provider: fakeProvider(connector, plan),
        connector,
        browserFactory: fakeBrowserFactory(seedRecords, (next) => connector.setRecords(next), plan),
        evidenceStore: evidenceStore(),
      },
    });
    expect(result.report?.outcome).toBe("failed");
    expect(result.report?.hardFailure).toBe(true);
    expect(result.report?.failureClassifications).toContain("security_failure");
  });

  it("does not execute an invalid scenario against the candidate", async () => {
    let provisioned = false;
    const result = await runScenario({
      scenario: baseScenario({ unresolvedExpectations: [{ id: "u", description: "unreviewed rule" }] }),
      options: {
        runId: "run-invalid",
        binding: BINDING,
        provider: {
          name: "fake",
          async provision() {
            provisioned = true;
            throw new Error("must not provision");
          },
        },
        connector: new InMemoryStateConnector(seedRecords()),
        browserFactory: fakeBrowserFactory(seedRecords, () => undefined, {
          createOrder: true,
          reduceStock: true,
          operationRejected: true,
          uiPass: true,
        }),
        evidenceStore: evidenceStore(),
      },
    });
    expect(result.status).toBe("scenario_validation_failed");
    expect(result.report).toBeNull();
    expect(provisioned).toBe(false);
  });

  it("blocks when the connector cannot inspect persisted business state", async () => {
    const connector = new InMemoryStateConnector(seedRecords());
    const plan: MutationPlan = { createOrder: true, reduceStock: true, operationRejected: true, uiPass: true };
    const result = await runScenario({
      scenario: baseScenario({ id: "unsupported-state" }),
      options: {
        runId: "run-unsupported",
        binding: BINDING,
        provider: fakeProvider(connector, plan),
        connector: {
          name: "partial",
          version: "1",
          unsupportedEntities: () => ["sales_order"],
          read: connector.read.bind(connector),
        },
        browserFactory: fakeBrowserFactory(seedRecords, (next) => connector.setRecords(next), plan),
        evidenceStore: evidenceStore(),
      },
    });
    expect(result.report?.outcome).toBe("inconclusive");
    expect(result.report?.evidenceGaps.join(" ")).toContain("state connector does not support entities");
  });
});

describe("evidence integrity", () => {
  it("detects tampered and missing evidence artifacts", () => {
    const store = evidenceStore();
    const ref = store.putJson({ kind: "test", id: "a" }, { value: 1 });
    const manifest = store.sealManifest({
      schema: "veyra-application-verification-evidence-1",
      runId: "tamper",
      binding: BINDING,
      scenario: { id: "s", version: "1", digest: "sha256:s" },
      environment: { provider: "test", environmentId: "e", datasetIdentity: "d" },
      startedAt: "t",
      finishedAt: "t",
      artifacts: [ref],
      gaps: [],
      sealed: false,
    });
    const verified = store.verifyManifest(manifest);
    expect(verified.valid).toBe(true);

    const artifactPath = join(store.root, ref.path);
    writeFileSync(artifactPath, "tampered");
    expect(store.verifyManifest(manifest).valid).toBe(false);

    writeFileSync(artifactPath, readFileSync(artifactPath));
    rmSync(artifactPath);
    const missing = store.verifyManifest(manifest);
    expect(missing.issues.join(" ")).toContain("artifact missing");
  });

  it("rejects sealing a bundle with gaps", () => {
    const store = evidenceStore();
    const ref = store.putJson({ kind: "test", id: "a" }, { value: 1 });
    expect(() =>
      store.sealManifest({
        schema: "veyra-application-verification-evidence-1",
        runId: "gap",
        binding: BINDING,
        scenario: { id: "s", version: "1", digest: "sha256:s" },
        environment: { provider: "test", environmentId: "e", datasetIdentity: "d" },
        startedAt: "t",
        finishedAt: "t",
        artifacts: [ref],
        gaps: ["required screenshot missing"],
        sealed: false,
      })
    ).toThrow(/cannot seal evidence with gaps/);
  });
});

describe("evaluation, coverage, regression and promotion", () => {
  it("keeps hard failures above quality scores and distinguishes inconclusive", () => {
    const scenario = baseScenario();
    const failed = evaluateVerification({
      runId: "eval-fail",
      binding: BINDING,
      scenario,
      scenarioDigest: "sha256:s",
      scenarioValidation: { ok: true, issues: [] },
      assertionResults: [
        {
          assertionId: "stock-reserved",
          kind: "field_equals",
          passed: false,
          description: "stock",
          detail: { expected: 8, actual: 10 },
        },
      ],
      negativeResults: [],
      executionStatus: "completed",
      failureClassifications: [],
      evidenceManifest: null,
      evidenceVerification: null,
      startedAt: "t",
      finishedAt: "t",
      durationMs: 1,
    });
    expect(failed.outcome).toBe("failed");
    expect(failed.hardFailure).toBe(true);
    expect(failed.failureClassifications).toContain("domain_invariant_failure");

    const inconclusive = evaluateVerification({
      runId: "eval-inconclusive",
      binding: BINDING,
      scenario,
      scenarioDigest: "sha256:s",
      scenarioValidation: { ok: true, issues: [] },
      assertionResults: [],
      negativeResults: [],
      executionStatus: "blocked",
      failureClassifications: ["browser_infrastructure_failure"],
      evidenceManifest: null,
      evidenceVerification: null,
      startedAt: "t",
      finishedAt: "t",
      durationMs: 1,
    });
    expect(inconclusive.outcome).toBe("inconclusive");
  });

  it("computes business coverage from traceability rather than step counts", () => {
    const domain = {
      owner: "pipeline" as const,
      schema: "veyra-domain-model-1" as const,
      domainModelVersion: "1.0.0",
      business: { name: "Copper Kettle", description: "x", domain: "Wholesale distribution" },
      requirements: [{ id: "req-sales-orders", statement: "x", priority: "must" as const }, { id: "req-stock-visibility", statement: "y", priority: "must" as const }],
      contexts: [],
      capabilities: [{ id: "cap-sales-orders", name: "x", description: "x", context: "c", priority: "must" as const, provenance: { source: "brief" as const, requirementRefs: ["req-sales-orders"] } }],
      entities: [
        { id: "product", name: "Product", description: "x", context: "c", fields: [], ownership: { ownerContext: "c", readableBy: [], writableBy: [], createdByWorkflows: [], transitionedByWorkflows: [], invariants: [], exposedVia: "x" }, provenance: { source: "brief" as const, requirementRefs: ["req-stock-visibility"] } },
        { id: "sales_order", name: "Order", description: "x", context: "c", fields: [], ownership: { ownerContext: "c", readableBy: [], writableBy: [], createdByWorkflows: [], transitionedByWorkflows: [], invariants: [], exposedVia: "x" }, provenance: { source: "brief" as const, requirementRefs: ["req-sales-orders"] } },
      ],
      workflows: [],
      roles: [{ id: "sales_coordinator", name: "x", description: "x", capabilities: ["cap-sales-orders"], provenance: { source: "brief" as const, requirementRefs: ["req-sales-orders"] } }],
      rules: [],
    };
    const coverage = computeBusinessCoverage(domain, [baseScenario()]);
    expect(coverage.axes.requirements.covered).toBe(2);
    expect(coverage.axes.entities.covered).toBe(2);
    expect(coverage.axes.roles.covered).toBe(1);
    expect(coverage.assertions.persistedStateAssertions).toBe(3);
    expect(coverage.provisional).toBe(true);
  });

  it("selects failing plus impacted regression scenarios and falls back to full suite", () => {
    const failed = baseScenario({ id: "failed", traceability: { requirementRefs: ["req-stock-visibility"], domainRefs: { entities: ["product"], roles: ["sales_coordinator"] } } });
    const related = baseScenario({ id: "related", traceability: { requirementRefs: ["req-stock-visibility"], domainRefs: { entities: ["sales_order"], roles: ["sales_coordinator"] } } });
    const unrelated = baseScenario({ id: "unrelated", traceability: { requirementRefs: ["req-other"], domainRefs: { entities: ["supplier"], roles: ["purchasing_manager"] } } });
    const targeted = selectRegressionScenarios({ failedScenarioId: "failed", impact: { requirements: ["req-stock-visibility"] }, scenarios: [failed, related, unrelated] });
    expect(targeted.mode).toBe("targeted");
    expect(targeted.scenarioIds).toEqual(["failed", "related"]);
    const missingFailure = selectRegressionScenarios({ failedScenarioId: "not-present", impact: { requirements: ["req-stock-visibility"] }, scenarios: [failed, related, unrelated] });
    expect(missingFailure.mode).toBe("full_suite");
    const full = selectRegressionScenarios({ impact: {}, scenarios: [failed, related, unrelated] });
    expect(full.mode).toBe("full_suite");
    expect(full.scenarioIds).toEqual(["failed", "related", "unrelated"]);
  });

  it("enforces off/report/gate promotion rules and exact binding", () => {
    expect(resolveVerificationMode({})).toBe("off");
    expect(resolveVerificationMode({ BUILDER_APPLICATION_VERIFICATION: "report" })).toBe("report");
    expect(() => resolveVerificationMode({ BUILDER_APPLICATION_VERIFICATION: "maybe" })).toThrow();

    const passed = evaluateVerification({
      runId: "run",
      binding: BINDING,
      scenario: baseScenario(),
      scenarioDigest: "sha256:s",
      scenarioValidation: { ok: true, issues: [] },
      assertionResults: [],
      negativeResults: [],
      executionStatus: "completed",
      failureClassifications: [],
      evidenceManifest: {
        schema: "veyra-application-verification-evidence-1",
        runId: "run",
        binding: BINDING,
        scenario: { id: "s", version: "1", digest: "sha256:s" },
        environment: { provider: "x", environmentId: "e", datasetIdentity: "d" },
        startedAt: "t",
        finishedAt: "t",
        artifacts: [],
        gaps: [],
        sealed: true,
        seal: { algorithm: "sha256", digest: "sha256:seal", sealedAt: "t" },
      },
      evidenceVerification: { valid: true, sealed: true, complete: true, digest: "sha256:seal", issues: [], manifest: null },
      startedAt: "t",
      finishedAt: "t",
      durationMs: 1,
    });
    expect(passed.outcome).toBe("passed");
    expect(evaluatePromotionVerification({ mode: "off", report: passed, candidateBinding: BINDING }).allowed).toBe(true);
    expect(evaluatePromotionVerification({ mode: "report", report: passed, candidateBinding: BINDING }).allowed).toBe(true);
    expect(evaluatePromotionVerification({ mode: "gate", report: passed, candidateBinding: BINDING }).allowed).toBe(true);
    expect(
      evaluatePromotionVerification({ mode: "gate", report: passed, candidateBinding: { ...BINDING, appSpecDigest: "sha256:changed" } }).allowed
    ).toBe(false);
    expect(evaluatePromotionVerification({ mode: "gate", report: null, candidateBinding: BINDING }).allowed).toBe(false);
    expect(
      evaluateSuitePromotion({
        mode: "gate",
        candidateBinding: BINDING,
        suite: { binding: BINDING, reports: [passed] },
      }).allowed
    ).toBe(true);
    const task = verificationCorrectionTask(passed);
    expect(task.scenarioId).toBe("wholesale-order-workflow");
  });
});

describe("simulated user separation", () => {
  const actor = {
    id: "sim",
    role: "sales_coordinator",
    permissions: ["sales_order.create"],
  };

  function fakeSession() {
    const events: InteractionEvent[] = [];
    return {
      actor,
      async authenticate() {},
      async perform(stepId: string, action: BrowserAction) {
        events.push({ at: "t", actorId: actor.id, stepId, action: action.type, status: "ok" });
        return { ok: true };
      },
      async checkUi() {
        return { passed: true };
      },
      async observe() {
        return { url: "u", title: "t", text: "x", elements: [] };
      },
      async screenshot() {
        return Buffer.from("x");
      },
      events: () => events,
      diagnostics: () => ({ consoleErrors: [], failedRequests: [] }),
      async close() {},
    };
  }

  it("gives the simulated user only browser tools and ignores its completion claim for acceptance", async () => {
    const session = fakeSession();
    const result = await runSimulatedUser({
      session,
      actor,
      role: "business_operator",
      task: "Create an order for Harborview Bistro",
      model: new ScriptedSimulationModel([
        { tool: "observe" },
        { tool: "finish", summary: "Order created successfully" },
      ]),
      maxSteps: 4,
    });
    expect(result.completed).toBe(true);
    expect(result.history.every((entry) => entry.tool !== "sql" && entry.tool !== "filesystem")).toBe(true);
  });

  it("rejects non-browser tools and exposes no oracle, source or database context to the model", async () => {
    const session = fakeSession();
    let firstContext = "";
    const result = await runSimulatedUser({
      session,
      actor,
      role: "business_operator",
      task: "Create an order for Harborview Bistro",
      maxSteps: 4,
      model: {
        modelId: "capture-context",
        async decide(context) {
          if (!firstContext) firstContext = JSON.stringify(context);
          const step = context.history.length;
          if (step === 0) return { toolCall: { tool: "sql" } as never };
          if (step === 1) return { toolCall: { tool: "filesystem" } as never };
          return { toolCall: { tool: "finish", summary: "done" } };
        },
      },
    });
    expect(result.completed).toBe(true);
    expect(result.rejectedToolCalls).toBe(2);
    expect(result.history.filter((entry) => entry.status === "rejected")).toHaveLength(2);
    expect(firstContext).toContain("Create an order for Harborview Bistro");
    expect(firstContext).not.toMatch(/oracle|expectedState|sourceRefs|filesystem|\bsql\b|database/i);
  });

  it("rejects browser authority for the independent evaluator role", async () => {
    const session = fakeSession();
    const result = await runSimulatedUser({
      session,
      actor,
      role: "independent_evaluator",
      task: "Assess the application",
      model: new ScriptedSimulationModel([{ tool: "observe" }]),
    });
    expect(result.completed).toBe(false);
    expect(result.rejectedToolCalls).toBe(1);
    expect(session.events()).toEqual([]);
  });
});
