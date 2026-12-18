import { describe, expect, test } from "vitest";
import {
  APP_SPEC_LIMITS,
  APP_SPEC_VERSION,
  parseAppSpecJson,
  validateAppSpec,
  validateAppSpecOrThrow,
} from "./app-spec";

function makeCafeSpec(): Record<string, any> {
  return {
    specVersion: 1,
    app: {
      name: "Bean & Byte Cafe",
      tagline: "Schedule staff, serve customers, never run out of beans.",
      timezone: "America/New_York",
      currency: "USD",
    },
    entities: [
      {
        key: "staff",
        name: "Staff member",
        pluralName: "Staff",
        icon: "users",
        titleField: "full_name",
        fields: [
          {
            key: "full_name",
            label: "Full name",
            type: "text",
            required: true,
            constraints: { minLength: 1, maxLength: 120 },
          },
          {
            key: "email",
            label: "Email",
            type: "text",
            required: true,
            constraints: { pattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$" },
          },
          {
            key: "role",
            label: "Role",
            type: "select",
            options: ["barista", "shift_lead", "manager"],
            default: "barista",
          },
          {
            key: "appointments_completed",
            label: "Appointments completed",
            type: "number",
            default: 0,
            constraints: { min: 0 },
          },
          { key: "active", label: "Active", type: "boolean", default: true },
        ],
        views: [
          {
            key: "staff_table",
            name: "All staff",
            type: "table",
            columns: ["full_name", "email", "role"],
            sort: [{ field: "full_name", direction: "asc" }],
          },
        ],
        permissions: {
          owner: ["read", "create", "update", "delete", "transition"],
          admin: ["read", "create", "update", "delete", "transition"],
          manager: ["read", "update"],
          employee: ["read"],
          external_collaborator: ["read"],
        },
      },
      {
        key: "stock_items",
        name: "Stock item",
        pluralName: "Stock items",
        icon: "package",
        titleField: "name",
        fields: [
          { key: "name", label: "Name", type: "text", required: true },
          {
            key: "sku",
            label: "SKU",
            type: "text",
            required: true,
            constraints: { pattern: "^[A-Z0-9-]+$" },
          },
          {
            key: "quantity",
            label: "Quantity on hand",
            type: "number",
            required: true,
            default: 0,
            constraints: { min: 0 },
          },
          {
            key: "reorder_level",
            label: "Reorder level",
            type: "number",
            default: 5,
            constraints: { min: 0 },
          },
          {
            key: "category",
            label: "Category",
            type: "select",
            options: ["beans", "milk", "syrup", "pastry", "supplies"],
            default: "beans",
          },
          {
            key: "status",
            label: "Status",
            type: "select",
            options: ["in_stock", "low_stock", "out_of_stock"],
            default: "in_stock",
          },
        ],
        workflow: {
          // field omitted: v1 defaults to "status" and the returned spec normalizes it.
          initial: "in_stock",
          states: [
            { key: "in_stock", label: "In stock", category: "active" },
            { key: "low_stock", label: "Low stock", category: "active" },
            { key: "out_of_stock", label: "Out of stock", category: "cancelled" },
          ],
          transitions: [
            { from: "in_stock", to: "low_stock", roles: ["manager", "admin"] },
            { from: "low_stock", to: "in_stock", roles: ["manager", "admin"] },
            { from: "low_stock", to: "out_of_stock", roles: ["manager"] },
            { from: "in_stock", to: "out_of_stock", roles: ["manager"] },
            { from: "out_of_stock", to: "in_stock", roles: ["manager"] },
          ],
        },
        views: [
          {
            key: "stock_table",
            name: "Stock table",
            type: "table",
            columns: ["name", "sku", "quantity", "status"],
            filters: [{ field: "category", op: "in", value: ["beans", "milk"] }],
            sort: [{ field: "quantity", direction: "asc" }],
          },
          {
            key: "stock_board",
            name: "Stock board",
            type: "board",
            groupBy: "status",
            filters: [{ field: "quantity", op: "lte", value: 5 }],
          },
          {
            key: "stock_list",
            name: "Low stock list",
            type: "list",
            sort: [{ field: "reorder_level", direction: "desc" }],
          },
        ],
        permissions: {
          owner: ["read", "create", "update", "delete", "transition"],
          manager: ["read", "create", "update", "transition"],
          employee: ["read", "update"],
          external_collaborator: ["read"],
        },
      },
      {
        key: "appointments",
        name: "Appointment",
        pluralName: "Appointments",
        icon: "calendar",
        titleField: "client_name",
        fields: [
          {
            key: "appointment_code",
            label: "Appointment code",
            type: "text",
            required: true,
          },
          {
            key: "client_name",
            label: "Client name",
            type: "text",
            required: true,
          },
          { key: "client_email", label: "Client email", type: "text" },
          { key: "starts_at", label: "Starts at", type: "datetime", required: true },
          { key: "ends_at", label: "Ends at", type: "datetime", required: true },
          {
            key: "staff",
            label: "Assigned staff",
            type: "relation",
            relation: { entity: "staff", multiple: false },
          },
          {
            key: "stock_item",
            label: "Stock item used",
            type: "relation",
            relation: { entity: "stock_items" },
          },
          {
            key: "service_package",
            label: "Service package",
            type: "select",
            options: ["espresso_tasting", "latte_class", "pastry_pairing"],
          },
          {
            key: "status",
            label: "Status",
            type: "select",
            options: ["scheduled", "confirmed", "completed", "cancelled"],
            default: "scheduled",
          },
          { key: "notes", label: "Notes", type: "long_text" },
          { key: "is_vip", label: "VIP", type: "boolean", default: false },
        ],
        workflow: {
          field: "status",
          initial: "scheduled",
          states: [
            { key: "scheduled", label: "Scheduled", category: "not_started" },
            { key: "confirmed", label: "Confirmed", category: "active" },
            { key: "completed", label: "Completed", category: "done" },
            { key: "cancelled", label: "Cancelled", category: "cancelled" },
          ],
          transitions: [
            {
              from: "scheduled",
              to: "confirmed",
              roles: ["owner", "admin", "manager", "employee"],
            },
            {
              from: "confirmed",
              to: "completed",
              roles: ["owner", "admin", "manager", "employee"],
            },
            { from: "*", to: "cancelled", roles: ["owner", "admin", "manager"] },
          ],
        },
        views: [
          {
            key: "appointments_calendar",
            name: "Appointment calendar",
            type: "calendar",
            dateField: "starts_at",
            columns: ["client_name", "status", "staff"],
            filters: [{ field: "status", op: "neq", value: "cancelled" }],
          },
          {
            key: "appointments_table",
            name: "All appointments",
            type: "table",
            columns: ["client_name", "starts_at", "ends_at", "staff", "status"],
            filters: [{ field: "is_vip", op: "eq", value: true }],
            sort: [{ field: "starts_at", direction: "asc" }],
          },
          {
            key: "appointments_board",
            name: "Appointment pipeline",
            type: "board",
            groupBy: "status",
          },
          {
            key: "appointments_list",
            name: "VIP list",
            type: "list",
            filters: [{ field: "client_name", op: "contains", value: "VIP" }],
          },
        ],
        permissions: {
          owner: ["read", "create", "update", "delete", "transition"],
          admin: ["read", "create", "update", "delete", "transition"],
          manager: ["read", "create", "update", "transition"],
          employee: ["read", "create", "update", "transition"],
          external_collaborator: ["read"],
        },
      },
      {
        key: "checklist_items",
        name: "Checklist item",
        pluralName: "Checklist items",
        icon: "check-square",
        titleField: "title",
        fields: [
          { key: "title", label: "Title", type: "text", required: true },
          {
            key: "appointment",
            label: "Appointment",
            type: "relation",
            relation: { entity: "appointments" },
          },
          {
            key: "completed",
            label: "Completed",
            type: "boolean",
            default: false,
          },
          { key: "due_date", label: "Due date", type: "date" },
        ],
        views: [
          {
            key: "checklist_table",
            name: "Checklist",
            type: "table",
            columns: ["title", "appointment", "completed"],
          },
        ],
        permissions: {
          owner: ["read", "create", "update", "delete"],
          manager: ["read", "update"],
          employee: ["read", "update"],
        },
      },
    ],
    rules: [
      {
        key: "appointment_no_overlap",
        name: "Prevent double-booking staff",
        trigger: { entity: "appointments", event: "create" },
        guards: [
          {
            type: "requiredWhen",
            fields: ["staff"],
            when: { field: "status", op: "eq", value: "confirmed" },
            message: "A confirmed appointment needs staff.",
          },
          {
            type: "relationRequired",
            field: "staff",
            message: "Choose a staff member.",
          },
          {
            type: "condition",
            when: { field: "ends_at", op: "gt", otherField: "starts_at" },
            message: "Appointment must end after it starts.",
          },
          {
            type: "noTimeOverlap",
            startField: "starts_at",
            endField: "ends_at",
            resourceFields: ["staff"],
            message: "Staff member is already booked during this window.",
          },
        ],
      },
      {
        key: "appointment_update_no_overlap",
        trigger: { entity: "appointments", event: "update" },
        guards: [
          {
            type: "noTimeOverlap",
            startField: "starts_at",
            endField: "ends_at",
            resourceFields: ["staff"],
            message: "Overlapping appointment.",
          },
        ],
        conditions: {
          any: [
            { field: "status", op: "eq", value: "confirmed" },
            { field: "status", op: "eq", value: "scheduled" },
          ],
        },
      },
      {
        key: "unique_stock_sku",
        trigger: { entity: "stock_items", event: "create" },
        guards: [
          {
            type: "unique",
            fields: ["sku"],
            scopeFields: ["category"],
            message: "SKU must be unique per category.",
          },
        ],
      },
      {
        key: "unique_staff_email",
        name: "Unique staff email",
        trigger: { entity: "staff", event: "update" },
        guards: [
          { type: "unique", fields: ["email"], message: "Email already in use." },
        ],
        conditions: { not: { field: "active", op: "eq", value: false } },
      },
      {
        key: "confirm_appointment_checklist",
        name: "Create checklist on confirmation",
        trigger: { entity: "appointments", event: "transition" },
        conditions: {
          all: [
            { field: "status", op: "eq", value: "confirmed" },
            { field: "service_package", op: "is_not_empty" },
          ],
        },
        effects: [
          {
            type: "createRecord",
            entity: "checklist_items",
            data: {
              title: "Pre-visit checklist",
              appointment: { fromField: "appointment_code" },
              completed: false,
            },
          },
        ],
      },
      {
        key: "stock_low_status_sync",
        name: "Mark out-of-stock when quantity is zero",
        trigger: { entity: "stock_items", event: "update" },
        conditions: { field: "quantity", op: "lte", value: 0 },
        effects: [{ type: "setField", field: "status", value: "out_of_stock" }],
      },
      {
        key: "decrement_stock_on_usage",
        name: "Decrement stock when one unit is consumed",
        trigger: { entity: "stock_items", event: "update" },
        conditions: { field: "quantity", op: "gt", value: 0 },
        effects: [{ type: "addToField", field: "quantity", delta: -1 }],
      },
      {
        key: "reject_missing_contact",
        trigger: { entity: "appointments", event: "update" },
        conditions: {
          all: [
            { field: "client_email", op: "is_empty" },
            { not: { field: "is_vip", op: "eq", value: true } },
          ],
        },
        effects: [{ type: "reject", message: "VIP appointments require an email." }],
      },
      {
        key: "complete_appointment_updates_resources",
        name: "Complete appointment updates staff and stock",
        trigger: { entity: "appointments", event: "transition" },
        conditions: { field: "status", op: "eq", value: "completed" },
        effects: [
          {
            type: "updateRelated",
            field: "staff",
            targetField: "appointments_completed",
            delta: 1,
          },
          {
            type: "updateRelated",
            field: "stock_item",
            targetField: "quantity",
            delta: -1,
          },
        ],
      },
    ],
    dashboards: [
      {
        key: "cafe_overview",
        name: "Cafe overview",
        cards: [
          {
            key: "total_appointments",
            title: "Appointments",
            type: "metric",
            entity: "appointments",
            aggregate: "count",
            filter: { field: "status", op: "neq", value: "cancelled" },
          },
          {
            key: "upcoming_appointments",
            title: "Upcoming appointments",
            type: "list",
            entity: "appointments",
            view: "appointments_list",
            limit: 10,
          },
          {
            key: "low_stock_items",
            title: "Low stock",
            type: "list",
            entity: "stock_items",
            view: "stock_list",
            filter: { field: "quantity", op: "lte", value: 5 },
            limit: 5,
          },
          {
            key: "stock_units",
            title: "Units in stock",
            type: "metric",
            entity: "stock_items",
            aggregate: "sum",
            field: "quantity",
          },
          {
            key: "active_staff",
            title: "Active staff",
            type: "metric",
            entity: "staff",
            aggregate: "count",
            filter: { field: "active", op: "eq", value: true },
          },
        ],
      },
      {
        key: "scheduling",
        name: "Scheduling",
        cards: [
          {
            key: "schedule_table",
            title: "Appointments",
            type: "list",
            entity: "appointments",
            view: "appointments_table",
            limit: 20,
          },
        ],
      },
    ],
    navigation: [
      { label: "Appointments", entity: "appointments", icon: "calendar" },
      { label: "Staff", entity: "staff", icon: "users" },
      { label: "Stock", entity: "stock_items", icon: "package" },
      { label: "Checklists", entity: "checklist_items", icon: "check-square" },
    ],
  };
}

function minimalSpec(): Record<string, any> {
  return {
    specVersion: 1,
    app: {
      name: "Test App",
      tagline: "A test app",
      timezone: "UTC",
      currency: "USD",
    },
    entities: [
      {
        key: "item",
        name: "Item",
        pluralName: "Items",
        titleField: "name",
        fields: [{ key: "name", label: "Name", type: "text" }],
        views: [{ key: "items_table", name: "Items", type: "table" }],
      },
    ],
    rules: [],
    dashboards: [],
    navigation: [],
  };
}

function expectError(
  result: ReturnType<typeof validateAppSpec>,
  pattern: RegExp | string
): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  const text = result.errors.map((e) => `${e.path}: ${e.message}`).join("\n");
  if (typeof pattern === "string") {
    expect(text).toContain(pattern);
  } else {
    expect(text).toMatch(pattern);
  }
}

