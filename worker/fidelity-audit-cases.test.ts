import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { compileDiscoveredBlueprint, normalizeProvenance } from "../lib/app-spec-contract";
import type { AppBlueprint } from "../lib/customization-brief";
import {
  buildFidelityAuditPrompt,
  formatFidelityIssues,
  validateFidelityReport,
  type FidelityAssumptionClass,
  type FidelityIssue,
} from "./discovery-audit";
import { discoverAppBlueprintWithMetadata } from "./discovery";

const DB = join(tmpdir(), `veyra-fidelity-cases-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-fidelity-cases-data-${process.pid}`);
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

const CASES: Array<{
  label: string;
  assumptionClass: FidelityAssumptionClass;
  path: string;
  kind: "operator_decision" | "coverage_gap";
  briefEvidence: string;
  description: string;
}> = [
  {
    label: "unsupported currency",
    assumptionClass: "currency",
    path: "spec.app.currency",
    kind: "operator_decision",
    briefEvidence: "The brief never states a currency.",
    description: "Blueprint assumes USD without support.",
  },
  {
    label: "unsupported timezone",
    assumptionClass: "timezone",
    path: "spec.app.timezone",
    kind: "operator_decision",
    briefEvidence: "The brief never states a timezone.",
    description: "Blueprint assumes UTC without support.",
  },
  {
    label: "unsupported requiredness",
    assumptionClass: "requiredness",
    path: "spec.entities[0].fields[0].required",
    kind: "operator_decision",
    briefEvidence: "The brief lists the field but not whether it is required.",
    description: "Blueprint marks every field required without support.",
  },
  {
    label: "invented enum values",
    assumptionClass: "enum_values",
    path: "spec.entities[0].fields[1].options",
    kind: "operator_decision",
    briefEvidence: "The brief names a roast level field but not its choices.",
    description: "Blueprint invents Light/Medium/Dark options.",
  },
  {
    label: "inferred status transitions",
    assumptionClass: "status_transitions",
    path: "spec.entities[0].workflow.transitions",
    kind: "operator_decision",
    briefEvidence: "The brief lists statuses but not allowed transitions.",
    description: "Blueprint invents a linear transition path.",
  },
  {
    label: "undefined dashboard semantics",
    assumptionClass: "dashboard_semantics",
    path: "spec.dashboards[0].cards[0]",
    kind: "operator_decision",
    briefEvidence: "The brief asks for open orders but does not define open.",
    description: "Blueprint defines open orders as pending+roasted.",
  },
  {
    label: "missing requested behavior",
    assumptionClass: "missing_requested_behavior",
    path: "setupForm.sections",
    kind: "coverage_gap",
    briefEvidence: "The brief explicitly asks for a setup form to load products and customers.",
    description: "Blueprint omits the requested setup data question.",
  },
];

function issueFor(testCase: (typeof CASES)[number]): FidelityIssue {
  return {
    id: "F1",
    kind: testCase.kind,
    path: testCase.path,
    assumptionClass: testCase.assumptionClass,
    description: testCase.description,
    briefEvidence: testCase.briefEvidence,
    recommendation: `Ask the operator: confirm ${testCase.assumptionClass} before generation.`,
  };
}

const BRIEF = {
  description:
    "A coffee wholesaler tracks coffee products with a roast level and wholesale orders with statuses pending, roasted, delivered. Show a dashboard of open orders and a setup form for current products and customers.",
  visualDirection: "Warm copper and cream",
  profile: { businessName: "Copper Kettle", businessType: "services", tagline: "" },
};

function sampleBlueprint(): AppBlueprint {
  return compileDiscoveredBlueprint({
    spec: {
      specVersion: 1,
      app: { name: "Copper Kettle", tagline: "Wholesale coffee", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "coffee_products",
          name: "Coffee product",
          pluralName: "Coffee products",
          titleField: "name",
          fields: [
            { key: "name", label: "Name", type: "text", required: true },
            {
              key: "roast_level",
              label: "Roast level",
              type: "select",
              options: ["light", "medium", "dark"],
              required: false,
            },
          ],
          views: [{ key: "all", name: "All products", type: "table", columns: ["name"] }],
        },
        {
          key: "wholesale_orders",
          name: "Wholesale order",
          pluralName: "Wholesale orders",
          titleField: "order_date",
          fields: [
            { key: "order_date", label: "Order date", type: "date", required: true },
            {
              key: "status",
              label: "Status",
              type: "select",
              options: ["pending", "roasted", "delivered"],
              required: true,
            },
          ],
          workflow: {
            field: "status",
            initial: "pending",
            states: [
              { key: "pending", label: "Pending", category: "not_started" },
              { key: "roasted", label: "Roasted", category: "active" },
              { key: "delivered", label: "Delivered", category: "done" },
            ],
            transitions: [
              { from: "pending", to: "roasted" },
              { from: "roasted", to: "delivered" },
            ],
          },
          views: [{ key: "all", name: "All orders", type: "table", columns: ["order_date", "status"] }],
        },
      ],
      rules: [],
      dashboards: [
        {
          key: "overview",
          name: "Overview",
          cards: [
            {
              key: "open_orders",
              title: "Open orders",
              type: "metric",
              entity: "wholesale_orders",
              aggregate: "count",
              filter: { field: "status", op: "in", value: ["pending", "roasted"] },
            },
          ],
        },
      ],
      navigation: [{ label: "Orders", entity: "wholesale_orders" }],
    },
    setupForm: {
      sections: [
        {
          key: "seed",
          title: "Seed",
          questions: [
            {
              key: "products",
              label: "Products",
              type: "table",
              entity: "coffee_products",
              columns: [{ key: "name", label: "Name", field: "name", type: "text" }],
            },
          ],
        },
      ],
    },
  });
}

