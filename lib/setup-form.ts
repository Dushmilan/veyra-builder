import type {
  AppBlueprint,
  SetupData,
  SetupTableQuestion,
} from "./customization-brief";
import { parseCsv, toCsv } from "./csv";

/** True when a setup answer cell is empty. Keeps `false` and `0`. */
export function isEmptySetupValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function rowHasData(row: Record<string, unknown>): boolean {
  return Object.values(row).some((v) => !isEmptySetupValue(v));
}

/** Validate required setup questions/columns against the blueprint. */
export function validateSetupData(blueprint: AppBlueprint, setupData: SetupData): string[] {
  const errors: string[] = [];
  for (const section of blueprint.setupForm.sections) {
    for (const question of section.questions) {
      const answer = setupData[question.key];
      if (question.type === "table") {
        const rows = Array.isArray(answer)
          ? answer
              .filter(
                (r): r is Record<string, unknown> =>
                  typeof r === "object" && r !== null && !Array.isArray(r)
              )
              .filter(rowHasData)
          : [];
        if (question.required && rows.length === 0) {
          errors.push(`${question.label} requires at least one row`);
        }
        const requiredCols = question.columns.filter((c) => c.required);
        if (requiredCols.length > 0) {
          const sourceRows = Array.isArray(answer) ? answer : [];
          sourceRows.forEach((raw, index) => {
            if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
            const row = raw as Record<string, unknown>;
            if (!rowHasData(row)) return;
            for (const col of requiredCols) {
              if (isEmptySetupValue(row[col.key])) {
                errors.push(`${question.label} row ${index + 1}: ${col.label} is required`);
              }
            }
          });
        }
      } else if (question.required && isEmptySetupValue(answer)) {
        if (isEmptySetupValue(question.default)) {
          errors.push(`${question.label} is required`);
        }
      }
    }
  }
  return errors;
}

/** Export a table question's rows as CSV using human-readable column labels. */
export function tableRowsToCsv(
  question: SetupTableQuestion,
  rows: Array<Record<string, unknown>>
): string {
  const header = question.columns.map((c) => c.label || c.key);
  const body = rows.filter(rowHasData).map((row) =>
    question.columns.map((c) => {
      const value = row[c.key];
      if (value === undefined || value === null) return "";
      if (Array.isArray(value)) return value.join(", ");
      return String(value);
    })
  );
  return toCsv([header, ...body]);
}

export type ImportCsvResult =
  | { ok: true; rows: Array<Record<string, unknown>> }
  | { ok: false; error: string };

/**
 * Map pasted CSV onto a table question. The first row may be a header row
 * matching column keys, labels or field names (case-insensitive); otherwise
 * every row is treated as positional data in column order.
 */
export function importTableCsv(question: SetupTableQuestion, csvText: string): ImportCsvResult {
  const parsed = parseCsv(csvText);
  if (parsed.length === 0 || parsed.every((row) => row.every((cell) => cell.trim() === ""))) {
    return { ok: false, error: "CSV is empty." };
  }
  const norm = (s: string) => s.trim().toLowerCase();
  const lookup = new Map<string, string>();
  for (const col of question.columns) {
    for (const alias of [col.key, col.label, col.field]) {
      if (alias) lookup.set(norm(alias), col.key);
    }
  }
  const first = parsed[0];
  const headerMatches = first
    .map((cell) => lookup.get(norm(cell)))
    .filter((k): k is string => Boolean(k));
  const hasHeader = headerMatches.length >= Math.max(1, Math.ceil(question.columns.length / 2));
  const dataRows = hasHeader ? parsed.slice(1) : parsed;
  if (dataRows.length === 0) return { ok: true, rows: [] };

  const mappedRows: Array<Record<string, unknown>> = [];
  for (let r = 0; r < dataRows.length; r += 1) {
    const cells = dataRows[r];
    if (cells.every((c) => c.trim() === "")) continue;
    const row: Record<string, unknown> = {};
    if (hasHeader) {
      first.forEach((headerCell, ci) => {
        const colKey = lookup.get(norm(headerCell));
        if (!colKey) return;
        const value = cells[ci];
        if (value !== undefined && value.trim() !== "") row[colKey] = value.trim();
      });
    } else {
      if (cells.length > question.columns.length + 1) {
        return {
          ok: false,
          error: `Row ${r + 1} has ${cells.length} cells but this table has ${question.columns.length} columns.`,
        };
      }
      question.columns.forEach((col, ci) => {
        const value = cells[ci];
        if (value !== undefined && value !== "") {
          row[col.key] = col.type === "long_text" ? value : value.trim();
        }
      });
    }
    if (rowHasData(row)) mappedRows.push(row);
  }
  return { ok: true, rows: mappedRows };
}
