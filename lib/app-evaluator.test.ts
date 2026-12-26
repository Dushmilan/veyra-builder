import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, runMigrations } from "./db";
import {
  APP_TEST_PLAN_VERSION,
  runEvaluationTestPlan,
  validateEvaluationTestPlan,
  type EvaluationTestPlan,
  type EvaluatorPage,
} from "./app-evaluator";
import { recordAppEvaluation, listAppEvaluations } from "./learning/app-evaluation-store";
import {
  classifyStagnation,
  classifyToolName,
  emptyProgressSignals,
  evaluateProgress,
  resolveProgressPolicy,
} from "./learning/progress";
import {
  buildContractBoundaryReport,
  buildDiscoveryRepairInstruction,
  reportFromError,
  resolveDiscoveryRepairPolicy,
} from "./learning/contract-errors";
import {
  checkExecutionIsolation,
  compareMaterializedFiles,
  createExecutionIdentity,
} from "./learning/isolation";
import { startExperience } from "./learning/experience";

class FakePage implements EvaluatorPage {
  visits: string[] = [];
  fills: Array<[string, string]> = [];
  clicks: string[] = [];
  viewport: { width: number; height: number } | null = null;
  current = "http://app.test/";
  bodyText = "Welcome Dashboard Customers";
  inputs: Record<string, string> = {};
  selectValues: Record<string, string> = {};
  missingSelectors = new Set<string>();
  private startedAt = 0;

  async goto(url: string): Promise<unknown> {
    this.visits.push(url);
    this.current = url;
    return { status: () => 200 };
  }
  url(): string {
    return this.current;
  }
  async fill(selector: string, value: string): Promise<void> {
    this.fills.push([selector, value]);
    this.inputs[selector] = value;
  }
  async click(selector: string): Promise<void> {
    this.clicks.push(selector);
    if (selector === "#save") this.current = "http://app.test/customers";
  }
  async setViewportSize(viewport: { width: number; height: number }): Promise<void> {
    this.viewport = viewport;
  }
  async evaluate<T = unknown>(script: string): Promise<T> {
    if (script.includes("innerText")) return this.bodyText as unknown as T;
    const selectorMatch = /querySelector\((".*?")\)/.exec(script);
    const selector = selectorMatch ? (JSON.parse(selectorMatch[1]!) as string) : "";
    if (script.includes("Boolean(document.querySelector")) return !this.missingSelectors.has(selector) as unknown as T;
    if (script.includes("el.value")) return (this.selectValues[selector] ?? this.inputs[selector] ?? "") as unknown as T;
    return undefined as unknown as T;
  }
  async waitForURL(predicate: (url: URL) => boolean): Promise<unknown> {
    if (!predicate(new URL(this.current))) throw new Error("url wait failed");
    return undefined;
  }
  async selectOption(selector: string, value: string): Promise<void> {
    this.selectValues[selector] = value;
  }
}

const TEST_DB = join(tmpdir(), `veyra-app-eval-${process.pid}.db`);
const TEST_DATA = join(tmpdir(), `veyra-app-eval-data-${process.pid}`);

beforeAll(() => {
  process.env.BUILDER_DB_PATH = TEST_DB;
  process.env.BUILDER_DATA_DIR = TEST_DATA;
  closeDb();
  rmSync(TEST_DB, { force: true });
  rmSync(TEST_DATA, { recursive: true, force: true });
  runMigrations();
  getDb().prepare("INSERT INTO organizations (id, slug, name) VALUES (1, 'org-eval', 'Eval')").run();
  getDb()
    .prepare("INSERT INTO preview_environments (id, organization_id, kind, host) VALUES (5, 1, 'preview', 'localhost')")
    .run();
  getDb()
    .prepare("INSERT INTO preview_versions (id, environment_id, commit_sha, is_active, state) VALUES (9, 5, ?, 0, 'candidate')")
    .run("a".repeat(40));
});

afterAll(() => {
  closeDb();
  rmSync(TEST_DB, { force: true });
  rmSync(TEST_DATA, { recursive: true, force: true });
});

