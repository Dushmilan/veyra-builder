import { describe, expect, test } from "vitest";
import {
  checkRepairAuthorization,
  collectDependencyRefs,
  diffBlueprints,
  resolveCanonicalPath,
} from "./blueprint-diff";

function baseBlueprint(): Record<string, unknown> {
  return {
    spec: {
      specVersion: 1,
      app: { name: "Jobs Co", tagline: "Track jobs", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "jobs",
          name: "Job",
          pluralName: "Jobs",
          titleField: "title",
          fields: [
            { key: "title", label: "Title", type: "text", required: true },
            {
              key: "customer",
              label: "Customer",
              type: "relation",
              relation: { entity: "customers" },
            },
          ],
          views: [{ key: "all", name: "All jobs", type: "table" }],
        },
        {
          key: "customers",
          name: "Customer",
          pluralName: "Customers",
          titleField: "name",
          fields: [{ key: "name", label: "Name", type: "text", required: true }],
          views: [{ key: "all", name: "All customers", type: "table" }],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [
        { label: "Jobs", entity: "jobs" },
        { label: "Customers", entity: "customers" },
      ],
    },
    setupForm: { sections: [] },
  };
}

describe("diffBlueprints", () => {
  test("reports added/modified canonical paths, hashes, and dependency/dangling ref changes", () => {
    const before = baseBlueprint();
    const after = structuredClone(before) as {
      spec: {
        app: { name: string };
        entities: Array<
          Record<string, unknown> & { key: string; fields: Array<Record<string, unknown>> }
        >;
        rules: Array<Record<string, unknown>>;
        navigation: Array<Record<string, unknown>>;
      };
    };
    after.spec.app.name = "Jobs Co 2";
    after.spec.entities[1].fields.push({ key: "email", label: "Email", type: "text" });
    after.spec.rules.push({
      key: "notify",
      trigger: { entity: "invoices", event: "create" },
    });
    after.spec.entities.push({
      key: "invoices",
      name: "Invoice",
      pluralName: "Invoices",
      titleField: "number",
      fields: [
        { key: "number", label: "Number", type: "text", required: true },
        {
          key: "job",
          label: "Job",
          type: "relation",
          relation: { entity: "jobs" },
        },
        {
          key: "ghost",
          label: "Ghost",
          type: "relation",
          relation: { entity: "nobody" },
        },
      ],
      views: [],
    });
    after.spec.navigation.push({ label: "Invoices", entity: "invoices" });

    const diff = diffBlueprints(before, after);
    expect(diff.beforeSha256).not.toBe(diff.afterSha256);
    expect(diff.added).toEqual(
      expect.arrayContaining([
        "spec.entities[key=invoices]",
        "spec.entities[key=customers].fields[key=email]",
        "spec.rules[key=notify]",
        "spec.navigation[2]",
      ])
    );
    expect(diff.modified).toContain("spec.app.name");
    expect(diff.removed).toEqual([]);
    expect(diff.changedPaths).toEqual(
      Array.from(new Set([...diff.added, ...diff.removed, ...diff.modified])).sort()
    );

    expect(diff.dependencyRefs.added).toEqual(
      expect.arrayContaining([
        {
          from: "spec.entities[key=invoices].fields[key=job]",
          kind: "relation",
          target: "entity:jobs",
        },
        {
          from: "spec.rules[key=notify]",
          kind: "rule_trigger",
          target: "entity:invoices",
        },
        {
          from: "spec.navigation[2]",
          kind: "navigation",
          target: "entity:invoices",
        },
      ])
    );
    expect(diff.danglingRefs.before).toEqual([]);
    expect(diff.danglingRefs.introduced).toEqual([
      {
        from: "spec.entities[key=invoices].fields[key=ghost]",
        kind: "relation",
        target: "entity:nobody",
      },
    ]);
  });

  test("keyed and LCS-matched array removals do not cascade into siblings", () => {
    const before = baseBlueprint();
    const beforeSpec = (before as { spec: Record<string, unknown> }).spec;
    beforeSpec.rules = [
      { key: "a", trigger: { entity: "jobs", event: "create" } },
      { key: "b", trigger: { entity: "jobs", event: "update" } },
    ];
    beforeSpec.navigation = [
      { label: "Jobs", entity: "jobs" },
      { label: "Customers", entity: "customers" },
      { label: "Jobs again", entity: "jobs" },
      { label: "Ghost", entity: "ghost" },
    ];
    const after = structuredClone(before);
    const afterSpec = (after as { spec: Record<string, unknown> }).spec;
    afterSpec.rules = [
      { key: "b", trigger: { entity: "jobs", event: "update" } },
    ];
    afterSpec.navigation = [
      { label: "Jobs", entity: "jobs" },
      { label: "Jobs again", entity: "jobs" },
    ];

    const diff = diffBlueprints(before, after);
    expect(diff.added).toEqual([]);
    expect(diff.modified).toEqual([]);
    expect(diff.removed).toEqual([
      "spec.navigation[1]",
      "spec.navigation[3]",
      "spec.rules[key=a]",
    ]);
    expect(diff.danglingRefs.before).toEqual([
      {
        from: "spec.navigation[3]",
        kind: "navigation",
        target: "entity:ghost",
      },
    ]);
    expect(diff.danglingRefs.resolved).toEqual([
      {
        from: "spec.navigation[3]",
        kind: "navigation",
        target: "entity:ghost",
      },
    ]);
  });

  test("resolves finding index paths to canonical keyed paths", () => {
    const blueprint = baseBlueprint();
    expect(resolveCanonicalPath(blueprint, "spec.entities[0].workflow")).toBe(
      "spec.entities[key=jobs].workflow"
    );
    expect(resolveCanonicalPath(blueprint, "spec.entities[1].fields[0]")).toBe(
      "spec.entities[key=customers].fields[key=name]"
    );
    expect(resolveCanonicalPath(blueprint, "spec.navigation[0]")).toBe(
      "spec.navigation[0]"
    );
  });

  test("accepts changes within the finding path and flags unrelated changes", () => {
    const before = baseBlueprint();
    (before as { spec: { rules: unknown[] } }).spec.rules = [
      {
        key: "invented_rule",
        trigger: { entity: "jobs", event: "create" },
        effects: [{ type: "reject", message: "nope" }],
      },
    ];
    const clean = structuredClone(before);
    (clean as { spec: { rules: unknown[] } }).spec.rules = [];
    const diff = diffBlueprints(before, clean);
    const authorized = checkRepairAuthorization(
      before,
      clean,
      diff,
      [{ path: "spec.rules[0]" }]
    );
    expect(authorized.status).toBe("authorized");
    expect(authorized.unauthorizedPaths).toEqual([]);
    expect(authorized.authorizedPaths).toEqual(["spec.rules[key=invented_rule]"]);

    const extra = structuredClone(clean);
    (extra as { spec: { app: { name: string } } }).spec.app.name = "Renamed";
    const extraDiff = diffBlueprints(before, extra);
    const unauthorized = checkRepairAuthorization(
      before,
      extra,
      extraDiff,
      [{ path: "spec.rules[0]" }]
    );
    expect(unauthorized.status).toBe("unauthorized");
    expect(unauthorized.unauthorizedPaths).toEqual(["spec.app.name"]);
    expect(unauthorized.authorizedPaths).toContain("spec.rules[key=invented_rule]");
  });

  test("authorizes dependent cleanups of references to a removed entity", () => {
    const before = baseBlueprint();
    const after = structuredClone(before) as {
      spec: {
        entities: Array<{
          key: string;
          fields: Array<{ key: string }>;
        }>;
        navigation: Array<{ label: string; entity: string }>;
      };
    };
    after.spec.entities = after.spec.entities.filter((entity) => entity.key !== "customers");
    const jobs = after.spec.entities.find((entity) => entity.key === "jobs");
    jobs!.fields = jobs!.fields.filter((field) => field.key !== "customer");
    after.spec.navigation = after.spec.navigation.filter(
      (item) => item.entity !== "customers"
    );

    const diff = diffBlueprints(before, after);
    const auth = checkRepairAuthorization(before, after, diff, [
      { path: "spec.entities[1]" },
    ]);
    expect(auth.status).toBe("authorized");
    expect(auth.unauthorizedPaths).toEqual([]);
    expect(auth.authorizedPaths).toContain("spec.entities[key=customers]");
    expect(auth.dependentPaths).toEqual([
      "spec.entities[key=jobs].fields[key=customer]",
      "spec.navigation[1]",
    ]);
    expect(diff.danglingRefs.introduced).toEqual([]);
  });

  test("flags all changes when no findings authorize them", () => {
    const before = baseBlueprint();
    const after = structuredClone(before) as { spec: { app: { name: string } } };
    after.spec.app.name = "Renamed";
    const diff = diffBlueprints(before, after);
    const auth = checkRepairAuthorization(before, after, diff, []);
    expect(auth.status).toBe("unauthorized");
    expect(auth.unauthorizedPaths).toEqual(["spec.app.name"]);
    expect(auth.notes.some((note) => note.includes("no fidelity findings"))).toBe(true);
  });

  test("collectDependencyRefs includes setup form and relation references", () => {
    const blueprint = baseBlueprint();
    (blueprint as { setupForm: unknown }).setupForm = {
      sections: [
        {
          key: "seed",
          title: "Seed",
          questions: [
            {
              key: "initial_jobs",
              label: "Initial jobs",
              type: "table",
              entity: "jobs",
              columns: [
                { key: "title", label: "Title", field: "title", type: "text" },
                { key: "missing", label: "Missing", field: "nope", type: "text" },
              ],
            },
          ],
        },
      ],
    };
    const refs = collectDependencyRefs(blueprint);
    expect(refs).toEqual(
      expect.arrayContaining([
        {
          from: "spec.entities[key=jobs].fields[key=customer]",
          kind: "relation",
          target: "entity:customers",
        },
        {
          from: "setupForm.sections[key=seed].questions[key=initial_jobs]",
          kind: "setup_entity",
          target: "entity:jobs",
        },
        {
          from: "setupForm.sections[key=seed].questions[key=initial_jobs].columns[key=missing]",
          kind: "setup_column",
          target: "field:jobs.nope",
        },
      ])
    );
  });
});