function ruleWithGuard(guard: Record<string, unknown>): ReturnType<typeof validateAppSpec> {
  const spec = minimalSpec();
  // Give the minimal item a few typed fields for guard/effect references.
  spec.entities[0].fields = [
    { key: "name", label: "Name", type: "text" },
    { key: "qty", label: "Qty", type: "number" },
    { key: "when_at", label: "Start", type: "datetime" },
    { key: "until_at", label: "End", type: "datetime" },
    { key: "owner", label: "Owner", type: "relation", relation: { entity: "item" } },
    { key: "category", label: "Category", type: "select", options: ["a", "b"] },
  ];
  spec.rules = [
    {
      key: "r1",
      trigger: { entity: "item", event: "update" },
      guards: [guard],
    },
  ];
  return validateAppSpec(spec);
}

function ruleWithEffect(effect: Record<string, unknown>): ReturnType<typeof validateAppSpec> {
  const spec = minimalSpec();
  spec.entities[0].fields = [
    { key: "name", label: "Name", type: "text" },
    { key: "qty", label: "Qty", type: "number" },
    { key: "owner", label: "Owner", type: "relation", relation: { entity: "item" } },
    { key: "child_ref", label: "Child", type: "relation", relation: { entity: "child" } },
    { key: "when_at", label: "Start", type: "datetime" },
    { key: "until_at", label: "End", type: "datetime" },
  ];
  spec.entities.push({
    key: "child",
    name: "Child",
    pluralName: "Children",
    titleField: "title",
    fields: [
      { key: "title", label: "Title", type: "text" },
      { key: "parent", label: "Parent", type: "relation", relation: { entity: "item" } },
      { key: "count", label: "Count", type: "number" },
    ],
    views: [{ key: "child_table", name: "Children", type: "table" }],
  });
  spec.rules = [
    {
      key: "r1",
      trigger: { entity: "item", event: "update" },
      effects: [effect],
    },
  ];
  return validateAppSpec(spec);
}