describe("fidelity auditor assumption-class cases", () => {
  for (const testCase of CASES) {
    test(`accepts and surfaces ${testCase.label}`, () => {
      const report = validateFidelityReport({
        verdict: testCase.kind === "coverage_gap" ? "repair" : "operator_decision",
        issues: [issueFor(testCase)],
      });
      expect(report.issues[0]!.assumptionClass).toBe(testCase.assumptionClass);
      const formatted = formatFidelityIssues(report.issues);
      expect(formatted).toContain(testCase.path);
      expect(formatted).toContain(testCase.assumptionClass);
      const prompt = buildFidelityAuditPrompt(BRIEF, sampleBlueprint());
      expect(prompt).toContain(testCase.assumptionClass);
    });
  }

  test("generalized operator decisions are allowed anywhere in spec or setupForm", () => {
    for (const path of [
      "spec.app.currency",
      "spec.app.timezone",
      "spec.entities[0].fields[0].required",
      "spec.entities[0].workflow.transitions",
      "spec.dashboards[0].cards[0]",
      "setupForm.sections[0].questions[0]",
    ]) {
      const out = validateFidelityReport({
        verdict: "operator_decision",
        issues: [
          {
            id: "F1",
            kind: "operator_decision",
            path,
            assumptionClass: "other",
            description: "Unsupported assumption",
            briefEvidence: "The brief is silent.",
            recommendation: "Ask the operator.",
          },
        ],
      });
      expect(out.issues[0]!.path).toBe(path);
    }
  });

  test("rejects unknown assumption classes and repair reports containing operator decisions", () => {
    expect(() =>
      validateFidelityReport({
        verdict: "operator_decision",
        issues: [
          {
            ...issueFor(CASES[0]!),
            assumptionClass: "made_up_class",
          },
        ],
      })
    ).toThrow(/assumptionClass/);
    expect(() =>
      validateFidelityReport({
        verdict: "repair",
        issues: [issueFor(CASES[0]!)],
      })
    ).toThrow(/operator_decision/);
  });

  test("audit prompt includes provenance and refuses silent pass of unsupported semantics", () => {
    const blueprint = sampleBlueprint();
    const provenance = normalizeProvenance(blueprint, []);
    const prompt = buildFidelityAuditPrompt(BRIEF, blueprint, provenance);
    expect(prompt).toContain("CANDIDATE PROVENANCE");
    expect(prompt).toContain("A `pass` means the specification is faithful, not merely schema-valid.");
    expect(prompt).toContain("dashboard_semantics");
    expect(prompt).toContain("Never silently accept an unsupported value");
    expect(prompt).toContain("platform_default");
  });

  test("demo-shaped blueprint with no provenance produces blocking decisions for all six classes", () => {
    const provenance = normalizeProvenance(sampleBlueprint(), []);
    const classes = new Set(
      provenance.decisions.filter((d) => d.blocking).map((d) => d.assumptionClass)
    );
    expect(classes.has("currency")).toBe(true);
    expect(classes.has("timezone")).toBe(true);
    expect(classes.has("requiredness")).toBe(true);
    expect(classes.has("enum_values")).toBe(true);
    expect(classes.has("status_transitions")).toBe(true);
    expect(classes.has("dashboard_semantics")).toBe(true);
  });

  test("discovery records generalized operator_decision findings and never auto-repairs", async () => {
    const blueprint = sampleBlueprint();
    let repaired = false;
    const calls: string[] = [];
    const runner = async (_prompt: string, context?: { stage?: string }) => {
      calls.push(context?.stage ?? "unknown");
      if (context?.stage === "fidelity_audit") {
        return JSON.stringify({
          verdict: "operator_decision",
          issues: [issueFor(CASES[5]!)],
        });
      }
      if (context?.stage === "fidelity_repair") {
        repaired = true;
        return JSON.parse(JSON.stringify(blueprint));
      }
      return JSON.stringify(blueprint);
    };
    await expect(
      discoverAppBlueprintWithMetadata(
        {
          description: BRIEF.description,
          profile: BRIEF.profile,
          visualDirection: BRIEF.visualDirection,
        },
        runner as never
      )
    ).resolves.toMatchObject({
      unresolved: [expect.objectContaining({ path: "spec.dashboards[0].cards[0]" })],
    });
    expect(repaired).toBe(false);
    expect(calls).toEqual(["discovery", "fidelity_audit"]);
    const row = getDb()
      .prepare(
        `SELECT kind, path, assumption_class FROM fidelity_findings
          ORDER BY id DESC LIMIT 1`
      )
      .get() as { kind: string; path: string; assumption_class: string };
    expect(row).toEqual({
      kind: "operator_decision",
      path: "spec.dashboards[0].cards[0]",
      assumption_class: "dashboard_semantics",
    });
  });
});
