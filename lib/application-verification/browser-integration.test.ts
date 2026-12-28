import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startVerificationFixtureApp, type VerificationFixtureApp } from "../../tests/fixtures/verification-app/server";
import { PlaywrightActorSessionFactory } from "./browser-executor";
import type { Scenario, VerificationBinding } from "./contracts";
import { runScenario, type CandidateEnvironmentProvider } from "./execution";
import { APPLICATION_EVALUATOR_VERSION, assessQuality } from "./evaluator";
import { EvidenceStore } from "./evidence";
import { ORACLE_VERSION } from "./oracle";
import { createAppRecordsStateConnector } from "./state-connector";
import { getDomainArchitectureFixture } from "../domain-architecture/fixtures";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function calibrationScenario(): Scenario {
  return {
    schema: "veyra-application-scenario-1",
    schemaVersion: 1,
    id: "calibration-wholesale-order-stock",
    version: "1.0.0",
    domain: "Wholesale distribution",
    title: "Create a wholesale order and persist the stock reservation",
    objective:
      "A wholesale operator records a customer order in the real UI and the persisted product stock reflects the ordered quantity.",
    kind: "multi_step_workflow",
    executionMode: "deterministic",
    severity: "high",
    actors: [
      {
        id: "operator",
        role: "sales_coordinator",
        description: "Wholesale sales coordinator",
        permissions: ["sales_order.create"],
        credentialRef: "fixture:operator",
      },
    ],
    preconditions: [
      {
        id: "fixture-seed",
        kind: "dataset",
        description: "Fixture application starts with two seeded coffee products",
        required: true,
      },
    ],
    initialData: [
      {
        id: "fixture-dataset",
        datasetRef: "dataset:verification-fixture:seed-1",
        description: "House Blend stock 10, Highland Dark stock 2",
        entities: ["product", "sales_order"],
        required: true,
      },
    ],
    steps: [
      {
        id: "open-new-order",
        actor: "operator",
        intent: "Open the new wholesale order form",
        action: { type: "navigate", target: { path: "/orders/new" } },
      },
      {
        id: "customer",
        actor: "operator",
        intent: "Enter the wholesale customer business name",
        action: { type: "fill", target: { label: "Customer name" }, value: "Harborview Bistro" },
      },
      {
        id: "product",
        actor: "operator",
        intent: "Choose the ordered coffee product",
        action: { type: "select", target: { label: "Product" }, value: "House Blend" },
      },
      {
        id: "quantity",
        actor: "operator",
        intent: "Enter the ordered quantity",
        action: { type: "fill", target: { label: "Quantity" }, value: "2" },
      },
      {
        id: "submit",
        actor: "operator",
        intent: "Create the wholesale order",
        action: { type: "activate", target: { role: "button", name: "Create order" } },
      },
    ],
    expectedState: [
      {
        id: "order-created",
        kind: "entity_exists",
        description: "A draft sales order is persisted for Harborview Bistro",
        entity: "sales_order",
        match: {
          customer_name: "Harborview Bistro",
          status: "draft",
          product: "p1",
          quantity: 2,
        },
      },
      {
        id: "order-product-relationship",
        kind: "relationship",
        description: "The sales order references the persisted product record",
        entity: "sales_order",
        match: { customer_name: "Harborview Bistro" },
        field: "product",
        targetEntity: "product",
        targetMatch: { name: "House Blend" },
      },
      {
        id: "stock-reserved",
        kind: "field_equals",
        description: "House Blend stock is reduced by the ordered quantity",
        entity: "product",
        match: { name: "House Blend" },
        field: "stock_level",
        value: 8,
        severity: "critical",
      },
    ],
    unchangedState: [
      {
        id: "untouched-product-fields",
        kind: "unchanged",
        description: "Order creation must not change reorder thresholds or unit prices",
        entity: "product",
        match: {},
        fields: ["reorder_threshold", "unit_price"],
      },
      {
        id: "other-product-untouched",
        kind: "unchanged",
        description: "Unrelated product stock must not change",
        entity: "product",
        match: { name: "Highland Dark" },
        fields: ["stock_level", "reorder_threshold", "unit_price"],
      },
    ],
    expectedUi: [
      {
        id: "order-listed",
        kind: "visible_text",
        description: "The persisted order is visible on the orders page",
        text: "Harborview Bistro",
      },
      {
        id: "orders-url",
        kind: "url_contains",
        description: "The browser is on the orders page after submission",
        value: "/orders",
      },
    ],
    businessInvariants: [
      {
        id: "stock-equals-sold-quantity",
        description: "Persisted product stock must match the order quantity reduction",
        requirementRefs: ["req-stock-visibility", "req-sales-orders"],
        severity: "critical",
        assertion: {
          id: "invariant-stock-consistent",
          kind: "field_equals",
          description: "House Blend persisted stock equals 10 minus 2",
          entity: "product",
          match: { name: "House Blend" },
          field: "stock_level",
          value: 8,
        },
      },
    ],
    evidenceRequirements: [
      { kind: "screenshot", required: true },
      { kind: "interaction_trace", required: true },
      { kind: "state_snapshot_before", required: true },
      { kind: "state_snapshot_after", required: true },
      { kind: "oracle_results", required: true },
      { kind: "console_errors", required: true },
      { kind: "network_failures", required: true },
      { kind: "accessibility_audit", required: true },
    ],
    traceability: {
      requirementRefs: ["req-stock-visibility", "req-sales-orders"],
      domainRefs: {
        capabilities: ["cap-inventory-health", "cap-sales-orders"],
        entities: ["product", "sales_order"],
        workflows: ["so-lifecycle"],
        roles: ["sales_coordinator"],
      },
      persistedStateAssertionRefs: [
        "order-created",
        "order-product-relationship",
        "stock-reserved",
        "untouched-product-fields",
        "other-product-untouched",
      ],
    },
    provenance: {
      author: "verification-infrastructure-test",
      sourceRefs: [
        "tests/fixtures/verification-app/server.ts",
        "scripts/research-briefs.ts#WHOLESALE_BRIEF",
        "calibration fixture only; not a generated Copper Kettle candidate",
      ],
      reviewStatus: "reviewed",
      reviewer: "verification-infrastructure-test",
      authority: "provisional",
    },
  };
}