const validPlan: EvaluationTestPlan = {
  version: APP_TEST_PLAN_VERSION,
  id: "workflow-create-customer",
  name: "Create customer workflow",
  baseUrl: "http://app.test",
  seedRows: [{ entity: "customers", key: "existing" }],
  steps: [
    { action: "goto", path: "/customers" },
    { action: "expectText", text: "Customers" },
    { action: "expectSelector", selector: "#customer-form" },
    { action: "fill", selector: "#name", value: "Acme" },
    { action: "select", selector: "#status", value: "active" },
    { action: "expectValue", selector: "#status", value: "active" },
    { action: "click", selector: "#save" },
    { action: "waitForUrl", path: "/customers" } as never,
    { action: "expectUrl", path: "/customers" },
    { action: "setViewport", width: 390, height: 844 },
    { action: "api", method: "GET", path: "/api/customers", expectStatus: 200, expectJson: { customers: [{ name: "Acme" }] } },
  ],
  expectedState: { customers: [{ name: "Acme" }] },
  stateProbe: { method: "GET", path: "/api/customers" },
  cleanup: [{ action: "api", method: "DELETE", path: "/api/customers/Acme", expectStatus: 204 }],
};

// Remove the intentionally unsupported waitForUrl step from the canonical plan.
validPlan.steps = validPlan.steps.filter((step) => (step.action as string) !== "waitForUrl");

