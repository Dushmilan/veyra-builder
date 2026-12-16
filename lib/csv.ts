/**
 * Small RFC 4180-style CSV helper shared by the setup form UI (import/export)
 * and unit tests. Pure, no browser/node globals so it can run on either side.
 */

/**
 * Parse CSV text into rows of string cells. Supports quoted fields, escaped
 * doubled quotes (`""`) inside quoted fields, commas and newlines inside
 * quoted fields, CRLF/LF line endings and an optional UTF-8 BOM. A single
 * trailing newline does not create an extra empty row; blank lines are
 * skipped.
 */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let cellStarted = false;

  const pushCell = (): void => {
    row.push(cell);
    cell = "";
    cellStarted = false;
  };
  const pushRow = (): void => {
    // Skip completely empty physical lines.
    const empty = row.length === 1 && row[0] === "" && !cellStarted;
    if (!empty && !(row.length === 0 && cell === "")) rows.push(row);
    row = [];
    cell = "";
    cellStarted = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      cellStarted = true;
    } else if (ch === ",") {
      pushCell();
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      pushCell();
      pushRow();
    } else if (ch === "\n") {
      pushCell();
      pushRow();
    } else {
      cell += ch;
      cellStarted = true;
    }
  }

  // Flush the final cell/row unless the input ended immediately after a newline.
  if (cell.length > 0 || cellStarted || row.length > 0) {
    pushCell();
    pushRow();
  }

  return rows;
}

/** Serialize rows of cells as CSV (quotes cells containing comma/quote/newline). */
export function toCsv(rows: string[][]): string {
  return rows
    .map((row) =>
      row
        .map((value) => {
          const s = value == null ? "" : String(value);
          if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
          return s;
        })
        .join(",")
    )
    .join("\n");
}