function ruleWithCondition(
  condition: Record<string, unknown>,
  extraFields: Record<string, unknown>[] = []
): ReturnType<typeof validateAppSpec> {
  const spec = minimalSpec();
  spec.entities[0].fields = [
    { key: "name", label: "Name", type: "text" },
    { key: "qty", label: "Qty", type: "number" },
    { key: "flag", label: "Flag", type: "boolean" },
    { key: "category", label: "Category", type: "select", options: ["a", "b"] },
    { key: "other_qty", label: "Other qty", type: "number" },
    ...extraFields,
  ];
  spec.rules = [
    {
      key: "r1",
      trigger: { entity: "item", event: "update" },
      conditions: condition,
    },
  ];
  return validateAppSpec(spec);
}

describe("App Spec v1 cafe example", () => {
  test("validates a realistic cafe spec with workflows, rules, dashboards and navigation", () => {
    const spec = makeCafeSpec();
    const result = validateAppSpec(spec);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.spec.specVersion).toBe(APP_SPEC_VERSION);
    expect(result.spec.app.name).toBe("Bean & Byte Cafe");
    expect(result.spec.entities.map((e) => e.key)).toEqual([
      "staff",
      "stock_items",
      "appointments",
      "checklist_items",
    ]);
    // Omitted workflow.field defaults to / normalizes to "status".
    const stock = result.spec.entities.find((e) => e.key === "stock_items")!;
    expect(stock.workflow?.field).toBe("status");
    expect(stock.workflow?.initial).toBe("in_stock");
    expect(stock.workflow?.states).toHaveLength(3);
    expect(stock.workflow?.transitions).toHaveLength(5);
    const appointments = result.spec.entities.find((e) => e.key === "appointments")!;
    expect(appointments.workflow?.transitions.map((t) => `${t.from}->${t.to}`)).toContain(
      "*->cancelled"
    );
    expect(result.spec.rules.map((r) => r.key)).toEqual([
      "appointment_no_overlap",
      "appointment_update_no_overlap",
      "unique_stock_sku",
      "unique_staff_email",
      "confirm_appointment_checklist",
      "stock_low_status_sync",
      "decrement_stock_on_usage",
      "reject_missing_contact",
      "complete_appointment_updates_resources",
    ]);
    expect(result.spec.rules[0].guards?.map((g) => g.type)).toEqual([
      "requiredWhen",
      "relationRequired",
      "condition",
      "noTimeOverlap",
    ]);
    expect(result.spec.dashboards).toHaveLength(2);
    expect(result.spec.dashboards[0].cards).toHaveLength(5);
    expect(result.spec.navigation.map((n) => n.label)).toEqual([
      "Appointments",
      "Staff",
      "Stock",
      "Checklists",
    ]);
  });

  test("parseAppSpecJson round-trips valid JSON and reports invalid JSON without throwing", () => {
    const parsed = parseAppSpecJson(JSON.stringify(makeCafeSpec()));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const thrown = validateAppSpecOrThrow(makeCafeSpec());
      expect(thrown).toEqual(parsed.spec);
    }

    const invalidJson = parseAppSpecJson("{not json");
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) {
      expect(invalidJson.errors[0].path).toBe("$");
      expect(invalidJson.errors[0].message).toMatch(/invalid JSON/);
    }
  });

  test("validateAppSpecOrThrow returns spec or throws an aggregated Error", () => {
    const spec = validateAppSpecOrThrow(makeCafeSpec());
    expect(spec.specVersion).toBe(1);
    expect(() => validateAppSpecOrThrow({ specVersion: 2 })).toThrow(/Invalid AppSpec/);
    expect(() => validateAppSpecOrThrow({ specVersion: 2 })).toThrow(/specVersion/);
  });

  test("does not mutate input and returns a fresh object; handles null/arrays safely", () => {
    const input = makeCafeSpec();
    const before = JSON.stringify(input);
    const result = validateAppSpec(input);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(input)).toBe(before);
    if (result.ok) {
      expect(result.spec).not.toBe(input);
      expect(result.spec.entities).not.toBe(input.entities);
      expect(result.spec.entities[0].fields).not.toBe(input.entities[0].fields);
    }

    expect(validateAppSpec(null).ok).toBe(false);
    expect(validateAppSpec(undefined).ok).toBe(false);
    expect(validateAppSpec([]).ok).toBe(false);
    expect(validateAppSpec("nope").ok).toBe(false);
    expect(validateAppSpec(42).ok).toBe(false);
  });
});

