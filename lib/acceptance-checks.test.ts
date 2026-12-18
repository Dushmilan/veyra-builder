import { describe, expect, test } from "vitest";
import { validateAppSpec, type AppSpec } from "./app-spec";
import { APP_THEME_PRESETS } from "./app-theme";
import {
  normalizePageSnapshot,
  runAcceptanceChecks,
  type AcceptancePageInput,
  type AcceptanceSeedRow,
} from "./acceptance-checks";

function baseSpec(): AppSpec {
  const raw: AppSpec = {
    specVersion: 1,
    app: {
      name: "Orbit Ops",
      tagline: "Keep the station running",
      timezone: "UTC",
      currency: "USD",
    },
    entities: [
      {
        key: "gear",
        name: "Gear",
        pluralName: "Gear",
        titleField: "name",
        fields: [
          { key: "name", label: "Name", type: "text" },
          { key: "kind", label: "Kind", type: "select", options: ["Core", "Auxiliary"] },
          { key: "units", label: "Units", type: "number" },
          { key: "threshold", label: "Threshold", type: "number" },
          { key: "restock", label: "Restock", type: "boolean" },
        ],
        views: [
          {
            key: "all",
            name: "All gear",
            type: "table",
            columns: ["name", "kind", "units", "threshold", "restock"],
          },
        ],
      },
      {
        key: "crews",
        name: "Crew",
        pluralName: "Crews",
        titleField: "name",
        fields: [
          { key: "name", label: "Name", type: "text" },
          { key: "role", label: "Role", type: "select", options: ["Pilot", "Engineer"] },
        ],
        views: [
          {
            key: "all",
            name: "All crews",
            type: "table",
            columns: ["name", "role"],
          },
        ],
      },
    ],
    rules: [
      {
        key: "flag_restock_on_create",
        name: "Flag low stock",
        trigger: { entity: "gear", event: "create" },
        conditions: { field: "units", op: "lt", otherField: "threshold" },
        effects: [{ type: "setField", field: "restock", value: true }],
      },
    ],
    dashboards: [
      {
        key: "overview",
        name: "Orbit Overview",
        cards: [
          { key: "restock_card", title: "Restock Queue", type: "list", entity: "gear", view: "all" },
          {
            key: "units_card",
            title: "Units Total",
            type: "metric",
            entity: "gear",
            aggregate: "sum",
            field: "units",
          },
        ],
      },
    ],
    navigation: [
      { label: "Gear", entity: "gear" },
      { label: "Crews", entity: "crews" },
    ],
  };
  const validated = validateAppSpec(raw);
  if (!validated.ok) throw new Error(JSON.stringify(validated.errors));
  return validated.spec;
}

function baseSeedRows(): AcceptanceSeedRow[] {
  return [
    { entity: "gear", key: "drive", data: { name: "Drive Core", kind: "Core", units: 3, threshold: 5 } },
    { entity: "crews", key: "ada", data: { name: "Ada", role: "Pilot" } },
  ];
}

function navLinks(): { text: string; href: string }[] {
  return [
    { text: "Gear", href: "/orgs/org-1/app/gear" },
    { text: "Crews", href: "/orgs/org-1/app/crews" },
  ];
}

function basePages(): AcceptancePageInput[] {
  return [
    {
      key: "dashboard",
      path: "/orgs/org-1/app",
      httpStatus: 200,
      status: "ok",
      snapshot: {
        text: "Orbit Ops\nOrbit Overview\nRestock Queue\nUnits Total",
        headings: ["Orbit Ops", "Orbit Overview"],
        links: navLinks(),
      },
    },
    {
      key: "entity-gear",
      path: "/orgs/org-1/app/gear",
      httpStatus: 200,
      status: "ok",
      snapshot: {
        text: "Gear\nDrive Core\nCore\n3\n5\nYes",
        tables: [
          {
            label: "Gear table",
            headers: ["Name", "Kind", "Units", "Threshold", "Restock"],
            rows: [["Drive Core", "Core", "3", "5", "Yes"]],
          },
        ],
        links: navLinks(),
      },
    },
    {
      key: "entity-crews",
      path: "/orgs/org-1/app/crews",
      httpStatus: 200,
      status: "ok",
      snapshot: {
        text: "Crews\nAda\nPilot",
        tables: [
          {
            label: "Crews table",
            headers: ["Name", "Role"],
            rows: [["Ada", "Pilot"]],
          },
        ],
        links: navLinks(),
      },
    },
  ];
}