function bindingFor(): VerificationBinding {
  return {
    candidateRevision: "f".repeat(40),
    baseCommit: "0".repeat(40),
    domainBundleDigest: "sha256:verification-fixture-domain",
    appSpecDigest: "sha256:verification-fixture-app-spec",
    scenarioSuiteDigest: "sha256:verification-fixture-suite",
    datasetIdentity: "dataset:verification-fixture:seed-1",
    oracleVersion: ORACLE_VERSION,
    evaluatorVersion: APPLICATION_EVALUATOR_VERSION,
  };
}

function fixtureProvider(app: VerificationFixtureApp, scenario: Scenario): CandidateEnvironmentProvider {
  return {
    name: "verification-fixture-http",
    async provision() {
      return {
        provider: "verification-fixture-http",
        environmentId: "fixture-app:org-fixture",
        organizationId: "org-fixture",
        datasetIdentity: "dataset:verification-fixture:seed-1",
        async attemptOperation() {
          return { rejected: true, status: 403, detail: "fixture does not expose external operations" };
        },
        async dispose() {},
      };
    },
  };
}

async function runAgainstFixture(defect: "none" | "stock_not_updated") {
  const app = await startVerificationFixtureApp({ defect });
  cleanups.push(() => app.close());
  const evidenceRoot = mkdtempSync(join(tmpdir(), "veyra-browser-verification-"));
  cleanups.push(() => rmSync(evidenceRoot, { recursive: true, force: true }));
  const browserFactory = new PlaywrightActorSessionFactory({
    headless: true,
    authenticate: async (page) => {
      await page.goto(`${app.url}/login`, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL("**/app", { timeout: 10_000 });
    },
  });
  cleanups.push(() => browserFactory.close());
  const connector = createAppRecordsStateConnector({
    query: (sql, params) => app.query(sql, params),
    organizationId: "org-fixture",
    entityKeyByDomainId: { product: "product", sales_order: "sales_order" },
  });
  const scenario = calibrationScenario();
  const store = new EvidenceStore(evidenceRoot);
  const result = await runScenario({
    scenario,
    options: {
      runId: defect === "none" ? "browser-pass" : "browser-negative-control",
      binding: bindingFor(),
      provider: fixtureProvider(app, scenario),
      connector,
      browserFactory,
      evidenceStore: store,
      validationMode: "execution",
      domain: getDomainArchitectureFixture("wholesale").domain,
    },
  });
  return { app, store, result, scenario };
}

describe("real browser verification against the persisted-state fixture app", () => {
  it(
    "runs a real Playwright workflow, verifies persisted state, and seals complete evidence",
    async () => {
      const { app, store, result, scenario } = await runAgainstFixture("none");
      expect(result.status).toBe("executed");
      expect(result.report?.outcome).toBe("passed");
      expect(result.report?.hardFailure).toBe(false);
      expect(result.report?.evidenceComplete).toBe(true);
      expect(result.report?.sealValid).toBe(true);
      expect(result.evidenceVerification?.valid).toBe(true);
      expect(result.manifest?.sealed).toBe(true);
      expect(result.validationIssues).toEqual([]);
      expect(result.events.some((event) => event.action === "login" && event.status === "ok")).toBe(true);
      expect(result.events.some((event) => event.action === "fill" && event.status === "ok")).toBe(true);
      expect(result.events.some((event) => event.action === "activate" && event.status === "ok")).toBe(true);
      expect(result.manifest?.artifacts.map((artifact) => artifact.kind)).toEqual(
        expect.arrayContaining([
          "screenshot",
          "interaction_trace",
          "state_snapshot_before",
          "state_snapshot_after",
          "oracle_results",
          "accessibility_audit",
        ])
      );
      const quality = assessQuality(
        {
          runId: result.runId,
          binding: bindingFor(),
          scenario,
          scenarioDigest: result.scenarioDigest!,
          scenarioValidation: { ok: true, issues: [] },
          assertionResults: result.report!.assertions,
          negativeResults: [],
          executionStatus: "completed",
          failureClassifications: [],
          evidenceManifest: result.manifest,
          evidenceVerification: result.evidenceVerification,
          startedAt: result.report!.startedAt,
          finishedAt: result.report!.finishedAt,
          durationMs: result.report!.durationMs,
        },
        result.report!
      );
      expect(quality.dimensions.find((item) => item.dimension === "accessibility")?.status).toBe("inconclusive");
      expect(quality.dimensions.find((item) => item.dimension === "user_experience_usability")?.status).toBe("not_evaluated");

      const stored = await app.query(
        "SELECT data FROM app_records WHERE organization_id = ? AND entity_key = 'product' AND id = 'p1'",
        ["org-fixture"]
      );
      expect(JSON.parse(String(stored[0]!.data))).toMatchObject({ stock_level: 8, reorder_threshold: 3 });
      const orders = await app.query(
        "SELECT data FROM app_records WHERE organization_id = ? AND entity_key = 'sales_order'",
        ["org-fixture"]
      );
      expect(orders).toHaveLength(1);
      expect(JSON.parse(String(orders[0]!.data))).toMatchObject({
        customer_name: "Harborview Bistro",
        status: "draft",
        quantity: 2,
      });

      const manifest = store.readManifest(result.runId);
      expect(store.verifyManifest(manifest).valid).toBe(true);
    },
    120_000
  );

  it(
    "fails the oracle when the browser flow looks successful but persisted stock is wrong",
    async () => {
      const { app, result } = await runAgainstFixture("stock_not_updated");
      expect(result.status).toBe("executed");
      expect(result.report?.outcome).toBe("failed");
      expect(result.report?.hardFailure).toBe(true);
      expect(result.report?.failureClassifications).toContain("domain_invariant_failure");
      expect(result.report?.assertions.find((item) => item.assertionId === "stock-reserved")?.passed).toBe(false);
      expect(result.report?.assertions.find((item) => item.assertionId === "order-created")?.passed).toBe(true);
      expect(result.report?.assertions.find((item) => item.assertionId === "order-listed")?.passed).toBe(true);
      expect(result.evidenceVerification?.valid).toBe(true);
      expect(result.report?.evidenceComplete).toBe(true);

      const stored = await app.query(
        "SELECT data FROM app_records WHERE organization_id = ? AND entity_key = 'product' AND id = 'p1'",
        ["org-fixture"]
      );
      expect(JSON.parse(String(stored[0]!.data))).toMatchObject({ stock_level: 10 });
    },
    120_000
  );
});