describe("valid App Spec coverage for remaining variants", () => {
  test("all condition ops and combinators are accepted", () => {
    const validLeaves: Record<string, unknown>[] = [
      { field: "qty", op: "eq", value: 1 },
      { field: "qty", op: "neq", value: 1 },
      { field: "qty", op: "gt", value: 1 },
      { field: "qty", op: "gte", value: 1 },
      { field: "qty", op: "lt", value: 1 },
      { field: "qty", op: "lte", value: 1 },
      { field: "category", op: "in", value: ["a", "b"] },
      { field: "category", op: "not_in", value: ["a"] },
      { field: "name", op: "contains", value: "foo" },
      { field: "name", op: "is_empty" },
      { field: "name", op: "is_not_empty" },
      { field: "name", op: "changed" },
      { field: "qty", op: "eq", otherField: "other_qty" },
    ];
    for (const leaf of validLeaves) {
      const result = ruleWithCondition(leaf);
      expect(result.ok, JSON.stringify(leaf)).toBe(true);
    }
    expect(ruleWithCondition({ all: validLeaves.slice(0, 2) }).ok).toBe(true);
    expect(ruleWithCondition({ any: validLeaves.slice(2, 4) }).ok).toBe(true);
    expect(ruleWithCondition({ not: validLeaves[0] }).ok).toBe(true);
  });

  test("optional setField fromField, addToField deltaFromField, multi_select default, constraints", () => {
    const spec = minimalSpec();
    spec.entities[0].fields = [
      { key: "name", label: "Name", type: "text" },
      { key: "qty", label: "Qty", type: "number" },
      { key: "from_qty", label: "From qty", type: "number" },
      { key: "tags_1", label: "Tags", type: "multi_select", options: ["a", "b"], default: ["a"] },
      {
        key: "code",
        label: "Code",
        type: "text",
        default: "X",
        constraints: { minLength: 1, maxLength: 5, pattern: "^X" },
      },
      { key: "price", label: "Price", type: "currency", default: 1.5, constraints: { min: 0, max: 99 } },
    ];
    spec.rules = [
      {
        key: "r1",
        trigger: { entity: "item", event: "update" },
        guards: [{ type: "requiredWhen", fields: ["code"] }],
        conditions: { any: [{ all: [{ not: { field: "qty", op: "is_not_empty" } }] }] },
        effects: [
          { type: "setField", field: "name", fromField: "code" },
          { type: "addToField", field: "qty", deltaFromField: "from_qty" },
        ],
      },
    ];
    const result = validateAppSpec(spec);
    expect(result.ok).toBe(true);
  });

  test("workflow field status optional only when omitted or equal to status", () => {
    for (const field of [undefined, "status"]) {
      const spec = minimalSpec();
      spec.entities[0].fields = [
        { key: "name", label: "Name", type: "text" },
        { key: "status", label: "Status", type: "select", options: ["new", "done"] },
      ];
      spec.entities[0].workflow = {
        ...(field !== undefined ? { field } : {}),
        initial: "new",
        states: [
          { key: "new", label: "New", category: "not_started" },
          { key: "done", label: "Done", category: "done" },
        ],
        transitions: [{ from: "new", to: "done" }],
      };
      expect(validateAppSpec(spec).ok).toBe(true);
    }
  });
});

