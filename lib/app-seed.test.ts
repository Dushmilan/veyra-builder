import { describe, expect, test } from "vitest";
import type { AppSpec } from "./app-spec";
import {
  compareSeedFileRows,
  evaluateSeedRowsForCreate,
  projectSeedRowsForSpec,
  validateSeedRowsAgainstSpec,
  validateSeedRowsDerivedInvariants,
} from "./app-seed";

const INVENTORY_SPEC: AppSpec = {
  specVersion: 1,
  app: {
    name: "Clinic Stock",
    tagline: "Keep shelves stocked",
    timezone: "UTC",
    currency: "USD",
  },
  entities: [
    {
      key: "inventory_items",
      name: "Inventory Item",
      pluralName: "Inventory Items",
      titleField: "name",
      fields: [
        { key: "name", label: "Name", type: "text", required: true },
        {
          key: "category",
          label: "Category",
          type: "select",
          options: ["Vaccine", "Medication"],
        },
        { key: "quantity_on_hand", label: "Quantity on hand", type: "number" },
        { key: "reorder_threshold", label: "Reorder threshold", type: "number" },
        { key: "reorder_needed", label: "Reorder needed", type: "boolean" },
        { key: "restock_delta", label: "Restock delta", type: "number" },
        { key: "notes", label: "Notes", type: "long_text" },
      ],
      views: [],
    },
    {
      key: "suppliers",
      name: "Supplier",
      pluralName: "Suppliers",
      titleField: "name",
      fields: [{ key: "name", label: "Name", type: "text", required: true }],
      views: [],
    },
  ],
  rules: [
    {
      key: "flag_reorder_on_create",
      name: "Flag items at or below threshold",
      trigger: { entity: "inventory_items", event: "create" },
      conditions: {
        field: "quantity_on_hand",
        op: "lte",
        otherField: "reorder_threshold",
      },
      effects: [{ type: "setField", field: "reorder_needed", value: true }],
    },
  ],
  dashboards: [],
  navigation: [{ label: "Inventory", entity: "inventory_items" }],
};

function amoxRows(overrides: Record<string, unknown> = {}) {
  return [
    {
      entity: "inventory_items",
      key: "amoxicillin",
      data: {
        name: "Amoxicillin 250mg",
        category: "Medication",
        quantity_on_hand: 3,
        reorder_threshold: 5,
        ...overrides,
      },
    },
  ];
}

describe("evaluateSeedRowsForCreate", () => {
  test("materializes create-rule derived fields like the runtime create path (Amoxicillin)", () => {
    const result = evaluateSeedRowsForCreate(INVENTORY_SPEC, amoxRows());
    expect(result.issues).toEqual([]);
    expect(result.rows[0]!.data).toEqual({
      name: "Amoxicillin 250mg",
      category: "Medication",
      quantity_on_hand: 3,
      reorder_threshold: 5,
      reorder_needed: true,
    });
  });

  test("derives false/omits effect when condition does not match and overwrites wrong raw derived value", () => {
    const result = evaluateSeedRowsForCreate(INVENTORY_SPEC, [
      ...amoxRows({ quantity_on_hand: 12, reorder_threshold: 5 }),
      ...amoxRows({ reorder_needed: false }),
    ]);
    expect(result.issues).toEqual([]);
    expect((result.rows[0]!.data as Record<string, unknown>).reorder_needed).toBeUndefined();
    expect((result.rows[1]!.data as Record<string, unknown>).reorder_needed).toBe(true);
  });

  test("supports condition combinators, defaults, fromField, addToField, and unordered numeric equality", () => {
    const spec: AppSpec = {
      ...INVENTORY_SPEC,
      entities: [
        {
          ...INVENTORY_SPEC.entities[0]!,
          fields: [
            ...INVENTORY_SPEC.entities[0]!.fields,
            { key: "kind", label: "Kind", type: "text", default: "stock" },
            { key: "display_note", label: "Display note", type: "text" },
          ],
        },
      ],
      rules: [
        {
          key: "copy_name",
          trigger: { entity: "inventory_items", event: "create" },
          conditions: {
            all: [
              { field: "kind", op: "eq", value: "stock" },
              {
                any: [
                  { field: "quantity_on_hand", op: "lt", value: 0 },
                  { not: { field: "quantity_on_hand", op: "gt", value: 10 } },
                ],
              },
            ],
          },
          effects: [
            { type: "setField", field: "display_note", fromField: "name" },
            { type: "addToField", field: "restock_delta", delta: 4 },
          ],
        },
      ],
    };
    const result = evaluateSeedRowsForCreate(spec, amoxRows());
    expect(result.issues).toEqual([]);
    expect(result.rows[0]!.data).toMatchObject({
      kind: "stock",
      display_note: "Amoxicillin 250mg",
      restock_delta: 4,
    });
  });

  test("fails closed on guard rejections, reject effects, unknown fields and invalid values", () => {
    const guardSpec: AppSpec = {
      ...INVENTORY_SPEC,
      rules: [
        {
          key: "low_stock_reject",
          trigger: { entity: "inventory_items", event: "create" },
          guards: [
            {
              type: "condition",
              when: { field: "quantity_on_hand", op: "lt", value: 0 },
              message: "quantity cannot be negative",
            },
          ],
          effects: [{ type: "reject", message: "never reached" }],
        },
      ],
    };
    const rejected = evaluateSeedRowsForCreate(
      guardSpec,
      amoxRows({ quantity_on_hand: -1 })
    );
    expect(rejected.issues[0]!.message).toMatch(/quantity cannot be negative/);

    const guard2 = evaluateSeedRowsForCreate(guardSpec, amoxRows({ quantity_on_hand: 2 }));
    expect(guard2.issues[0]!.message).toMatch(/rule low_stock_reject rejected: never reached/);

    const invalid = evaluateSeedRowsForCreate(INVENTORY_SPEC, [
      {
        entity: "inventory_items",
        key: "bad",
        data: { name: "Bad", category: "Obsolete", mystery: 1 },
      },
    ]);
    const messages = invalid.issues.map((i) => `${i.path}:${i.message}`).join("\n");
    expect(messages).toMatch(/unknown field/);
    expect(messages).toMatch(/category must be one of the configured options/);
  });

  test("fails closed on unsupported non-current-record effects for seed rows", () => {
    const spec: AppSpec = {
      ...INVENTORY_SPEC,
      rules: [
        {
          key: "make_supplier",
          trigger: { entity: "inventory_items", event: "create" },
          effects: [
            {
              type: "createRecord",
              entity: "suppliers",
              data: { name: "Auto Supplier" },
            },
          ],
        },
      ],
    };
    const result = evaluateSeedRowsForCreate(spec, amoxRows());
    expect(result.issues[0]!.message).toMatch(/createRecord.*not supported during seed evaluation/);
  });
});

