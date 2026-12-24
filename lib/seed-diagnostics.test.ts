import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, runMigrations } from "./db";
import { createOrganization } from "./orgs";
import type { AppBlueprint } from "./customization-brief";
import { saveBriefRevision } from "./customization-brief";
import {
  compareSeedFileRows,
  diagnoseSetupDataMapping,
  formatSeedDiagnostics,
} from "./app-seed";

const DB = join(tmpdir(), `veyra-seed-diagnostics-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-seed-diagnostics-data-${process.pid}`);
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

const BLUEPRINT: AppBlueprint = {
  spec: {
    specVersion: 1,
    app: { name: "Copper Kettle", tagline: "Wholesale coffee", timezone: "UTC", currency: "USD" },
    entities: [
      {
        key: "coffee_product",
        name: "Coffee product",
        pluralName: "Coffee products",
        titleField: "name",
        fields: [{ key: "name", label: "Name", type: "text", required: true }],
        views: [],
      },
    ],
    rules: [],
    dashboards: [],
    navigation: [{ label: "Products", entity: "coffee_product" }],
  },
  setupForm: {
    sections: [
      {
        key: "starting_data",
        title: "Starting data",
        questions: [
          {
            key: "coffee_products",
            label: "Current coffee products",
            type: "table",
            entity: "coffee_product",
            columns: [{ key: "name", label: "Name", field: "name", type: "text", required: true }],
          },
        ],
      },
    ],
  },
};

describe("seed synchronization diagnostics", () => {
  test("diagnoses setupData vs setup-form key mismatch with expected and actual keys", () => {
    const issues = diagnoseSetupDataMapping(BLUEPRINT, {
      current_coffee_products: [{ name: "Ethiopia" }],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]!.code).toBe("SETUP_QUESTION_KEY_MISMATCH");
    expect(issues[0]!.details).toEqual({
      expectedQuestionKeys: ["coffee_products"],
      actualSetupDataKeys: ["current_coffee_products"],
    });
    expect(issues[0]!.message).toContain("coffee_products");
    expect(issues[0]!.message).toContain("current_coffee_products");
    expect(issues[0]!.message).toContain("zero rows");
    const formatted = formatSeedDiagnostics(issues);
    expect(formatted[0]).toContain("[SETUP_QUESTION_KEY_MISMATCH]");
    expect(formatted[0]).toContain('"expectedQuestionKeys":["coffee_products"]');
    expect(diagnoseSetupDataMapping(BLUEPRINT, { coffee_products: [{ name: "Ethiopia" }] })).toEqual([]);
  });

  test("saveBriefRevision rejects mismatched setupData early instead of letting zero seed rows pass", () => {
    const org = createOrganization({
      name: "Seed Diag",
      slug: "seed-diag",
      businessType: "services",
      tokenBudget: 500000,
    });
    expect(() =>
      saveBriefRevision({
        organizationId: org.id,
        blueprint: BLUEPRINT,
        setupData: { current_coffee_products: [{ name: "Ethiopia" }] },
      })
    ).toThrow(/SETUP_QUESTION_KEY_MISMATCH|do not match setupForm question key/i);
    const saved = saveBriefRevision({
      organizationId: org.id,
      blueprint: BLUEPRINT,
      setupData: { coffee_products: [{ name: "Ethiopia" }] },
    });
    expect(saved.seedRows).toEqual([
      { entity: "coffee_product", key: "coffee_products-1", data: { name: "Ethiopia" } },
    ]);
  });

  test("seed-row comparison issues carry machine-readable codes/details", () => {
    const expected = [
      {
        entity: "coffee_product",
        id: "11111111-1111-4111-8111-111111111111",
        data: { name: "Ethiopia" },
      },
    ];
    const issues = compareSeedFileRows(BLUEPRINT.spec, expected, [
      { ...expected[0], data: { name: "Kenya" } },
      { entity: "coffee_product", id: "22222222-2222-4222-8222-222222222222", data: { name: "X" } },
    ]);
    const codes = issues.map((i) => i.code);
    expect(codes).toContain("SEED_FIELD_MISMATCH");
    expect(codes).toContain("SEED_ROW_NOT_DERIVED");
    const mismatch = issues.find((i) => i.code === "SEED_FIELD_MISMATCH")!;
    expect(mismatch.details).toMatchObject({ field: "name", expected: "Ethiopia", actual: "Kenya" });
  });
});