describe("schema, duplicate and dangling reference validation", () => {
  test("rejects missing/mismatched specVersion, app fields, unknown top-level props", () => {
    const missing = minimalSpec();
    delete missing.specVersion;
    expectError(validateAppSpec(missing), "specVersion");

    const wrong = minimalSpec();
    wrong.specVersion = 2;
    expectError(validateAppSpec(wrong), /specVersion.*must equal 1/);

    const emptyAppName = minimalSpec();
    emptyAppName.app.name = "   ";
    expectError(validateAppSpec(emptyAppName), /app\.name/);

    const missingTagline = minimalSpec();
    delete missingTagline.app.tagline;
    expectError(validateAppSpec(missingTagline), /app\.tagline/);

    const missingTimezone = minimalSpec();
    delete missingTimezone.app.timezone;
    expectError(validateAppSpec(missingTimezone), /app\.timezone/);

    const extra = minimalSpec();
    extra.unknownTopLevel = true;
    expectError(validateAppSpec(extra), /unknownTopLevel/);

    const extraApp = minimalSpec();
    extraApp.app.extra = 1;
    expectError(validateAppSpec(extraApp), /app\.extra/);
  });

  test("accepts and preserves an optional valid app.theme", () => {
    const spec = minimalSpec();
    spec.app.theme = {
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
    const result = validateAppSpec(spec);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.spec.app.theme).toEqual(spec.app.theme);
  });

  test("keeps specs without app.theme valid and unchanged", () => {
    const result = validateAppSpec(minimalSpec());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.spec.app.theme).toBeUndefined();
  });

  test("rejects malformed app.theme keys, colors, and enum values", () => {
    const extras = minimalSpec();
    extras.app.theme = { palette: undefined, extra: true };
    expectError(validateAppSpec(extras), /theme.*unknown property "extra"/);

    const badHex = minimalSpec();
    badHex.app.theme = {
      palette: {
        light: { background: "blue", surface: "#fff", text: "#000000", textMuted: "#444444", accent: "#005500", accentForeground: "#ffffff", border: "#cccccc" },
        dark: { background: "#000000", surface: "#111111", text: "#ffffff", textMuted: "#cccccc", accent: "#00ff00", accentForeground: "#000000", border: "#333333" },
      },
    };
    expectError(validateAppSpec(badHex), /app\.theme\.palette\.light\.background.*#rrggbb/);

    const badMissingDark = minimalSpec();
    badMissingDark.app.theme = {
      palette: {
        light: { background: "#ffffff", surface: "#f5f5f5", text: "#111111", textMuted: "#444444", accent: "#004488", accentForeground: "#ffffff", border: "#cccccc" },
      },
    };
    expectError(validateAppSpec(badMissingDark), /app\.theme\.palette\.dark.*required/);

    const badTypography = minimalSpec();
    badTypography.app.theme = {
      palette: {
        light: { background: "#ffffff", surface: "#f5f5f5", text: "#111111", textMuted: "#444444", accent: "#004488", accentForeground: "#ffffff", border: "#cccccc" },
        dark: { background: "#000000", surface: "#111111", text: "#ffffff", textMuted: "#cccccc", accent: "#66ccff", accentForeground: "#000000", border: "#333333" },
      },
      typography: "comic",
      density: "cozy",
      radius: "pill",
    };
    expectError(validateAppSpec(badTypography), /typography/);
    expectError(validateAppSpec(badTypography), /density/);
    expectError(validateAppSpec(badTypography), /radius/);
  });

  test("rejects app.theme palettes that fail WCAG text contrast", () => {
    const lowText = minimalSpec();
    lowText.app.theme = {
      palette: {
        light: { background: "#ffffff", surface: "#f5f5f5", text: "#aaaaaa", textMuted: "#444444", accent: "#004488", accentForeground: "#ffffff", border: "#cccccc" },
        dark: { background: "#000000", surface: "#111111", text: "#ffffff", textMuted: "#cccccc", accent: "#66ccff", accentForeground: "#000000", border: "#333333" },
      },
    };
    expectError(validateAppSpec(lowText), /app\.theme\.palette\.light\.text.*contrast/i);

    const lowAccentForeground = minimalSpec();
    lowAccentForeground.app.theme = {
      palette: {
        light: { background: "#ffffff", surface: "#f5f5f5", text: "#111111", textMuted: "#444444", accent: "#eeeeee", accentForeground: "#ffffff", border: "#cccccc" },
        dark: { background: "#000000", surface: "#111111", text: "#ffffff", textMuted: "#cccccc", accent: "#66ccff", accentForeground: "#000000", border: "#333333" },
      },
    };
    expectError(validateAppSpec(lowAccentForeground), /accentForeground.*contrast/i);
  });

  test("rejects unknown field types, select/relation rules and invalid defaults/constraints", () => {
    const unknownType = minimalSpec();
    unknownType.entities[0].fields[0].type = "json";
    expectError(validateAppSpec(unknownType), /unknown field type/);

    const selectNoOptions = minimalSpec();
    selectNoOptions.entities[0].fields.push({ key: "s", label: "S", type: "select" });
    expectError(validateAppSpec(selectNoOptions), /options/);

    const emptyOptions = minimalSpec();
    emptyOptions.entities[0].fields.push({ key: "s", label: "S", type: "select", options: [] });
    expectError(validateAppSpec(emptyOptions), /at least one option/);

    const duplicateOptions = minimalSpec();
    duplicateOptions.entities[0].fields.push({
      key: "s",
      label: "S",
      type: "multi_select",
      options: ["a", "a"],
    });
    expectError(validateAppSpec(duplicateOptions), /duplicate option/);

    const forbiddenOptions = minimalSpec();
    forbiddenOptions.entities[0].fields[0].options = ["a"];
    expectError(validateAppSpec(forbiddenOptions), /options is only allowed/);

    const relationMissing = minimalSpec();
    relationMissing.entities[0].fields.push({ key: "rel", label: "Rel", type: "relation" });
    expectError(validateAppSpec(relationMissing), /relation.*required/);

    const relationForbidden = minimalSpec();
    relationForbidden.entities[0].fields[0].relation = { entity: "item" };
    expectError(validateAppSpec(relationForbidden), /relation is only allowed/);

    const danglingRelation = minimalSpec();
    danglingRelation.entities[0].fields.push({
      key: "rel",
      label: "Rel",
      type: "relation",
      relation: { entity: "missing" },
    });
    expectError(validateAppSpec(danglingRelation), /unknown entity "missing"/);

    const badDefault = minimalSpec();
    badDefault.entities[0].fields[0].default = 42;
    expectError(validateAppSpec(badDefault), /default for text field/);

    const badSelectDefault = minimalSpec();
    badSelectDefault.entities[0].fields.push({
      key: "s",
      label: "S",
      type: "select",
      options: ["a"],
      default: "b",
    });
    expectError(validateAppSpec(badSelectDefault), /not one of the field options/);

    const badConstraints = minimalSpec();
    badConstraints.entities[0].fields[0].constraints = {
      min: 5,
      max: 2,
      minLength: 4,
      maxLength: 2,
      pattern: "[",
    };
    expectError(validateAppSpec(badConstraints), /min must be less than or equal to max/);
    expectError(validateAppSpec(badConstraints), /minLength/);
    expectError(validateAppSpec(badConstraints), /valid regular expression/);

    const unknownTypeProp = minimalSpec();
    unknownTypeProp.entities[0].fields[0].bogus = true;
    expectError(validateAppSpec(unknownTypeProp), /unknown property "bogus"/);
  });

  test("rejects duplicate keys and nav labels", () => {
    const dupEntities = makeCafeSpec();
    dupEntities.entities.push({ ...dupEntities.entities[0] });
    expectError(validateAppSpec(dupEntities), /duplicate entity key/);

    const dupFields = minimalSpec();
    dupFields.entities[0].fields.push({ key: "name", label: "Other", type: "text" });
    expectError(validateAppSpec(dupFields), /duplicate field key/);

    const dupStates = minimalSpec();
    dupStates.entities[0].fields.push({ key: "status", label: "Status", type: "select", options: ["a"] });
    dupStates.entities[0].workflow = {
      initial: "a",
      states: [
        { key: "a", label: "A", category: "active" },
        { key: "a", label: "A2", category: "done" },
      ],
      transitions: [],
    };
    expectError(validateAppSpec(dupStates), /duplicate state key/);

    const dupTransitions = minimalSpec();
    dupTransitions.entities[0].fields.push({ key: "status", label: "Status", type: "select", options: ["a", "b"] });
    dupTransitions.entities[0].workflow = {
      initial: "a",
      states: [
        { key: "a", label: "A", category: "active" },
        { key: "b", label: "B", category: "done" },
      ],
      transitions: [
        { from: "a", to: "b" },
        { from: "a", to: "b" },
      ],
    };
    expectError(validateAppSpec(dupTransitions), /duplicate transition/);

    const dupViews = minimalSpec();
    dupViews.entities[0].views.push({ key: "items_table", name: "Again", type: "table" });
    expectError(validateAppSpec(dupViews), /duplicate view key/);

    const dupRules = minimalSpec();
    dupRules.rules = [
      { key: "r1", trigger: { entity: "item", event: "create" } },
      { key: "r1", trigger: { entity: "item", event: "update" } },
    ];
    expectError(validateAppSpec(dupRules), /duplicate rule key/);

    const dupDashboards = minimalSpec();
    dupDashboards.dashboards = [
      { key: "d1", name: "D1", cards: [] },
      { key: "d1", name: "D2", cards: [] },
    ];
    expectError(validateAppSpec(dupDashboards), /duplicate dashboard key/);

    const dupCards = minimalSpec();
    dupCards.dashboards = [
      {
        key: "d1",
        name: "D1",
        cards: [
          { key: "c1", title: "C1", type: "metric", entity: "item" },
          { key: "c1", title: "C2", type: "metric", entity: "item" },
        ],
      },
    ];
    expectError(validateAppSpec(dupCards), /duplicate card key/);

    const dupNav = minimalSpec();
    dupNav.navigation = [
      { label: "Items", entity: "item" },
      { label: "Items", entity: "item" },
    ];
    expectError(validateAppSpec(dupNav), /duplicate navigation label/);
  });

  test("rejects dangling references across entities, workflow, views, rules, dashboards and nav", () => {
    const badTitle = minimalSpec();
    badTitle.entities[0].titleField = "missing";
    expectError(validateAppSpec(badTitle), /titleField/);

    const badInitial = minimalSpec();
    badInitial.entities[0].fields.push({ key: "status", label: "Status", type: "select", options: ["a"] });
    badInitial.entities[0].workflow = {
      initial: "nope",
      states: [{ key: "a", label: "A", category: "active" }],
      transitions: [{ from: "a", to: "missing" }],
    };
    expectError(validateAppSpec(badInitial), /unknown initial state/);
    expectError(validateAppSpec(badInitial), /unknown state "missing"/);

    const badTransitionFrom = minimalSpec();
    badTransitionFrom.entities[0].fields.push({ key: "status", label: "Status", type: "select", options: ["a"] });
    badTransitionFrom.entities[0].workflow = {
      initial: "a",
      states: [{ key: "a", label: "A", category: "active" }],
      transitions: [{ from: "ghost", to: "a" }],
    };
    expectError(validateAppSpec(badTransitionFrom), /unknown state "ghost"/);

    const badWorkflowField = minimalSpec();
    badWorkflowField.entities[0].fields.push({ key: "status", label: "Status", type: "select", options: ["a"] });
    badWorkflowField.entities[0].workflow = {
      field: "stage",
      initial: "a",
      states: [{ key: "a", label: "A", category: "active" }],
      transitions: [],
    };
    expectError(validateAppSpec(badWorkflowField), /workflow\.field must be "status"/);

    const noStatusField = minimalSpec();
    noStatusField.entities[0].workflow = {
      initial: "a",
      states: [{ key: "a", label: "A", category: "active" }],
      transitions: [],
    };
    expectError(validateAppSpec(noStatusField), /requires a "status" field/);

    const badView = minimalSpec();
    badView.entities[0].views = [
      {
        key: "v",
        name: "V",
        type: "board",
        columns: ["missing_column"],
        filters: [{ field: "missing_filter", op: "eq", value: 1 }],
        sort: [{ field: "missing_sort", direction: "asc" }],
      },
    ];
    expectError(validateAppSpec(badView), /board views/);
    expectError(validateAppSpec(badView), /unknown field "missing_column"/);
    expectError(validateAppSpec(badView), /unknown field "missing_filter"/);
    expectError(validateAppSpec(badView), /unknown field "missing_sort"/);

    const badGroupDate = minimalSpec();
    badGroupDate.entities[0].fields.push({ key: "qty", label: "Qty", type: "number" });
    badGroupDate.entities[0].views = [
      { key: "b", name: "B", type: "board", groupBy: "qty" },
      { key: "c", name: "C", type: "calendar", dateField: "qty" },
      { key: "d", name: "D", type: "calendar" },
    ];
    expectError(validateAppSpec(badGroupDate), /groupBy field "qty" must be a workflow\/select field/);
    expectError(validateAppSpec(badGroupDate), /dateField "qty" must have type date or datetime/);
    expectError(validateAppSpec(badGroupDate), /dateField.*required for calendar/);

    const badRule = minimalSpec();
    badRule.rules = [
      {
        key: "r1",
        trigger: { entity: "ghost", event: "explode" },
        conditions: { field: "missing", op: "eq", value: 1 },
        guards: [{ type: "requiredWhen", fields: ["missing"] }],
        effects: [{ type: "setField", field: "missing", value: 1 }],
      },
    ];
    expectError(validateAppSpec(badRule), /unknown entity "ghost"/);
    expectError(validateAppSpec(badRule), /unknown rule event "explode"/);
    expectError(validateAppSpec(badRule), /unknown field "missing"/);

    const badDashboard = minimalSpec();
    badDashboard.dashboards = [
      {
        key: "d",
        name: "D",
        cards: [
          {
            key: "c",
            title: "C",
            type: "metric",
            entity: "ghost",
            field: "missing",
            view: "missing_view",
            filter: { field: "missing_filter", op: "eq", value: 1 },
          },
        ],
      },
    ];
    expectError(validateAppSpec(badDashboard), /unknown entity "ghost"/);

    const badCardRefs = minimalSpec();
    badCardRefs.dashboards = [
      {
        key: "d",
        name: "D",
        cards: [
          {
            key: "c",
            title: "C",
            type: "metric",
            entity: "item",
            field: "missing",
            view: "missing_view",
            filter: { field: "missing_filter", op: "eq", value: 1 },
          },
        ],
      },
    ];
    expectError(validateAppSpec(badCardRefs), /unknown field "missing"/);
    expectError(validateAppSpec(badCardRefs), /unknown view "missing_view"/);
    expectError(validateAppSpec(badCardRefs), /unknown field "missing_filter"/);

    const badNav = minimalSpec();
    badNav.navigation = [{ label: "Ghost", entity: "ghost" }];
    expectError(validateAppSpec(badNav), /unknown entity "ghost"/);

    const badPermissionRole = minimalSpec();
    badPermissionRole.entities[0].permissions = { superuser: ["read"] };
    expectError(validateAppSpec(badPermissionRole), /unknown role "superuser"/);

    const badPermissionAction = minimalSpec();
    badPermissionAction.entities[0].permissions = { employee: ["explode"] };
    expectError(validateAppSpec(badPermissionAction), /unknown permission action "explode"/);

    const badTransitionRole = minimalSpec();
    badTransitionRole.entities[0].fields.push({ key: "status", label: "Status", type: "select", options: ["a"] });
    badTransitionRole.entities[0].workflow = {
      initial: "a",
      states: [{ key: "a", label: "A", category: "active" }],
      transitions: [{ from: "a", to: "a", roles: ["intern"] }],
    };
    expectError(validateAppSpec(badTransitionRole), /unknown role "intern"/);
  });

  test("strictly rejects unknown properties in guards/effects/conditions and prototype keys", () => {
    expectError(
      ruleWithGuard({ type: "unique", fields: ["name"], bogus: true }),
      /unknown property "bogus"/
    );
    expectError(
      ruleWithEffect({ type: "reject", message: "x", extra: 1 }),
      /unknown property "extra"/
    );
    expectError(
      ruleWithCondition({ field: "name", op: "eq", value: "a", extra: 1 }),
      /unknown property "extra"/
    );
    const pollute = ruleWithCondition({
      field: "name",
      op: "eq",
      value: JSON.parse('{"__proto__":{"polluted":true}}'),
    });
    expectError(pollute, /__proto__/);
    const protoKeySpec = minimalSpec();
    (protoKeySpec as any).__proto__ = { polluted: true };
    // Objects with a tampered/foreign prototype are rejected rather than traversed.
    expect(validateAppSpec(protoKeySpec).ok).toBe(false);
    const ownProtoKey = JSON.parse(
      '{"specVersion":1,"app":{"name":"A","tagline":"B","timezone":"UTC","currency":"USD"},"entities":[],"rules":[],"dashboards":[],"navigation":[],"__proto__":{"polluted":true}}'
    );
    expectError(validateAppSpec(ownProtoKey), /__proto__/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("invalid guard cases", () => {
  test("requiredWhen: empty fields, dangling fields/when field, bad message", () => {
    expectError(ruleWithGuard({ type: "requiredWhen", fields: [] }), /at least one field/);
    expectError(ruleWithGuard({ type: "requiredWhen", fields: ["missing"] }), /unknown field "missing"/);
    expectError(
      ruleWithGuard({
        type: "requiredWhen",
        fields: ["name"],
        when: { field: "missing", op: "eq", value: 1 },
      }),
      /unknown field "missing"/
    );
    expectError(
      ruleWithGuard({
        type: "requiredWhen",
        fields: ["name"],
        message: "x".repeat(APP_SPEC_LIMITS.maxMessageLength + 1),
      }),
      /at most 500 characters/
    );
  });

  test("unique: empty fields, dangling fields/scopeFields", () => {
    expectError(ruleWithGuard({ type: "unique", fields: [] }), /at least one field/);
    expectError(ruleWithGuard({ type: "unique", fields: ["missing"] }), /unknown field "missing"/);
    expectError(
      ruleWithGuard({ type: "unique", fields: ["name"], scopeFields: ["ghost"] }),
      /unknown field "ghost"/
    );
  });

  test("relationRequired: non-relation field and dangling field", () => {
    expectError(ruleWithGuard({ type: "relationRequired", field: "name" }), /must be a relation field/);
    expectError(ruleWithGuard({ type: "relationRequired", field: "missing" }), /unknown field "missing"/);
  });

  test("noTimeOverlap: non-date fields, dangling fields, same field", () => {
    expectError(
      ruleWithGuard({ type: "noTimeOverlap", startField: "name", endField: "until_at" }),
      /must have type date or datetime/
    );
    expectError(
      ruleWithGuard({ type: "noTimeOverlap", startField: "when_at", endField: "missing" }),
      /unknown field "missing"/
    );
    expectError(
      ruleWithGuard({ type: "noTimeOverlap", startField: "when_at", endField: "when_at" }),
      /must be different fields/
    );
    expectError(
      ruleWithGuard({
        type: "noTimeOverlap",
        startField: "when_at",
        endField: "until_at",
        resourceFields: ["ghost"],
      }),
      /unknown field "ghost"/
    );
  });

  test("condition guard: missing message, missing when, unknown op, non-object; unknown guard type", () => {
    expectError(
      ruleWithGuard({ type: "condition", when: { field: "name", op: "eq", value: "a" } }),
      /message.*is required/
    );
    expectError(ruleWithGuard({ type: "condition", message: "x" }), /when.*is required/);
    expectError(
      ruleWithGuard({
        type: "condition",
        when: { field: "name", op: "weird", value: "a" },
        message: "x",
      }),
      /unknown condition op "weird"/
    );
    const result = ruleWithGuard({ type: "bogusGuard" });
    expectError(result, /unknown guard type "bogusGuard"/);
  });
});

describe("invalid effect cases", () => {
  test("setField: dangling field, missing/both value and fromField, bad fromField, bad field type", () => {
    expectError(ruleWithEffect({ type: "setField", field: "missing", value: 1 }), /unknown field "missing"/);
    expectError(ruleWithEffect({ type: "setField", field: "name" }), /requires value or fromField/);
    expectError(
      ruleWithEffect({ type: "setField", field: "name", value: "a", fromField: "name" }),
      /either value or fromField/
    );
    expectError(
      ruleWithEffect({ type: "setField", field: "name", fromField: "ghost" }),
      /unknown field "ghost"/
    );
    expectError(
      ruleWithEffect({ type: "setField", field: "name", value: () => 1 }),
      /must be a JSON value/
    );
  });

  test("addToField: non-number fields, dangling fields, invalid/missing/both delta", () => {
    expectError(ruleWithEffect({ type: "addToField", field: "name", delta: 1 }), /must have type number or currency/);
    expectError(ruleWithEffect({ type: "addToField", field: "missing", delta: 1 }), /unknown field "missing"/);
    expectError(ruleWithEffect({ type: "addToField", field: "qty", delta: "1" }), /finite number/);
    expectError(ruleWithEffect({ type: "addToField", field: "qty" }), /requires delta or deltaFromField/);
    expectError(
      ruleWithEffect({ type: "addToField", field: "qty", delta: 1, deltaFromField: "qty" }),
      /either delta or deltaFromField/
    );
    expectError(
      ruleWithEffect({ type: "addToField", field: "qty", deltaFromField: "name" }),
      /must have type number or currency/
    );
    expectError(
      ruleWithEffect({ type: "addToField", field: "qty", deltaFromField: "missing" }),
      /unknown field "missing"/
    );
  });

  test("createRecord: unknown entity, missing data shape, dangling target field and fromField, template strictness", () => {
    expectError(
      ruleWithEffect({ type: "createRecord", entity: "ghost", data: {} }),
      /unknown entity "ghost"/
    );
    expectError(
      ruleWithEffect({ type: "createRecord", entity: "child" }),
      /data.*is required/
    );
    expectError(
      ruleWithEffect({ type: "createRecord", entity: "child", data: [] }),
      /must be an object mapping/
    );
    expectError(
      ruleWithEffect({ type: "createRecord", entity: "child", data: { nope: 1 } }),
      /unknown field "nope" on entity "child"/
    );
    expectError(
      ruleWithEffect({
        type: "createRecord",
        entity: "child",
        data: { title: { fromField: "missing" } },
      }),
      /unknown field "missing"/
    );
    expectError(
      ruleWithEffect({
        type: "createRecord",
        entity: "child",
        data: { title: { fromField: "name", extra: true } },
      }),
      /unknown property "extra"/
    );
  });

  test("updateRelated: non-relation field, dangling fields, invalid numeric delta and missing/both actions", () => {
    expectError(
      ruleWithEffect({ type: "updateRelated", field: "name", targetField: "count", delta: 1 }),
      /must be a relation field/
    );
    expectError(
      ruleWithEffect({ type: "updateRelated", field: "missing", targetField: "count", delta: 1 }),
      /unknown field "missing"/
    );
    expectError(
      ruleWithEffect({ type: "updateRelated", field: "child_ref", targetField: "missing", delta: 1 }),
      /unknown field "missing" on related entity/
    );
    expectError(
      ruleWithEffect({ type: "updateRelated", field: "child_ref", targetField: "count", delta: "1" }),
      /finite number/
    );
    expectError(
      ruleWithEffect({ type: "updateRelated", field: "child_ref", targetField: "title", delta: 1 }),
      /targetField "title" must have type number or currency/
    );
    expectError(
      ruleWithEffect({ type: "updateRelated", field: "child_ref", targetField: "count" }),
      /requires delta or setValue/
    );
    expectError(
      ruleWithEffect({
        type: "updateRelated",
        field: "child_ref",
        targetField: "count",
        delta: 1,
        setValue: 2,
      }),
      /either delta or setValue/
    );
  });

  test("reject: missing/empty/oversize message; unknown effect type", () => {
    expectError(ruleWithEffect({ type: "reject" }), /message.*is required/);
    expectError(ruleWithEffect({ type: "reject", message: "  " }), /non-empty/);
    expectError(
      ruleWithEffect({ type: "reject", message: "x".repeat(APP_SPEC_LIMITS.maxMessageLength + 1) }),
      /at most 500 characters/
    );
    expectError(ruleWithEffect({ type: "bogusEffect" }), /unknown effect type "bogusEffect"/);
  });
});

describe("invalid condition cases", () => {
  test("leaf validation: dangling field/otherField, unknown op, value/operator combinations", () => {
    expectError(ruleWithCondition({ field: "missing", op: "eq", value: 1 }), /unknown field "missing"/);
    expectError(ruleWithCondition({ field: "qty", op: "bogus", value: 1 }), /unknown condition op "bogus"/);
    expectError(ruleWithCondition({ field: "qty", op: "eq" }), /requires value or otherField/);
    expectError(
      ruleWithCondition({ field: "qty", op: "eq", value: 1, otherField: "other_qty" }),
      /either value or otherField/
    );
    expectError(
      ruleWithCondition({ field: "qty", op: "eq", otherField: "missing" }),
      /unknown field "missing"/
    );
    expectError(
      ruleWithCondition({ field: "qty", op: "in", value: 1 }),
      /must be an array/
    );
    expectError(
      ruleWithCondition({ field: "qty", op: "in" }),
      /value is required/
    );
    expectError(
      ruleWithCondition({ field: "qty", op: "not_in", value: "a" }),
      /must be an array/
    );
    expectError(
      ruleWithCondition({ field: "name", op: "contains" }),
      /value is required/
    );
    expectError(
      ruleWithCondition({ field: "name", op: "contains", value: "a", otherField: "qty" }),
      /otherField is not allowed/
    );
  });

  test("no-value ops reject value/otherField; missing field/op and combinator type errors", () => {
    for (const op of ["is_empty", "is_not_empty", "changed"]) {
      expectError(
        ruleWithCondition({ field: "name", op, value: 1 }),
        /value is not allowed/
      );
      expectError(
        ruleWithCondition({ field: "name", op, otherField: "qty" }),
        /otherField is not allowed/
      );
    }
    expectError(ruleWithCondition({ op: "eq", value: 1 }), /field.*is required/);
    expectError(ruleWithCondition({ field: "name" }), /op.*is required/);
    expectError(ruleWithCondition({ all: "nope" }), /all.*must be an array/);
    expectError(ruleWithCondition({ any: "nope" }), /any.*must be an array/);
    expectError(ruleWithCondition({ all: [{ field: "missing", op: "eq", value: 1 }] }), /unknown field "missing"/);
    expectError(ruleWithCondition({ any: [{ field: "qty", op: "bogus", value: 1 }] }), /unknown condition op/);
    expectError(ruleWithCondition({ not: "nope" }), /must be a condition object/);
    expectError(ruleWithCondition({ all: [{ field: "name", op: "is_empty" }], any: [] }), /unknown property "any"/);
  });

  test("card filter validates filter-specific op/value rules", () => {
    const spec = minimalSpec();
    spec.entities[0].views[0].filters = [
      { field: "name", op: "is_empty" },
      { field: "name", op: "in", value: "not-array" },
    ];
    expectError(validateAppSpec(spec), /unknown filter op "is_empty"/);
    expectError(validateAppSpec(spec), /must be an array for filter op "in"/);
  });
});

describe("limits and string length validation", () => {
  test("enforces entity/field/options/views limits", () => {
    const entities = minimalSpec();
    for (let i = 1; i <= APP_SPEC_LIMITS.maxEntities; i++) {
      entities.entities.push({
        key: `item_${i}`,
        name: `Item ${i}`,
        pluralName: `Items ${i}`,
        titleField: "name",
        fields: [{ key: "name", label: "Name", type: "text" }],
        views: [],
      });
    }
    expectError(validateAppSpec(entities), /entities.*at most 24/);

    const fields = minimalSpec();
    for (let i = 1; i <= APP_SPEC_LIMITS.maxFieldsPerEntity; i++) {
      fields.entities[0].fields.push({ key: `f_${i}`, label: "F", type: "text" });
    }
    expectError(validateAppSpec(fields), /fields.*at most 40/);

    const options = minimalSpec();
    options.entities[0].fields.push({
      key: "status",
      label: "Status",
      type: "select",
      options: Array.from({ length: APP_SPEC_LIMITS.maxOptionsPerField + 1 }, (_, i) => `o${i}`),
    });
    expectError(validateAppSpec(options), /at most 32 options/);

    const views = minimalSpec();
    for (let i = 1; i <= APP_SPEC_LIMITS.maxViewsPerEntity; i++) {
      views.entities[0].views.push({
        key: `view_${i}`,
        name: `View ${i}`,
        type: "table",
      });
    }
    expectError(validateAppSpec(views), /views.*at most 32/);
  });

  test("enforces rules/dashboards/cards/navigation limits", () => {
    const rules = minimalSpec();
    for (let i = 0; i < APP_SPEC_LIMITS.maxRules + 1; i++) {
      rules.rules.push({ key: `r_${i}`, trigger: { entity: "item", event: "create" } });
    }
    expectError(validateAppSpec(rules), /rules.*at most 100/);

    const dashboards = minimalSpec();
    for (let i = 0; i < APP_SPEC_LIMITS.maxDashboards + 1; i++) {
      dashboards.dashboards.push({ key: `d_${i}`, name: `D ${i}`, cards: [] });
    }
    expectError(validateAppSpec(dashboards), /dashboards.*at most 24/);

    const cards = minimalSpec();
    for (let i = 0; i < APP_SPEC_LIMITS.maxCardsPerDashboard + 1; i++) {
      cards.dashboards.push({
        key: "d",
        name: "D",
        cards: [{ key: `c_${i}`, title: `C ${i}`, type: "metric", entity: "item" }],
      });
    }
    // Replace to a single dashboard with too many cards (prior loop creates duplicate dashboards too).
    const oneDashboard = minimalSpec();
    oneDashboard.dashboards = [
      {
        key: "d",
        name: "D",
        cards: Array.from({ length: APP_SPEC_LIMITS.maxCardsPerDashboard + 1 }, (_, i) => ({
          key: `c_${i}`,
          title: `C ${i}`,
          type: "metric",
          entity: "item",
        })),
      },
    ];
    expectError(validateAppSpec(oneDashboard), /at most 12 cards/);

    const navigation = minimalSpec();
    for (let i = 0; i < APP_SPEC_LIMITS.maxNavigationItems + 1; i++) {
      navigation.navigation.push({ label: `Nav ${i}`, entity: "item" });
    }
    expectError(validateAppSpec(navigation), /navigation.*at most 32/);
    void cards;
  });

  test("enforces key/name/label/title/tagline/message string bounds", () => {
    const longKey = minimalSpec();
    longKey.entities[0].key = "a".repeat(APP_SPEC_LIMITS.maxKeyLength + 1);
    expectError(validateAppSpec(longKey), /at most 64 characters/);

    const longAppName = minimalSpec();
    longAppName.app.name = "a".repeat(APP_SPEC_LIMITS.maxNameLength + 1);
    expectError(validateAppSpec(longAppName), /app\.name.*at most 160 characters/);

    const longTagline = minimalSpec();
    longTagline.app.tagline = "a".repeat(APP_SPEC_LIMITS.maxNameLength + 1);
    expectError(validateAppSpec(longTagline), /app\.tagline.*at most 160 characters/);

    const longEntityName = minimalSpec();
    longEntityName.entities[0].name = "a".repeat(APP_SPEC_LIMITS.maxNameLength + 1);
    expectError(validateAppSpec(longEntityName), /entities\[0\]\.name.*at most 160 characters/);

    const longLabel = minimalSpec();
    longLabel.entities[0].fields[0].label = "a".repeat(APP_SPEC_LIMITS.maxNameLength + 1);
    expectError(validateAppSpec(longLabel), /label.*at most 160 characters/);

    const longTitle = minimalSpec();
    longTitle.dashboards = [
      {
        key: "d",
        name: "D",
        cards: [
          {
            key: "c",
            title: "a".repeat(APP_SPEC_LIMITS.maxNameLength + 1),
            type: "metric",
            entity: "item",
          },
        ],
      },
    ];
    expectError(validateAppSpec(longTitle), /title.*at most 160 characters/);

    const longMessage = makeCafeSpec();
    longMessage.rules[0].guards[0].message = "a".repeat(APP_SPEC_LIMITS.maxMessageLength + 1);
    expectError(validateAppSpec(longMessage), /at most 500 characters/);
  });

  test("rejects invalid identifiers and numeric/card limits", () => {
    const badEntityKey = minimalSpec();
    badEntityKey.entities[0].key = "Bad-Key";
    expectError(validateAppSpec(badEntityKey), /snake_case/);

    const badFieldKey = minimalSpec();
    badFieldKey.entities[0].fields.push({ key: "bad key", label: "Bad", type: "text" });
    expectError(validateAppSpec(badFieldKey), /snake_case/);

    const badViewKey = minimalSpec();
    badViewKey.entities[0].views[0].key = "bad key";
    expectError(validateAppSpec(badViewKey), /contain only letters, digits/);

    const badCardLimit = minimalSpec();
    badCardLimit.dashboards = [
      {
        key: "d",
        name: "D",
        cards: [
          {
            key: "c",
            title: "C",
            type: "metric",
            entity: "item",
            aggregate: "sum",
            limit: 0,
          },
        ],
      },
    ];
    expectError(validateAppSpec(badCardLimit), /positive integer/);
    expectError(validateAppSpec(badCardLimit), /field is required when aggregate is "sum"/);
  });
});
