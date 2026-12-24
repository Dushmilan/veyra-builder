import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, getDb, runMigrations } from "../lib/db";
import {
  DiscoveryOperatorDecisionError,
  discoverAppBlueprint,
  discoverAppBlueprintWithMetadata,
  type DiscoveryRunner,
  type DiscoverAppBlueprintInput,
} from "./discovery";

const DB = join(tmpdir(), `veyra-discovery-contract-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-discovery-contract-data-${process.pid}`);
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

const INPUT: DiscoverAppBlueprintInput = {
  description:
    "Track repair jobs with statuses new and done, and customers with a name. Every repair job has a title and status.",
  profile: { businessName: "Orbit Fix", businessType: "services", tagline: "Repairs" },
};

const PASS = JSON.stringify({ verdict: "pass", issues: [] });

function v2Raw(missingProvenance = false): Record<string, unknown> {
  const provenance = [
    { path: "spec.app.currency", origin: "customer_stated", evidence: "brief uses USD" },
    { path: "spec.app.timezone", origin: "customer_stated", evidence: "brief says UTC" },
    { path: "spec.entities.repair_jobs.fields.title.required", origin: "inferred", question: "Must title be required?" },
    { path: "spec.entities.repair_jobs.fields.status.required", origin: "customer_stated", evidence: "Every job has a status" },
    { path: "spec.entities.repair_jobs.fields.status.options", origin: "customer_stated", evidence: "statuses new and done" },
    { path: "spec.entities.repair_jobs.workflow", origin: "customer_stated", evidence: "statuses new and done" },
    { path: "spec.entities.repair_jobs.workflow.initial", origin: "customer_stated", evidence: "new jobs start new" },
    { path: "spec.entities.repair_jobs.workflow.transitions", origin: "inferred", question: "Should new transition to done?" },
    { path: "spec.entities.customers.fields.name.required", origin: "customer_stated", evidence: "customers with a name" },
    { path: "spec.entities.customers.fields.repair_job.required", origin: "inferred", question: "Is the relation required?" },
    { path: "spec.entities.customers.fields.repair_job.relation", origin: "customer_stated", evidence: "customers link to repair jobs" },
    { path: "setupForm.questions.initial_jobs", origin: "customer_stated", evidence: "track repair jobs" },
  ];
  return {
    contractVersion: 2,
    provenance: missingProvenance
      ? provenance.filter((d) => d.path !== "spec.app.currency")
      : provenance,
    spec: {
      specVersion: 1,
      app: { name: "Orbit Fix", tagline: "Repairs", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "repair_jobs",
          name: "Repair job",
          pluralName: "Repair jobs",
          titleField: "title",
          fields: [
            { key: "title", label: "Title", type: "text", required: true },
            { key: "status", label: "Status", type: "select", options: ["new", "done"], required: true },
          ],
          workflow: {
            field: "status",
            initial: "new",
            states: [
              { key: "new", label: "New", category: "not_started" },
              { key: "done", label: "Done", category: "done" },
            ],
            transitions: [{ from: "new", to: "done" }],
          },
          views: [{ key: "all_jobs", name: "All jobs", type: "table", columns: ["title", "status"] }],
        },
        {
          key: "customers",
          name: "Customer",
          pluralName: "Customers",
          titleField: "name",
          fields: [
            { key: "name", label: "Name", type: "text", required: true },
            {
              key: "repair_job",
              label: "Repair job",
              type: "relation",
              relation: { entity: "repair_jobs" },
              required: false,
            },
          ],
          views: [],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Repair jobs", entity: "repair_jobs" }],
    },
    setupForm: {
      sections: [
        {
          key: "whatever",
          title: "Whatever",
          questions: [
            {
              key: "initial_jobs",
              label: "Initial jobs",
              type: "table",
              entity: "repair_jobs",
              columns: [
                { key: "title", label: "Title", field: "title", type: "text" },
                { key: "status", label: "Status", field: "status", type: "select" },
              ],
            },
          ],
        },
      ],
    },
  };
}

function runnerFor(raw: Record<string, unknown>): DiscoveryRunner {
  return async (_prompt, context) => {
    if (context?.stage === "fidelity_audit") return PASS;
    return JSON.stringify(raw);
  };
}

describe("v2 discovery contract compilation", () => {
  test("compiles canonical blueprint and remaps provenance to compiled paths", async () => {
    let discoveryPrompt = "";
    const runner: DiscoveryRunner = async (prompt, context) => {
      if (context?.stage === "fidelity_audit") return PASS;
      discoveryPrompt = prompt;
      return JSON.stringify(v2Raw());
    };
    const outcome = await discoverAppBlueprintWithMetadata(INPUT, runner);
    expect(discoveryPrompt).toContain("contractVersion: 2");
    expect(discoveryPrompt).toContain("provenance");
    expect(outcome.contractVersion).toBe(2);
    expect(outcome.blueprint.spec.entities.map((e) => e.key)).toEqual(["customer", "repair_job"]);
    expect(outcome.provenance?.decisions.find((d) => d.path === "setupForm.questions.load_repair_job")).toBeTruthy();
    // inferred decisions are preserved as blocking for operator resolution
    expect(outcome.unresolved.map((d) => d.path).sort()).toEqual([
      "spec.entities.customer.fields.repair_job.required",
      "spec.entities.repair_job.fields.title.required",
      "spec.entities.repair_job.workflow.transitions",
    ]);
    const trace = getDb()
      .prepare("SELECT status, metadata_json FROM pipeline_traces ORDER BY rowid DESC LIMIT 1")
      .get() as { status: string; metadata_json: string };
    expect(trace.status).toBe("failed");
    expect(JSON.parse(trace.metadata_json)).toMatchObject({
      contractVersion: 2,
      unresolvedDecisionCount: 3,
    });
  });

  test("missing provenance path becomes an unresolved blocker and blueprint-only API throws decision error", async () => {
    const runner = runnerFor(v2Raw(true));
    await expect(discoverAppBlueprint(INPUT, runner)).rejects.toBeInstanceOf(
      DiscoveryOperatorDecisionError
    );
    const runner2 = runnerFor(v2Raw(true));
    try {
      await discoverAppBlueprint(INPUT, runner2);
      throw new Error("expected operator decision error");
    } catch (error) {
      expect(error).toBeInstanceOf(DiscoveryOperatorDecisionError);
      const decisionError = error as DiscoveryOperatorDecisionError;
      expect(decisionError.blueprint.spec.entities.map((e) => e.key)).toEqual([
        "customer",
        "repair_job",
      ]);
      expect(decisionError.decisions.map((d) => d.path)).toContain("spec.app.currency");
      expect(decisionError.message).toMatch(/operator decision/i);
    }
  });

  test("repair turns stay on the v2 contract and update provenance", async () => {
    const invented = v2Raw();
    const spec = invented.spec as { rules: unknown[] };
    spec.rules = [
      {
        key: "invented_rule",
        trigger: { entity: "repair_jobs", event: "create" },
        effects: [{ type: "reject", message: "no" }],
      },
    ];
    const repaired = v2Raw();
    const repairedProv = repaired.provenance as Array<Record<string, unknown>>;
    repairedProv.push({ path: "spec.rules.nonexistent", origin: "inferred", question: "ignore" });
    // remove extra invalid path; repair should be clean v2
    repairedProv.pop();
    let audits = 0;
    let repairPrompt = "";
    const runner: DiscoveryRunner = async (prompt, context) => {
      if (context?.stage === "discovery") return JSON.stringify(invented);
      if (context?.stage === "fidelity_audit") {
        audits += 1;
        if (audits === 1) {
          return JSON.stringify({
            verdict: "repair",
            issues: [
              {
                id: "F1",
                kind: "overreach",
                path: "spec.rules[0]",
                description: "Invented rule",
                briefEvidence: "No rule requested",
                recommendation: "Remove it",
              },
            ],
          });
        }
        return PASS;
      }
      if (context?.stage === "fidelity_repair") {
        repairPrompt = prompt;
        return JSON.stringify(repaired);
      }
      throw new Error("unexpected stage");
    };
    const outcome = await discoverAppBlueprintWithMetadata(INPUT, runner);
    expect(repairPrompt).toContain("contractVersion: 2");
    expect(outcome.blueprint.spec.rules).toEqual([]);
    expect(outcome.contractVersion).toBe(2);
    // v2 raw provenance maps rule path 'spec.rules.invented_rule' was absent -> unresolved? ensure no invented path remains
    expect(outcome.provenance?.decisions.some((d) => d.path === "spec.rules.invented_rule")).toBe(false);
  });
});
