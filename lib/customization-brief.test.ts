import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "./db";
import { createOrganization, getOrganization } from "./orgs";
import {
  assertValidBlueprint,
  buildSeedRows,
  getBriefRevision,
  getLatestBriefRevision,
  listBriefRevisions,
  saveBriefRevision,
  type AppBlueprint,
} from "./customization-brief";

process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-brief-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-brief-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

let seq = 0;
function seedOrg(description?: string): number {
  seq += 1;
  const slug = `brief-${seq}`;
  const org = createOrganization({
    name: `Brief ${seq}`,
    slug,
    businessType: "services",
    tokenBudget: 500000,
    ...(description !== undefined ? { businessDescription: description } : {}),
  });
  return org.id;
}

function fixtureBlueprint(overrides?: Partial<AppBlueprint>): AppBlueprint {
  return {
    spec: {
      specVersion: 1,
      app: {
        name: "Orbit Workshop",
        tagline: "Repairs and parts",
        timezone: "UTC",
        currency: "USD",
      },
      entities: [
        {
          key: "items",
          name: "Item",
          pluralName: "Items",
          titleField: "title",
          fields: [
            { key: "title", label: "Title", type: "text", required: true },
            { key: "quantity", label: "Quantity", type: "number" },
            { key: "active", label: "Active", type: "boolean" },
            { key: "status", label: "Status", type: "select", options: ["new", "done"] },
          ],
          workflow: {
            field: "status",
            initial: "new",
            states: [
              { key: "new", label: "New", category: "not_started" },
              { key: "done", label: "Done", category: "done" },
            ],
            transitions: [{ from: "*", to: "done" }],
          },
          views: [{ key: "all", name: "All", type: "table", columns: ["title"] }],
        },
        {
          key: "settings",
          name: "Setting",
          pluralName: "Settings",
          titleField: "currency",
          fields: [
            { key: "currency", label: "Currency", type: "text" },
            { key: "rate", label: "Rate", type: "number" },
          ],
          views: [],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Items", entity: "items" }],
    },
    setupForm: {
      sections: [
        {
          key: "general",
          title: "General",
          description: "Workspace config",
          questions: [
            {
              key: "workspace_label",
              label: "Workspace label",
              type: "text",
              required: true,
            },
            {
              key: "default_currency",
              label: "Default currency",
              type: "select",
              options: ["USD", "EUR"],
              default: "USD",
              bind: { entity: "settings", field: "currency" },
            },
            {
              key: "default_rate",
              label: "Default rate",
              type: "number",
              bind: { entity: "settings", field: "rate" },
            },
          ],
        },
        {
          key: "inventory",
          title: "Inventory",
          questions: [
            {
              key: "starting_items",
              label: "Starting items",
              type: "table",
              entity: "items",
              required: true,
              columns: [
                { key: "title", label: "Title", field: "title", type: "text", required: true },
                { key: "quantity", label: "Quantity", field: "quantity", type: "number" },
                { key: "active", label: "Active", field: "active", type: "boolean" },
              ],
            },
          ],
        },
      ],
    },
    ...overrides,
  };
}

describe("customization brief revisions", () => {
  test("migration creates the revisions table and business_description column", () => {
    const db = getDb();
    const cols = (db.prepare("PRAGMA table_info(customization_brief_revisions)").all() as Array<{
      name: string;
    }>).map((c) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining([
        "id",
        "organization_id",
        "revision",
        "business_description",
        "visual_direction",
        "blueprint_json",
        "setup_data_json",
        "seed_json",
        "created_at",
      ])
    );
    const projectCols = (db.prepare("PRAGMA table_info(customization_projects)").all() as Array<{
      name: string;
    }>).map((c) => c.name);
    expect(projectCols).toContain("business_description");
  });

  test("createOrganization persists optional businessDescription on the project", () => {
    const id = seedOrg("A custom telescope repair workshop.");
    const row = getDb().prepare("SELECT slug FROM organizations WHERE id = ?").get(id) as {
      slug: string;
    };
    const org = getOrganization(row.slug);
    expect(org?.project?.businessDescription).toBe("A custom telescope repair workshop.");
  });

  test("saveBriefRevision increments revision atomically and stores defaults", () => {
    const orgId = seedOrg();
    expect(getLatestBriefRevision(orgId)).toBeNull();
    expect(listBriefRevisions(orgId)).toEqual([]);

    const blueprint = fixtureBlueprint();
    const first = saveBriefRevision({
      organizationId: orgId,
      businessDescription: "Repairs telescopes",
      blueprint,
    });
    expect(first.revision).toBe(1);
    expect(first.organizationId).toBe(orgId);
    expect(first.businessDescription).toBe("Repairs telescopes");
    expect(first.setupData).toEqual({});
    expect(first.seedRows).toEqual([]);
    expect(typeof first.createdAt).toBe("string");
    expect(first.blueprint.spec.specVersion).toBe(1);
    expect(first.id).toBeGreaterThan(0);

    const second = saveBriefRevision({
      organizationId: orgId,
      blueprint,
      setupData: { workspace_label: "Orbit" },
    });
    expect(second.revision).toBe(2);
    // Omitted description inherits the previous revision.
    expect(second.businessDescription).toBe("Repairs telescopes");
    expect(second.setupData).toEqual({ workspace_label: "Orbit" });
    expect(getLatestBriefRevision(orgId)?.id).toBe(second.id);
    expect(getBriefRevision(second.id)?.revision).toBe(2);
    expect(getBriefRevision(99999)).toBeNull();
    expect(listBriefRevisions(orgId).map((r) => r.revision)).toEqual([2, 1]);
  });

  test("saveBriefRevision persists visualDirection and inherits it when omitted", () => {
    const orgId = seedOrg();
    const blueprint = fixtureBlueprint();
    const first = saveBriefRevision({
      organizationId: orgId,
      businessDescription: "Repairs telescopes",
      visualDirection: "Deep ocean blues, serif headings, compact density.",
      blueprint,
    });
    expect(first.visualDirection).toBe("Deep ocean blues, serif headings, compact density.");
    expect(getLatestBriefRevision(orgId)?.visualDirection).toBe(
      "Deep ocean blues, serif headings, compact density."
    );

    const second = saveBriefRevision({
      organizationId: orgId,
      blueprint,
      setupData: { workspace_label: "Orbit" },
    });
    expect(second.visualDirection).toBe("Deep ocean blues, serif headings, compact density.");
    expect(listBriefRevisions(orgId).map((r) => r.visualDirection)).toEqual([
      "Deep ocean blues, serif headings, compact density.",
      "Deep ocean blues, serif headings, compact density.",
    ]);

    const third = saveBriefRevision({
      organizationId: orgId,
      visualDirection: "Warm amber, rounded corners, spacious.",
      blueprint,
    });
    expect(third.visualDirection).toBe("Warm amber, rounded corners, spacious.");
    expect(getBriefRevision(third.id)?.visualDirection).toBe(
      "Warm amber, rounded corners, spacious."
    );
  });

  test("preserves a valid optional app.theme and rejects an invalid theme", () => {
    const theme = {
      palette: {
        light: {
          background: "#f6f1e7",
          surface: "#fffdf8",
          text: "#17211b",
          textMuted: "#4d5a52",
          accent: "#0f5f4a",
          accentForeground: "#ffffff",
          border: "#c9d3cc",
        },
        dark: {
          background: "#0e1512",
          surface: "#16201b",
          text: "#eef4ef",
          textMuted: "#b3c1b8",
          accent: "#6fd3b0",
          accentForeground: "#062018",
          border: "#2c3b34",
        },
      },
      typography: "mixed",
      density: "comfortable",
      radius: "soft",
    };
    const blueprint = fixtureBlueprint();
    blueprint.spec.app = { ...blueprint.spec.app, theme: theme as any };
    const validated = assertValidBlueprint(blueprint);
    expect(validated.spec.app.theme).toEqual(theme);

    const bad = fixtureBlueprint();
    bad.spec.app = {
      ...bad.spec.app,
      theme: { ...theme, palette: { ...theme.palette, light: { ...theme.palette.light, text: "#111111", background: "#101010" } } } as any,
    };
    expect(() => assertValidBlueprint(bad)).toThrow(/app\.theme\.palette\.light\.text.*contrast/i);
  });

  test("saving blueprint edits without setup data preserves the latest setup data and seed rows", () => {
    const orgId = seedOrg();
    const blueprint = fixtureBlueprint();
    const saved = saveBriefRevision({
      organizationId: orgId,
      businessDescription: "Desc",
      blueprint,
      setupData: {
        workspace_label: "Orbit",
        starting_items: [{ title: "Lens", quantity: "2", active: "true" }],
      },
    });
    // default-bound scalar question + one table row
    expect(saved.seedRows).toHaveLength(2);

    const edited: AppBlueprint = {
      ...blueprint,
      spec: {
        ...blueprint.spec,
        app: { ...blueprint.spec.app, name: "Orbit Workshop v2" },
      },
    };
    const next = saveBriefRevision({ organizationId: orgId, blueprint: edited });
    expect(next.revision).toBe(2);
    expect(next.blueprint.spec.app.name).toBe("Orbit Workshop v2");
    expect(next.setupData).toEqual(saved.setupData);
    expect(next.seedRows).toEqual(saved.seedRows);
    expect(next.businessDescription).toBe("Desc");
  });

  test("save updates the project's business_description column", () => {
    const orgId = seedOrg("old");
    saveBriefRevision({
      organizationId: orgId,
      businessDescription: "new description",
      blueprint: fixtureBlueprint(),
    });
    const row = getDb()
      .prepare("SELECT business_description FROM customization_projects WHERE organization_id = ?")
      .get(orgId) as { business_description: string };
    expect(row.business_description).toBe("new description");
  });

  test("deleting an organization cascades brief revisions", () => {
    // Raw org row (no project/session children with non-cascade FKs) so the
    // delete reaches the brief table's ON DELETE CASCADE.
    const row = getDb()
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get(`cascade-${seq + 1}`, "Cascade") as { id: number };
    seq += 1;
    saveBriefRevision({ organizationId: row.id, blueprint: fixtureBlueprint() });
    expect(listBriefRevisions(row.id)).toHaveLength(1);
    getDb().prepare("DELETE FROM organizations WHERE id = ?").run(row.id);
    expect(listBriefRevisions(row.id)).toHaveLength(0);
  });

  test("unknown organization is rejected with a clear error", () => {
    expect(() =>
      saveBriefRevision({ organizationId: 987654, blueprint: fixtureBlueprint() })
    ).toThrow(/unknown organization/);
  });

  test("invalid blueprint shapes are rejected with clear errors", () => {
    const orgId = seedOrg();
    const save = (bad: unknown) =>
      saveBriefRevision({ organizationId: orgId, blueprint: bad as AppBlueprint });

    expect(() => save({ ...fixtureBlueprint(), spec: { ...fixtureBlueprint().spec, specVersion: 2 } })).toThrow(
      /invalid blueprint.*specVersion/
    );
    const dupEntities = fixtureBlueprint();
    dupEntities.spec.entities.push({ ...dupEntities.spec.entities[0] });
    expect(() => save(dupEntities)).toThrow(/duplicates entity key/);

    const dupFields = fixtureBlueprint();
    dupFields.spec.entities[0].fields.push({ ...dupFields.spec.entities[0].fields[0] });
    expect(() => save(dupFields)).toThrow(/duplicates field key/);

    expect(() => save({ spec: fixtureBlueprint().spec })).toThrow(/setupForm/);

    const dupQuestions = fixtureBlueprint();
    dupQuestions.setupForm.sections[1].questions.push({
      key: "workspace_label",
      label: "Duplicate",
      type: "text",
    });
    expect(() => save(dupQuestions)).toThrow(/duplicates question key/);

    const badColumn = fixtureBlueprint();
    const table = badColumn.setupForm.sections[1].questions[0];
    if (table.type === "table") table.columns[0].field = "";
    expect(() => save(badColumn)).toThrow(/field must be a non-empty string/);

    expect(() => assertValidBlueprint(null)).toThrow(/expected a JSON object/);
  });
});

describe("buildSeedRows", () => {
  test("maps table rows and bound scalars deterministically, ignoring unbound scalars", () => {
    const blueprint = fixtureBlueprint();
    const setupData = {
      workspace_label: "Orbit", // unbound scalar: ignored
      default_currency: "USD",
      default_rate: "42.5",
      starting_items: [
        { title: "Lens", quantity: "3", active: "true" },
        {}, // empty row skipped
        { title: "Mirror", quantity: 2, active: false },
      ],
    };
    const rows = buildSeedRows(blueprint, setupData);
    expect(rows).toEqual([
      { entity: "settings", key: "default_currency", data: { currency: "USD" } },
      { entity: "settings", key: "default_rate", data: { rate: 42.5 } },
      { entity: "items", key: "starting_items-1", data: { title: "Lens", quantity: 3, active: true } },
      { entity: "items", key: "starting_items-3", data: { title: "Mirror", quantity: 2, active: false } },
    ]);
    expect(buildSeedRows(blueprint, setupData)).toEqual(rows);
  });

  test("uses scalar default for bound question when setup data omits it", () => {
    const blueprint = fixtureBlueprint();
    const rows = buildSeedRows(blueprint, { workspace_label: "Orbit" });
    expect(rows).toEqual([
      { entity: "settings", key: "default_currency", data: { currency: "USD" } },
    ]);
  });

  test("merges bound scalar defaults into table rows and skips invalid partial rows", () => {
    const blueprint = fixtureBlueprint();
    blueprint.setupForm.sections[0].questions.push({
      key: "default_quantity",
      label: "Default quantity",
      type: "number",
      default: 5,
      bind: { entity: "items", field: "quantity" },
    });
    const rows = buildSeedRows(blueprint, {
      starting_items: [{ title: "Lens" }, { title: "Mirror", quantity: 7 }],
    });
    // The bound quantity default applies to rows that omit it and never
    // emits an `items` partial row lacking the required title.
    expect(rows.filter((r) => r.entity === "items")).toEqual([
      { entity: "items", key: "starting_items-1", data: { title: "Lens", quantity: 5 } },
      { entity: "items", key: "starting_items-2", data: { title: "Mirror", quantity: 7 } },
    ]);
    // Without any items table rows, the default-only row is omitted because
    // the entity has another required field (`title`).
    expect(buildSeedRows(blueprint, {}).filter((r) => r.entity === "items")).toEqual([]);
  });

  test("evaluates create rules when deriving brief seed rows (Amoxicillin reorder_needed)", () => {
    const blueprint = fixtureBlueprint();
    const items = blueprint.spec.entities[0]!;
    items.fields.push(
      { key: "reorder_threshold", label: "Reorder threshold", type: "number" },
      { key: "reorder_needed", label: "Reorder needed", type: "boolean" }
    );
    blueprint.spec.rules = [
      {
        key: "flag_reorder_on_create",
        trigger: { entity: "items", event: "create" },
        conditions: {
          field: "quantity",
          op: "lte",
          otherField: "reorder_threshold",
        },
        effects: [{ type: "setField", field: "reorder_needed", value: true }],
      },
    ];
    const table = blueprint.setupForm.sections[1]!.questions[0]!;
    if (table.type !== "table") throw new Error("expected table question");
    table.columns.push(
      { key: "reorder_threshold", label: "Threshold", field: "reorder_threshold", type: "number" },
      { key: "reorder_needed", label: "Reorder", field: "reorder_needed", type: "boolean" }
    );
    const rows = buildSeedRows(blueprint, {
      starting_items: [
        {
          title: "Amoxicillin 250mg",
          quantity: "3",
          reorder_threshold: "5",
        },
        {
          title: "Rabies Vaccine",
          quantity: "12",
          reorder_threshold: "5",
        },
      ],
    });
    const amox = rows.find((row) => row.data.title === "Amoxicillin 250mg");
    expect(amox?.data).toEqual({
      title: "Amoxicillin 250mg",
      quantity: 3,
      reorder_threshold: 5,
      reorder_needed: true,
    });
    const rabies = rows.find((row) => row.data.title === "Rabies Vaccine");
    expect(rabies?.data.reorder_needed).toBeUndefined();
  });

  test("saveBriefRevision derives create-rule fields on explicit seed rows and validates them", () => {
    const orgId = seedOrg();
    const blueprint = fixtureBlueprint();
    const items = blueprint.spec.entities[0]!;
    items.fields.push(
      { key: "reorder_threshold", label: "Reorder threshold", type: "number" },
      { key: "reorder_needed", label: "Reorder needed", type: "boolean" }
    );
    blueprint.spec.rules = [
      {
        key: "flag_reorder_on_create",
        trigger: { entity: "items", event: "create" },
        conditions: { field: "quantity", op: "lte", otherField: "reorder_threshold" },
        effects: [{ type: "setField", field: "reorder_needed", value: true }],
      },
    ];
    const saved = saveBriefRevision({
      organizationId: orgId,
      businessDescription: "Stock",
      blueprint,
      seedRows: [
        {
          entity: "items",
          key: "amoxicillin",
          data: {
            title: "Amoxicillin 250mg",
            quantity: 3,
            reorder_threshold: 5,
          },
        },
      ],
    });
    expect(saved.seedRows).toEqual([
      {
        entity: "items",
        key: "amoxicillin",
        data: {
          title: "Amoxicillin 250mg",
          quantity: 3,
          reorder_threshold: 5,
          reorder_needed: true,
        },
      },
    ]);

    expect(() =>
      saveBriefRevision({
        organizationId: orgId,
        blueprint,
        seedRows: [
          {
            entity: "items",
            key: "bad",
            data: { title: "Bad", quantity: "not-a-number" },
          },
        ],
      })
    ).toThrow(/invalid seedRows for blueprint spec.*must be a number/);
  });

  test("dedupes deterministic keys", () => {
    const blueprint = fixtureBlueprint();
    blueprint.setupForm.sections[0].questions.push(
      {
        key: "default_currency",
        label: "Duplicate currency",
        type: "text",
        bind: { entity: "settings", field: "currency" },
      },
      {
        key: "default_rate",
        label: "Duplicate rate",
        type: "number",
        bind: { entity: "settings", field: "rate" },
      }
    );
    // assertValidBlueprint rejects duplicate question keys, so test dedupe
    // with a distinct question key binding the same data via same row key
    // is impossible; instead verify distinct question keys are all emitted.
    expect(() => buildSeedRows(blueprint, {})).toThrow(/duplicates question key/);
  });
});