describe("derived invariant + sync validation", () => {
  test("reports missing or wrong derived fields with rule/field diagnostics", () => {
    const missing = validateSeedRowsDerivedInvariants(INVENTORY_SPEC, amoxRows());
    expect(missing).toHaveLength(1);
    expect(missing[0]!.path).toBe("seed[0].data.reorder_needed");
    expect(missing[0]!.message).toMatch(/reorder_needed/);
    expect(missing[0]!.message).toMatch(/flag_reorder_on_create/);
    expect(missing[0]!.message).toMatch(/requires true/);

    const wrong = validateSeedRowsDerivedInvariants(
      INVENTORY_SPEC,
      amoxRows({ reorder_needed: false })
    );
    expect(wrong).toHaveLength(1);
    expect(wrong[0]!.message).toMatch(/is false.*requires true/);

    const valid = validateSeedRowsDerivedInvariants(
      INVENTORY_SPEC,
      amoxRows({ reorder_needed: true })
    );
    expect(valid).toEqual([]);
  });

  test("validateSeedRowsAgainstSpec combines schema issues and derived invariants", () => {
    const issues = validateSeedRowsAgainstSpec(INVENTORY_SPEC, [
      {
        entity: "inventory_items",
        key: "amoxicillin",
        data: {
          name: "Amoxicillin 250mg",
          category: "Medication",
          quantity_on_hand: 3,
          reorder_threshold: 5,
          bogus: true,
        },
      },
    ]);
    expect(issues.some((i) => i.message.includes("unknown field"))).toBe(true);
    expect(issues.some((i) => i.message.includes("derived field reorder_needed"))).toBe(true);
  });

  test("projects brief rows onto the effective spec without mutating input", () => {
    const rows = [
      {
        entity: "inventory_items",
        key: "a",
        data: { name: "A", reorder_needed: true, removed_field: "x" },
      },
      { entity: "removed_entity", key: "r", data: { name: "R" } },
    ];
    const projected = projectSeedRowsForSpec(rows, INVENTORY_SPEC);
    expect(projected).toEqual([
      { entity: "inventory_items", key: "a", data: { name: "A", reorder_needed: true } },
    ]);
    expect(rows[0]!.data).toHaveProperty("removed_field");
  });

  test("compareSeedFileRows validates synchronized seed.json rows including derived fields", () => {
    const expected = [
      {
        entity: "inventory_items",
        id: "11111111-1111-4111-8111-111111111111",
        data: {
          name: "Amoxicillin 250mg",
          category: "Medication",
          quantity_on_hand: 3,
          reorder_threshold: 5,
          reorder_needed: true,
        },
      },
    ];
    expect(compareSeedFileRows(INVENTORY_SPEC, expected, expected)).toEqual([]);

    const missingDerived = compareSeedFileRows(INVENTORY_SPEC, expected, [
      {
        ...expected[0]!,
        data: {
          name: "Amoxicillin 250mg",
          category: "Medication",
          quantity_on_hand: 3,
          reorder_threshold: 5,
        },
      },
    ]);
    expect(missingDerived).toHaveLength(1);
    expect(missingDerived[0]!.message).toMatch(/reorder_needed is missing/);

    const wrongDerived = compareSeedFileRows(INVENTORY_SPEC, expected, [
      {
        ...expected[0]!,
        data: { ...expected[0]!.data, reorder_needed: false, stale: "x" },
      },
    ]);
    const messages = wrongDerived.map((i) => i.message).join("\n");
    expect(messages).toMatch(/reorder_needed is false; expected true/);
    expect(messages).toMatch(/unexpected field stale/);

    const missingRow = compareSeedFileRows(INVENTORY_SPEC, expected, []);
    expect(missingRow[0]!.message).toMatch(/missing seed row inventory_items/);

    const invalid = compareSeedFileRows(INVENTORY_SPEC, expected, { nope: true });
    expect(invalid[0]!.message).toMatch(/must be a JSON array/);
  });
});