describe("deterministic acceptance checks (generic App Spec driven)", () => {
  test("passes a clean candidate and reports no failures", () => {
    const spec = baseSpec();
    const report = runAcceptanceChecks({
      spec,
      requiredSpec: spec,
      seedRows: baseSeedRows(),
      pages: basePages(),
    });
    expect(report.applicable).toBe(true);
    expect(report.renderedChecked).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.checks.length).toBeGreaterThan(0);
  });

  test("fails closed when an entity route is missing or returns an error", () => {
    const spec = baseSpec();
    const pages = basePages().filter((page) => page.key !== "entity-crews");
    const missing = runAcceptanceChecks({ spec, seedRows: baseSeedRows(), pages });
    expect(missing.ok).toBe(false);
    expect(missing.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "route",
          target: "route:entity:crews",
        }),
      ])
    );
    expect(missing.failures.map((f) => f.message).join("\n")).toMatch(/crews.*not captured/i);

    const errored = basePages().map((page) =>
      page.key === "entity-gear" ? { ...page, httpStatus: 500 } : page
    );
    const bad = runAcceptanceChecks({ spec, seedRows: baseSeedRows(), pages: errored });
    expect(bad.ok).toBe(false);
    expect(bad.failures.map((f) => f.message).join("\n")).toMatch(/gear.*HTTP 500/);
  });

  test("fails when a brief-required seeded row is not visible, but does not require obsolete rows", () => {
    const spec = baseSpec();
    const pages = basePages().map((page) =>
      page.key === "entity-gear"
        ? {
            ...page,
            snapshot: {
              text: "Gear\nNo records",
              tables: [
                {
                  headers: ["Name", "Kind", "Units", "Threshold", "Restock"],
                  rows: [],
                },
              ],
              links: navLinks(),
            },
          }
        : page
    );
    const report = runAcceptanceChecks({
      spec,
      seedRows: [
        ...baseSeedRows(),
        { entity: "gear", key: "legacy", data: { name: "Old Part", kind: "Legacy", units: 1, threshold: 2 } },
      ],
      pages,
    });
    expect(report.ok).toBe(false);
    const seedFailure = report.failures.find((f) => f.kind === "seed-row");
    expect(seedFailure?.message).toMatch(/Drive Core/);
    expect(report.failures.some((f) => f.kind === "seed-row" && /Old Part/.test(f.message))).toBe(false);
  });

  test("fails when a rule-derived field renders the wrong value", () => {
    const spec = baseSpec();
    const pages = basePages().map((page) =>
      page.key === "entity-gear"
        ? {
            ...page,
            snapshot: {
              ...page.snapshot!,
              text: "Gear\nDrive Core\nCore\n3\n5\nNo",
              tables: [
                {
                  headers: ["Name", "Kind", "Units", "Threshold", "Restock"],
                  rows: [["Drive Core", "Core", "3", "5", "No"]],
                },
              ],
            },
          }
        : page
    );
    const report = runAcceptanceChecks({ spec, seedRows: baseSeedRows(), pages });
    expect(report.ok).toBe(false);
    const failure = report.failures.find((f) => f.kind === "derived-field");
    expect(failure).toBeDefined();
    expect(failure?.message).toMatch(/Restock/);
    expect(failure?.expected).toMatch(/Yes/);
    expect(failure?.actual).toBe("No");
    expect(failure?.message).toMatch(/flag_restock_on_create/);
  });

  test("derives addToField and conditioned rules from arbitrary declarative rules", () => {
    const spec = baseSpec();
    spec.rules = [
      {
        key: "only_low_units",
        trigger: { entity: "gear", event: "create" },
        conditions: { field: "units", op: "lte", value: 2 },
        effects: [{ type: "setField", field: "restock", value: true }],
      },
      {
        key: "bump_units",
        trigger: { entity: "gear", event: "create" },
        conditions: { field: "units", op: "gt", value: 0 },
        effects: [{ type: "addToField", field: "units", delta: 4 }],
      },
    ];
    const pages = basePages().map((page) =>
      page.key === "entity-gear"
        ? {
            ...page,
            snapshot: {
              ...page.snapshot!,
              tables: [
                {
                  headers: ["Name", "Kind", "Units", "Threshold", "Restock"],
                  // units 3 + 4 = 7; condition lte 2 false, so restock stays No.
                  rows: [["Drive Core", "Core", "7", "5", "No"]],
                },
              ],
            },
          }
        : page
    );
    const ok = runAcceptanceChecks({ spec, seedRows: baseSeedRows(), pages });
    expect(ok.failures).toEqual([]);
  });

  test("fails when obsolete select values render in table cells, select options, or stale seed rows", () => {
    const spec = baseSpec();
    const pages = basePages().map((page) =>
      page.key === "entity-crews"
        ? {
            ...page,
            snapshot: {
              text: "Crews\nAda\nNavigator\nOld Hire\nLegacy",
              tables: [
                {
                  headers: ["Name", "Role"],
                  rows: [
                    ["Ada", "Navigator"],
                    ["Old Hire", "Legacy"],
                  ],
                },
              ],
              selects: [
                {
                  label: "Role *",
                  name: "role",
                  value: "Navigator",
                  options: [
                    { value: "", text: "Select…" },
                    { value: "Pilot", text: "Pilot" },
                    { value: "Engineer", text: "Engineer" },
                    { value: "Navigator", text: "Navigator" },
                  ],
                },
              ],
              links: navLinks(),
            },
          }
        : page
    );
    const report = runAcceptanceChecks({
      spec,
      seedRows: [
        ...baseSeedRows(),
        { entity: "crews", key: "old", data: { name: "Old Hire", role: "Legacy" } },
      ],
      pages,
    });
    expect(report.ok).toBe(false);
    const selectFailures = report.failures.filter((f) => f.kind === "select-option");
    expect(selectFailures.length).toBeGreaterThanOrEqual(3);
    const text = selectFailures.map((f) => f.message).join("\n");
    expect(text).toMatch(/Navigator/);
    expect(text).toMatch(/Legacy/);
    expect(text).toMatch(/crews\.role/);
    expect(selectFailures.some((f) => /Old Hire/.test(f.message))).toBe(true);
  });

  test("derives obsolete select values from a previous spec when flat text still shows them", () => {
    const spec = baseSpec();
    const previous = baseSpec();
    const crews = previous.entities.find((entity) => entity.key === "crews")!;
    const role = crews.fields.find((field) => field.key === "role")!;
    role.options = ["Pilot", "Engineer", "Navigator"];
    const pages = basePages().map((page) =>
      page.key === "entity-crews"
        ? {
            ...page,
            snapshot: {
              text: "Crews\nName Role\nAda Pilot\nOld Hire Navigator",
            },
          }
        : page
    );
    const report = runAcceptanceChecks({
      spec,
      requiredSpec: spec,
      previousSpec: previous,
      seedRows: baseSeedRows(),
      pages,
    });
    expect(report.ok).toBe(false);
    expect(report.failures.some((f) => f.kind === "select-option" && /Navigator/.test(f.message))).toBe(true);
  });

  test("checks required dashboard cards, columns, rules, and navigation entries", () => {
    const spec = baseSpec();
    const pages = basePages();
    // Remove a required card title, a column header, and one nav link.
    pages[0]!.snapshot!.text = "Orbit Ops\nOrbit Overview\nRestock Queue";
    pages[0]!.snapshot!.links = [{ text: "Gear", href: "/orgs/org-1/app/gear" }];
    pages[1]!.snapshot!.links = [{ text: "Gear", href: "/orgs/org-1/app/gear" }];
    pages[2]!.snapshot!.links = [{ text: "Gear", href: "/orgs/org-1/app/gear" }];
    pages[1]!.snapshot!.tables = [
      {
        headers: ["Name", "Kind", "Units", "Threshold"],
        rows: [["Drive Core", "Core", "3", "5"]],
      },
    ];
    const report = runAcceptanceChecks({ spec, seedRows: baseSeedRows(), pages });
    expect(report.ok).toBe(false);
    const text = report.failures.map((f) => f.message).join("\n");
    expect(text).toMatch(/Units Total/);
    expect(text).toMatch(/Restock/);
    expect(text).toMatch(/Required navigation entry "Crews"/);
  });

  test("fails spec coverage when the effective App Spec drops required rules/cards/nav/options", () => {
    const required = baseSpec();
    const effective = baseSpec();
    effective.rules = [];
    effective.dashboards[0]!.cards = effective.dashboards[0]!.cards.filter(
      (card) => card.key !== "units_card"
    );
    effective.navigation = effective.navigation.filter((item) => item.entity !== "crews");
    effective.entities
      .find((entity) => entity.key === "crews")!
      .fields.find((field) => field.key === "role")!.options = ["Pilot"];
    const report = runAcceptanceChecks({
      spec: effective,
      requiredSpec: required,
      seedRows: baseSeedRows(),
      pages: basePages(),
    });
    expect(report.ok).toBe(false);
    const kinds = report.failures.map((f) => `${f.kind}:${f.message}`).join("\n");
    expect(kinds).toMatch(/Required rule "flag_restock_on_create"/);
    expect(kinds).toMatch(/Required card "units_card"/);
    expect(kinds).toMatch(/Required navigation entry "Crews"/);
    expect(kinds).toMatch(/crews\.role.*options/i);
  });

  test("requires the effective App Spec to preserve the required app.theme", () => {
    const required = baseSpec();
    required.app.theme = APP_THEME_PRESETS[0];
    const matching = runAcceptanceChecks({
      spec: required,
      requiredSpec: required,
      seedRows: baseSeedRows(),
      pages: basePages(),
    });
    expect(matching.ok).toBe(true);

    const missingSpec = baseSpec();
    const missing = runAcceptanceChecks({
      spec: missingSpec,
      requiredSpec: required,
      seedRows: baseSeedRows(),
      pages: basePages(),
    });
    expect(missing.ok).toBe(false);
    expect(missing.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "theme",
          target: "app.theme",
          message: expect.stringMatching(/theme.*missing/i),
        }),
      ])
    );

    const changedSpec = baseSpec();
    changedSpec.app.theme = APP_THEME_PRESETS[1];
    const changed = runAcceptanceChecks({
      spec: changedSpec,
      requiredSpec: required,
      seedRows: baseSeedRows(),
      pages: basePages(),
    });
    expect(changed.ok).toBe(false);
    expect(changed.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "theme",
          target: "app.theme",
          message: expect.stringMatching(/theme.*(mismatch|match|required)/i),
        }),
      ])
    );
  });

  test("fails when removed workflow/status UI or workflow states are still rendered", () => {
    const spec = baseSpec();
    const previous = baseSpec();
    const prevCrews = previous.entities.find((entity) => entity.key === "crews")!;
    prevCrews.workflow = {
      field: "status",
      initial: "scheduled",
      states: [{ key: "scheduled", label: "SCHEDULED", category: "not_started" }],
      transitions: [],
    };
    prevCrews.fields.push({
      key: "status",
      label: "Status",
      type: "select",
      options: ["SCHEDULED"],
    });
    const pages = basePages().map((page) =>
      page.key === "entity-crews"
        ? {
            ...page,
            snapshot: {
              text: "Crews\nAda\nPilot\nStatus\nSCHEDULED",
              tables: [
                {
                  headers: ["Name", "Role", "Status"],
                  rows: [["Ada", "Pilot", "SCHEDULED"]],
                },
              ],
              links: navLinks(),
            },
          }
        : page
    );
    const report = runAcceptanceChecks({
      spec,
      requiredSpec: spec,
      previousSpec: previous,
      seedRows: baseSeedRows(),
      pages,
    });
    expect(report.ok).toBe(false);
    const messages = report.failures.map((f) => f.message).join("\n");
    expect(messages).toMatch(/Status column/);
    expect(messages).toMatch(/removed workflow status "SCHEDULED"/i);
  });

  test("fails closed when evidence exists without a page snapshot or with evidence errors", () => {
    const spec = baseSpec();
    const pages = basePages().map((page) =>
      page.key === "entity-gear" ? { ...page, snapshot: null } : page
    );
    const missing = runAcceptanceChecks({ spec, seedRows: baseSeedRows(), pages });
    expect(missing.ok).toBe(false);
    expect(missing.failures.some((f) => f.kind === "snapshot")).toBe(true);

    const errored = runAcceptanceChecks({
      spec,
      seedRows: baseSeedRows(),
      pages: basePages(),
      evidenceErrors: ["capture evidence at /tmp/x/evidence.json is malformed"],
    });
    expect(errored.ok).toBe(false);
    expect(errored.failures.some((f) => f.kind === "evidence")).toBe(true);
  });

  test("skips rendered checks when no evidence is provided, but still applies spec coverage", () => {
    const spec = baseSpec();
    const skipped = runAcceptanceChecks({ spec, requiredSpec: spec, seedRows: baseSeedRows(), pages: null });
    expect(skipped.ok).toBe(true);
    expect(skipped.renderedChecked).toBe(false);

    const effective = baseSpec();
    effective.rules = [];
    const sf = runAcceptanceChecks({
      spec: effective,
      requiredSpec: spec,
      seedRows: baseSeedRows(),
      pages: null,
    });
    expect(sf.ok).toBe(false);
    expect(sf.failures.some((f) => f.kind === "rule")).toBe(true);
  });

  test("normalizes raw string and partial snapshots", () => {
    expect(normalizePageSnapshot("  Crews\nAda  ")).toEqual({ text: "  Crews\nAda  " });
    expect(normalizePageSnapshot(null)).toBeNull();
    expect(normalizePageSnapshot("")).toBeNull();
    const normalized = normalizePageSnapshot({
      innerText: "Crews Ada",
      tables: [{ columns: ["Name", "Role"], rows: [["Ada", "Pilot"]] }],
      selects: [{ label: "Role", options: [{ value: "Pilot", label: "Pilot" }] }],
      links: [{ label: "Crews", url: "/orgs/o/app/crews" }],
    });
    expect(normalized?.text).toBe("Crews Ada");
    expect(normalized?.tables?.[0]?.headers).toEqual(["Name", "Role"]);
    expect(normalized?.tables?.[0]?.rows).toEqual([["Ada", "Pilot"]]);
    expect(normalized?.selects?.[0]?.options[0]).toEqual({ value: "Pilot", text: "Pilot" });
    expect(normalized?.links?.[0]).toEqual({ text: "Crews", href: "/orgs/o/app/crews" });
  });

  test("works with flat text snapshots and derives missing rows/values without hardcoded names", () => {
    const spec = baseSpec();
    const pages: AcceptancePageInput[] = [
      {
        key: "dashboard",
        path: "/orgs/org-1/app",
        httpStatus: 200,
        snapshot: { text: "Orbit Overview\nRestock Queue\nUnits Total\nGear\nCrews" },
      },
      {
        key: "entity-gear",
        path: "/orgs/org-1/app/gear",
        httpStatus: 200,
        snapshot: {
          text: [
            "Gear",
            "Name Kind Units Threshold Restock",
            "Drive Core",
            "Kind Core",
            "Units 3",
            "Threshold 5",
            "Restock Yes",
            "Gear Crews",
          ].join("\n"),
        },
      },
      {
        key: "entity-crews",
        path: "/orgs/org-1/app/crews",
        httpStatus: 200,
        snapshot: {
          text: ["Crews", "Name Role", "Ada", "Role Pilot", "Gear Crews"].join("\n"),
        },
      },
    ];
    const report = runAcceptanceChecks({ spec, seedRows: baseSeedRows(), pages });
    expect(report.failures).toEqual([]);
    expect(report.ok).toBe(true);
  });
});
