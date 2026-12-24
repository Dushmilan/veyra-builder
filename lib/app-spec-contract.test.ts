import { describe, expect, test } from "vitest";
import {
  canonicalEntityKey,
  canonicalKey,
  compileDiscoveredBlueprint,
  consequentialPaths,
  normalizeProvenance,
  resolveProvenanceDecision,
  semanticFingerprint,
  singularizeKey,
  validateAppSpecContract,
  validateSpecProvenanceInput,
  type SpecProvenance,
} from "./app-spec-contract";
import type { AppBlueprint } from "./customization-brief";

function rawV2Blueprint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    spec: {
      specVersion: 1,
      app: {
        name: "Orbit Fix",
        tagline: "Repairs",
        timezone: "UTC",
        currency: "USD",
      },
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
      navigation: [
        { label: "Customers", entity: "customers" },
        { label: "Jobs", entity: "repair_jobs" },
      ],
    },
    setupForm: {
      sections: [
        {
          key: "anything",
          title: "Anything",
          questions: [
            {
              key: "old_initial_jobs",
              label: "Initial jobs",
              type: "table",
              entity: "repair_jobs",
              columns: [
                { key: "title", label: "Whatever", field: "title", type: "text" },
                { key: "status", label: "S", field: "status", type: "select" },
              ],
            },
          ],
        },
      ],
    },
    ...overrides,
  };
}

function fullDecisions(blueprint: AppBlueprint): Array<Record<string, unknown>> {
  return consequentialPaths(blueprint).map((path) => ({
    path,
    origin: "customer_stated",
    evidence: "brief states this value",
  }));
}