describe("independent application evaluator", () => {
  test("validates test plan structure deterministically", () => {
    expect(validateEvaluationTestPlan(validPlan).ok).toBe(true);
    const bad = validateEvaluationTestPlan({
      version: 2,
      id: "",
      name: "x",
      baseUrl: "ftp://bad",
      steps: [{ action: "goto" }, { action: "unknown" }],
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join("; ")).toMatch(/version/);
    expect(bad.errors.join("; ")).toMatch(/unsupported action/);
  });

  test("runs a real workflow plan through pages/API with cleanup and version-linked evidence", async () => {
    const page = new FakePage();
    const fetched: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      fetched.push({ url: href, init });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (href.endsWith("/api/customers")) {
        return new Response(JSON.stringify({ customers: [{ name: "Acme" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const report = await runEvaluationTestPlan(validPlan, page, {
      versionId: 9,
      iterationId: 3,
      experienceId: null,
      fetchImpl,
    });
    expect(report.ok).toBe(true);
    expect(report.failures).toEqual([]);
    expect(page.visits).toEqual(["http://app.test/customers"]);
    expect(page.fills).toEqual([["#name", "Acme"]]);
    expect(page.clicks).toEqual(["#save"]);
    expect(page.selectValues["#status"]).toBe("active");
    expect(page.viewport).toEqual({ width: 390, height: 844 });
    expect(fetched.some((call) => call.url === "http://app.test/api/customers")).toBe(true);
    expect(report.cleanup.every((step) => step.ok)).toBe(true);
    expect(report.steps.some((step) => step.label === "expected state probe")).toBe(true);

    const expId = startExperience({ slug: "org-eval", iterationId: 3, stage: "acceptance_checks", role: "implement", agent: "implementation" })!;
    const stored = recordAppEvaluation(report, { organizationId: 1, experienceId: expId });
    expect(stored.ok).toBe(1);
    expect(stored.version_id).toBe(9);
    expect(stored.failure_count).toBe(0);
    expect(listAppEvaluations({ organizationId: 1, versionId: 9 }).some((row) => row.id === stored.id)).toBe(true);
  });

  test("stops on first failure but always runs cleanup and reports evidence", async () => {
    const page = new FakePage();
    page.bodyText = "Different text";
    const report = await runEvaluationTestPlan(validPlan, page, { versionId: 9 });
    expect(report.ok).toBe(false);
    expect(report.failures[0]).toMatch(/expected page text to contain "Customers"/);
    expect(report.steps.length).toBe(2);
    expect(report.cleanup.length).toBe(1);
  });

  test("validates dbAssertions as single read-only SQL queries", () => {
    const withAssertions = {
      ...validPlan,
      dbAssertions: [
        { label: "customer row", query: "SELECT name FROM customers WHERE name = 'Acme'", expectRows: [{ name: "Acme" }] },
        { label: "cte read", query: "WITH c AS (SELECT 1 AS n) SELECT n FROM c", expectRows: [{ n: 1 }] },
        {
          label: "keywords in literals and comments",
          query: "SELECT 'update; delete' AS note /* drop table */ FROM customers -- create",
          expectRows: [{ note: "update; delete" }],
        },
      ],
    };
    expect(validateEvaluationTestPlan(withAssertions).ok).toBe(true);
    for (const query of [
      "DELETE FROM customers",
      "UPDATE customers SET name = 'x'",
      "SELECT name FROM customers; DROP TABLE customers",
      "WITH x AS (SELECT 1) INSERT INTO customers (name) VALUES ('x')",
      "SELECT * INTO scratch FROM customers",
      "TRUNCATE customers",
    ]) {
      const result = validateEvaluationTestPlan({
        ...validPlan,
        dbAssertions: [{ label: "bad", query, expectRows: [] }],
      });
      expect(result.ok).toBe(false);
      expect(result.errors.join("; ")).toMatch(/read-only SELECT\/WITH/);
    }
    expect(
      validateEvaluationTestPlan({
        ...validPlan,
        dbAssertions: [{ label: "bad rows", query: "SELECT 1", expectRows: ["not-an-object"] }],
      }).ok
    ).toBe(false);
  });

  test("executes dbAssertions through a read-only probe and reports mismatches", async () => {
    const plan: EvaluationTestPlan = {
      ...validPlan,
      dbAssertions: [{ label: "customer row", query: "SELECT name FROM customers ORDER BY name", expectRows: [{ name: "Acme" }] }],
    };
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (String(url).endsWith("/api/customers")) {
        return new Response(JSON.stringify({ customers: [{ name: "Acme" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const queries: string[] = [];
    const passing = await runEvaluationTestPlan(plan, new FakePage(), {
      fetchImpl,
      dbProbe: async (query) => {
        queries.push(query);
        return [{ name: "Acme", extra: "ignored" }];
      },
    });
    expect(passing.ok).toBe(true);
    expect(queries).toEqual(["SELECT name FROM customers ORDER BY name"]);
    expect(passing.dbAssertions).toHaveLength(1);
    expect(passing.dbAssertions[0]).toMatchObject({ label: "customer row", ok: true });

    const mismatched = await runEvaluationTestPlan(plan, new FakePage(), {
      fetchImpl,
      dbProbe: async () => [{ name: "Other" }],
    });
    expect(mismatched.ok).toBe(false);
    expect(mismatched.dbAssertions[0]).toMatchObject({ ok: false });
    expect(mismatched.dbAssertions[0]!.message).toMatch(/expected "Acme", got "Other"/);
    expect(mismatched.failures.join("; ")).toMatch(/db assertion 0 \(customer row\)/);

    const countMismatch = await runEvaluationTestPlan(plan, new FakePage(), {
      fetchImpl,
      dbProbe: async () => [],
    });
    expect(countMismatch.ok).toBe(false);
    expect(countMismatch.dbAssertions[0]!.message).toMatch(/expected 1 row\(s\), got 0/);

    const thrown = await runEvaluationTestPlan(plan, new FakePage(), {
      fetchImpl,
      dbProbe: async () => {
        throw new Error("permission denied");
      },
    });
    expect(thrown.ok).toBe(false);
    expect(thrown.dbAssertions[0]!.message).toContain("permission denied");

    const noProbe = await runEvaluationTestPlan(plan, new FakePage(), { fetchImpl });
    expect(noProbe.ok).toBe(false);
    expect(noProbe.failures.join("; ")).toMatch(/require an injected read-only dbProbe/);
  });

  test("evaluator-owned workflow fixtures validate as app-evaluator plans", () => {
    const dir = join(process.cwd(), "docs", "evaluation", "workflows");
    const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const raw = JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
      const result = validateEvaluationTestPlan(raw);
      expect(result.errors, file).toEqual([]);
      expect(result.ok, file).toBe(true);
    }
  });
});

describe("harness evolution building blocks", () => {
  test("progress checkpoints classify exploration, implementation, validation and stuck states", () => {
    expect(classifyToolName("read_file")).toBe("read");
    expect(classifyToolName("grep_search")).toBe("search");
    expect(classifyToolName("apply_patch")).toBe("edit");
    expect(classifyToolName("vitest_run")).toBe("validation");
    const signals = emptyProgressSignals();
    expect(evaluateProgress(signals, resolveProgressPolicy("implement", {})).phase).toBe("exploration");
    signals.readCalls = 5;
    signals.toolCalls = 5;
    expect(evaluateProgress(signals, { maxReadCalls: 3, maxSearchCalls: 10, requireMutationForImplement: true })).toMatchObject({
      phase: "blocked",
      stuck: true,
    });
    signals.mutationEvents = 1;
    expect(evaluateProgress(signals, { maxReadCalls: 3, maxSearchCalls: 10, requireMutationForImplement: true }).phase).toBe("implementation");
    signals.validationCalls = 1;
    expect(evaluateProgress(signals, resolveProgressPolicy("implement", {})).phase).toBe("validation");
    const stagnation = classifyStagnation("tool_calls", { ...signals, mutationEvents: 0, editToolCalls: 0, toolCalls: 61 });
    expect(stagnation.recovery).toBe("replan_with_contract_scope_and_edit_early");
    expect(resolveProgressPolicy("implement", { BUILDER_PROGRESS_MAX_READS: "7" }).maxReadCalls).toBe(7);
  });

  test("contract boundary reports structured issues and repair policy defaults off", () => {
    const report = reportFromError(
      "blueprint_contract",
      new Error(
        'discovery agent returned an invalid blueprint: invalid blueprint contract: blueprint.spec.entities[0].views[0].groupBy: groupBy field "physiotherapist" must be a workflow/select field'
      )
    );
    expect(report.kind).toBe("blueprint_contract");
    expect(report.ok).toBe(false);
    expect(report.repairable).toBe(true);
    expect(report.issues.length).toBeGreaterThan(0);
    const instruction = buildDiscoveryRepairInstruction(report);
    expect(instruction).toContain("groupBy field");
    expect(instruction).toContain("complete valid contractVersion 2 blueprint");
    expect(resolveDiscoveryRepairPolicy({}).allowRetry).toBe(false);
    expect(resolveDiscoveryRepairPolicy({ BUILDER_DISCOVERY_REPAIR: "on", BUILDER_DISCOVERY_REPAIR_ATTEMPTS: "2" })).toEqual({
      allowRetry: true,
      maxAttempts: 2,
    });
    const forbidden = buildContractBoundaryReport("task_contract", ["contract.allowedPaths: protected path is not allowed"]);
    expect(forbidden.repairable).toBe(false);
  });

  test("execution identity and workspace isolation checks reject shared paths and invalid worktrees", () => {
    const identity = createExecutionIdentity({ slug: "org-alpha", iterationId: 4, stage: "implement", attempt: 1, role: "implement" });
    expect(identity.executionId).toMatch(/^xid-/);
    const one = { dbPath: "C:/tmp/a/db.sqlite", dataDir: "C:/tmp/a/data", mirrorPath: "C:/tmp/a/mirror.git" };
    const two = { dbPath: "C:/tmp/b/db.sqlite", dataDir: "C:/tmp/b/data", mirrorPath: "C:/tmp/b/mirror.git" };
    expect(checkExecutionIsolation(one, [two]).ok).toBe(true);
    const shared = checkExecutionIsolation(one, [{ ...two, dbPath: one.dbPath }]);
    expect(shared.ok).toBe(false);
    expect(shared.problems[0]).toMatch(/dbPath is shared/);
    const overlap = checkExecutionIsolation(one, [{ ...two, dataDir: "C:/tmp/a/data/nested" }]);
    expect(overlap.ok).toBe(false);
    const materialized = compareMaterializedFiles(
      [{ file: "app-spec/app.json", sha256: "a" }],
      [{ file: "app-spec/app.json", sha256: "b" }]
    );
    expect(materialized.ok).toBe(false);
    expect(materialized.conflicts).toEqual(["app-spec/app.json"]);
  });
});
