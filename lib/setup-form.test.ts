import { describe, expect, test } from "vitest";
import type { AppBlueprint, SetupTableQuestion } from "./customization-brief";
import {
  importTableCsv,
  isEmptySetupValue,
  tableRowsToCsv,
  validateSetupData,
} from "./setup-form";

function blueprintWith(questions: AppBlueprint["setupForm"]["sections"][number]["questions"]): AppBlueprint {
  return {
    spec: {
      specVersion: 1,
      app: { name: "X", tagline: "Y", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "items",
          name: "Item",
          pluralName: "Items",
          titleField: "title",
          fields: [{ key: "title", label: "Title", type: "text" }],
          views: [],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Items", entity: "items" }],
    },
    setupForm: {
      sections: [{ key: "main", title: "Main", questions }],
    },
  };
}

const tableQuestion: SetupTableQuestion = {
  key: "starting_items",
  label: "Starting items",
  type: "table",
  entity: "items",
  required: true,
  columns: [
    { key: "title", label: "Title", field: "title", type: "text", required: true },
    { key: "notes", label: "Notes", field: "notes", type: "long_text" },
    { key: "status", label: "Status", field: "status", type: "select", options: ["new", "done"] },
  ],
};

describe("setup form validation", () => {
  test("required scalar and table questions are enforced", () => {
    const bp = blueprintWith([
      { key: "name", label: "Workspace name", type: "text", required: true },
      tableQuestion,
    ]);
    expect(validateSetupData(bp, {})).toEqual([
      "Workspace name is required",
      "Starting items requires at least one row",
    ]);
    expect(
      validateSetupData(bp, { name: "Orbit", starting_items: [{}] })
    ).toContain("Starting items requires at least one row");
    const okErrors = validateSetupData(bp, {
      name: "Orbit",
      starting_items: [{ title: "Widget", notes: "" }],
    });
    expect(okErrors).toEqual([]);
  });

  test("required table columns are enforced on non-empty rows", () => {
    const bp = blueprintWith([tableQuestion]);
    const errors = validateSetupData(bp, {
      starting_items: [{ title: "Widget" }, { notes: "missing title" }, {}],
    });
    expect(errors).toEqual(["Starting items row 2: Title is required"]);
  });

  test("required scalar with a default is satisfied when omitted, and false/0 are non-empty", () => {
    const bp = blueprintWith([
      { key: "currency", label: "Currency", type: "text", required: true, default: "USD" },
      { key: "flag", label: "Flag", type: "boolean", required: true },
      { key: "qty", label: "Qty", type: "number", required: true },
    ]);
    expect(validateSetupData(bp, { flag: false, qty: 0 })).toEqual([]);
    expect(isEmptySetupValue("")).toBe(true);
    expect(isEmptySetupValue(0)).toBe(false);
    expect(isEmptySetupValue(false)).toBe(false);
  });
});

describe("table CSV import/export", () => {
  test("imports header CSV by column label, key or field (quoted fields supported)", () => {
    const csv = 'Title,Notes,Status\n"Widget, large","Line one\nline two","done"\n';
    const result = importTableCsv(tableQuestion, csv);
    expect(result).toEqual({
      ok: true,
      rows: [{ title: "Widget, large", notes: "Line one\nline two", status: "done" }],
    });
  });

  test("imports headerless positional CSV and skips blank lines", () => {
    const result = importTableCsv(tableQuestion, "Widget,,new\n\nGadget,note,done\n");
    expect(result).toEqual({
      ok: true,
      rows: [
        { title: "Widget", status: "new" },
        { title: "Gadget", notes: "note", status: "done" },
      ],
    });
  });

  test("rejects empty CSV and positional rows with too many cells", () => {
    expect(importTableCsv(tableQuestion, "  \n")).toEqual({ ok: false, error: "CSV is empty." });
    const tooMany = importTableCsv(tableQuestion, "a,b,c,d,e");
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.error).toMatch(/has 5 cells/);
  });

  test("export round-trips through import", () => {
    const rows = [{ title: 'A "quoted", title', notes: "line1\nline2", status: "done" }];
    const csv = tableRowsToCsv(tableQuestion, rows);
    expect(tableRowsToCsv(tableQuestion, [{}])).toBe("Title,Notes,Status");
    expect(importTableCsv(tableQuestion, csv)).toEqual({ ok: true, rows });
  });
});