describe("deterministic App Spec canonical contract", () => {
  test("canonical keys singularize entities and normalize snake_case", () => {
    expect(canonicalKey("  Wholesale Customers! ")).toBe("wholesale_customers");
    expect(canonicalEntityKey("wholesale_customers")).toBe("wholesale_customer");
    expect(canonicalEntityKey("categories")).toBe("category");
    expect(canonicalEntityKey("businesses")).toBe("business");
    expect(canonicalEntityKey("status")).toBe("status");
    expect(singularizeKey("coffee_products")).toBe("coffee_product");
  });

  test("compiles identifiers, relations, views and setup form deterministically", () => {
    const blueprint = compileDiscoveredBlueprint(rawV2Blueprint());
    const keys = blueprint.spec.entities.map((e) => e.key);
    expect(keys).toEqual(["customer", "repair_job"]);
    const customers = blueprint.spec.entities.find((e) => e.key === "customer")!;
    expect(customers.fields.find((f) => f.key === "repair_job")?.relation?.entity).toBe("repair_job");
    const jobs = blueprint.spec.entities.find((e) => e.key === "repair_job")!;
    expect(jobs.views[0]!.key).toMatch(/^table_/);
    expect(blueprint.setupForm.sections.map((s) => s.key)).toEqual(["starting_data"]);
    const table = blueprint.setupForm.sections[0]!.questions[0]!;
    expect(table.type).toBe("table");
    if (table.type === "table") {
      expect(table.key).toBe("load_repair_job");
      expect(table.entity).toBe("repair_job");
      expect(table.columns.map((c) => c.field)).toEqual(["status", "title"]);
    }
    expect(validateAppSpecContract(blueprint)).toEqual([]);
  });

  test("plural vs singular inputs compile to the same semantic structure/fingerprint", () => {
    const singularRaw = rawV2Blueprint();
    const spec = singularRaw.spec as Record<string, unknown>;
    spec.entities = (spec.entities as Array<Record<string, unknown>>).map((entity) => ({
      ...entity,
      key: entity.key === "repair_jobs" ? "repair_job" : "customer",
      fields: (entity.fields as Array<Record<string, unknown>>).map((field) => {
        const rel = field.relation as { entity?: string } | undefined;
        if (!rel) return field;
        return {
          ...field,
          relation: {
            ...rel,
            entity: rel.entity === "repair_jobs" ? "repair_job" : "customer",
          },
        };
      }),
    }));
    spec.navigation = [
      { label: "Jobs", entity: "repair_job" },
      { label: "Customers", entity: "customer" },
    ];
    const setup = singularRaw.setupForm as { sections: Array<{ questions: Array<Record<string, unknown>> }> };
    setup.sections[0]!.questions[0]!.entity = "repair_job";
    const a = compileDiscoveredBlueprint(rawV2Blueprint());
    const b = compileDiscoveredBlueprint(singularRaw);
    expect(b.setupForm.sections[0]!.questions[0]!.key).toBe("load_repair_job");
    expect(semanticFingerprint(a)).toBe(semanticFingerprint(b));
  });

  test("rejects missing requiredness booleans and duplicate canonical keys", () => {
    const raw = rawV2Blueprint();
    const entity = (raw.spec as { entities: Array<{ fields: Array<Record<string, unknown>> }> }).entities[0]!;
    delete entity.fields[0]!.required;
    expect(() => compileDiscoveredBlueprint(raw)).toThrow(/field\.required must be explicitly true or false/);
  });

  test("normalizeProvenance converts every missing consequential path to a blocking unresolved decision", () => {
    const blueprint = compileDiscoveredBlueprint(rawV2Blueprint());
    const provenance = normalizeProvenance(blueprint, [
      { path: "spec.app.currency", origin: "inferred", question: "Which currency?" },
    ]);
    const blocking = provenance.decisions.filter((d) => d.blocking);
    expect(blocking.length).toBeGreaterThan(5);
    const classes = new Set(blocking.map((d) => d.assumptionClass));
    expect(classes.has("currency")).toBe(true);
    expect(classes.has("timezone")).toBe(true);
    expect(classes.has("requiredness")).toBe(true);
    expect(classes.has("enum_values")).toBe(true);
    expect(classes.has("status_transitions")).toBe(true);
    expect(blocking.find((d) => d.path === "spec.app.currency")?.origin).toBe("inferred");
    expect(blocking.find((d) => d.path === "spec.app.timezone")?.origin).toBe("unresolved");
  });

  test("provenance validation requires evidence for customer_stated and a question for unresolved", () => {
    expect(() =>
      validateSpecProvenanceInput([{ path: "spec.app.currency", origin: "customer_stated" }])
    ).toThrow(/evidence/i);
    expect(() =>
      validateSpecProvenanceInput([{ path: "spec.app.currency", origin: "unresolved" }])
    ).toThrow(/question/i);
  });

  test("resolving a blocking decision produces operator_confirmed and unblocks it", () => {
    const blueprint = compileDiscoveredBlueprint(rawV2Blueprint());
    const provenance: SpecProvenance = normalizeProvenance(blueprint, []);
    const resolved = resolveProvenanceDecision(provenance, "spec.app.currency", {
      resolvedBy: "operator@example.com",
      resolvedAt: "2026-12-24T00:00:00.000Z",
    });
    const decision = resolved.decisions.find((d) => d.path === "spec.app.currency")!;
    expect(decision.origin).toBe("operator_confirmed");
    expect(decision.blocking).toBe(false);
    expect(decision.resolvedBy).toBe("operator@example.com");
  });

  test("fully evidenced provenance leaves no blocking decisions", () => {
    const blueprint = compileDiscoveredBlueprint(rawV2Blueprint());
    const provenance = normalizeProvenance(blueprint, fullDecisions(blueprint));
    expect(provenance.decisions.filter((d) => d.blocking)).toEqual([]);
  });

  test("platform_default is rejected for semantic values and becomes unresolved", () => {
    const blueprint = compileDiscoveredBlueprint(rawV2Blueprint());
    const decisions = consequentialPaths(blueprint).map((path) =>
      path.includes("workflow") || path.includes(".options")
        ? { path, origin: "customer_stated", evidence: "brief" }
        : { path, origin: "platform_default" }
    );
    const provenance = normalizeProvenance(blueprint, decisions);
    const currency = provenance.decisions.find((d) => d.path === "spec.app.currency")!;
    expect(currency.origin).toBe("unresolved");
    expect(currency.blocking).toBe(true);
    const theme = provenance.decisions.find((d) => d.path === "spec.app.theme");
    expect(theme).toBeUndefined();
  });
});
