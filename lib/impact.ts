/**
 * Impact report generator (Phase 4.3).
 *
 * Pure and dependency-light: plain strings in, structured report out.
 * No git access, no DB access, no network — the caller supplies the
 * unified-diff patch and/or migration SQL text. Reuses the existing pure
 * analyzers in lib/diffguard.ts (scanPatchForSecrets, checkMigrationSafety,
 * destructiveOverrideReason) instead of duplicating their logic.
 */

import {
  checkMigrationSafety,
  destructiveOverrideReason,
  scanPatchForSecrets,
} from "./diffguard";

export type FileArea = "backend" | "frontend" | "migrations" | "other";

export type TableOp = "create" | "alter" | "drop" | "other";

export interface TableTouched {
  table: string;
  op: TableOp;
}

export interface SecretRef {
  file: string;
  line: number;
  kind: string;
}

export interface ImpactReport {
  filesByArea: {
    backend: string[];
    frontend: string[];
    migrations: string[];
    other: string[];
  };
  tablesTouched: TableTouched[];
  endpointsChanged: string[];
  breaking: boolean;
  destructiveOverrideReason: string | null;
  secretFindings: SecretRef[];
  summaryMarkdown: string;
}

export interface ImpactInput {
  /** Unified diff text (e.g. `git show <sha>`). Optional. */
  patch?: string;
  /** Raw SQL of a proposed migration file. Optional. */
  migrationSql?: string;
  /** Label used for `migrationSql` in gate output. Defaults to "migration.sql". */
  migrationFile?: string;
}

// ---------------------------------------------------------------------------
// Patch parsing
// ---------------------------------------------------------------------------

interface PatchSlice {
  /** Unique file paths in first-seen order. */
  files: string[];
  /** Added (`+`) lines per file, in order. */
  addedByFile: Map<string, string[]>;
}

function normalizeDiffPath(raw: string): string {
  let p = raw.trim();
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  if (p.startsWith("b/")) return p.slice(2);
  if (p.startsWith("a/")) return p.slice(2);
  return p;
}

/** Best-effort file/added-line extraction from a unified diff. */
function parsePatch(patch: string): PatchSlice {
  const files: string[] = [];
  const addedByFile = new Map<string, string[]>();
  let current: string | null = null;
  const remember = (path: string): void => {
    if (!path || path === "/dev/null") {
      current = null;
      return;
    }
    current = path;
    if (!addedByFile.has(path)) {
      addedByFile.set(path, []);
      files.push(path);
    }
  };
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = raw.match(/^diff --git\s+(\S+)\s+(\S+)\s*$/);
      if (m?.[2]) remember(normalizeDiffPath(m[2]));
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const p = normalizeDiffPath(raw.slice(4));
      if (p === "/dev/null") current = null;
      else remember(p);
      continue;
    }
    if (raw.startsWith("--- ") || raw.startsWith("@@ ")) continue;
    if (current !== null && raw.startsWith("+")) {
      addedByFile.get(current)?.push(raw.slice(1));
    }
  }
  return { files, addedByFile };
}

/**
 * Bucket a repo-relative path into a report area.
 * - `backend/migrations/**` (or any `migrations/*.sql`) → migrations
 * - `backend/**` → backend
 * - `frontend/**`, `app/**`, `components/**`, `public/**`, `styles/**` →
 *   frontend (covers both customer `frontend/` checkouts and this Builder
 *   repo's root-level Next.js `app/` dir)
 * - everything else → other
 */
export function classifyFileArea(path: string): FileArea {
  const p = path.replace(/^\.\//, "").replace(/^\/+/, "");
  if (p === "backend/migrations" || p.startsWith("backend/migrations/")) return "migrations";
  if (/(^|\/)migrations\/.+\.sql$/i.test(p)) return "migrations";
  if (p === "backend" || p.startsWith("backend/")) return "backend";
  if (
    p === "frontend" ||
    p.startsWith("frontend/") ||
    p === "app" ||
    p.startsWith("app/") ||
    p.startsWith("components/") ||
    p.startsWith("public/") ||
    p.startsWith("styles/")
  ) {
    return "frontend";
  }
  return "other";
}

// ---------------------------------------------------------------------------
// Tables touched (from migration SQL sources only)
// ---------------------------------------------------------------------------

function cleanTableName(raw: string): string | null {
  const last = (raw.split(".").pop() ?? "").trim();
  const name = last.replace(/^["'`\[]+|["'`\]]+$/g, "").trim().toLowerCase();
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : null;
}

const OP_ORDER: TableOp[] = ["create", "alter", "drop", "other"];

/**
 * Extract (table, op) pairs from migration SQL text. CREATE/ALTER/DROP
 * TABLE map to their ops; TRUNCATE, CREATE INDEX, INSERT, UPDATE and DELETE
 * map to `other` (the table is touched but its shape is unchanged).
 * Best-effort regexes over raw text: quoted/schema-qualified names are
 * handled, exotic DDL is skipped rather than misattributed.
 */
function extractTables(sqlSources: string[]): TableTouched[] {
  const seen = new Set<string>();
  const out: TableTouched[] = [];
  const push = (raw: string | undefined, op: TableOp): void => {
    if (!raw) return;
    const table = cleanTableName(raw);
    if (!table) return;
    const key = `${table}|${op}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ table, op });
  };
  for (const sql of sqlSources) {
    const text = sql;
    for (const m of text.matchAll(
      /\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+|GLOBAL\s+|LOCAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(;]+)/gi,
    )) {
      push(m[1], "create");
    }
    for (const m of text.matchAll(/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([^\s(;]+)/gi)) {
      push(m[1], "drop");
    }
    for (const m of text.matchAll(/\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([^\s(;]+)/gi)) {
      push(m[1], "alter");
    }
    for (const m of text.matchAll(/\bTRUNCATE\b\s+(?:TABLE\s+)?(?:ONLY\s+)?([^\s(;]+)/gi)) {
      // Guard against matching TRUNCATE with no table (e.g. prose).
      if (m[1] && !/^(table)?$/i.test(m[1])) push(m[1], "other");
    }
    for (const m of text.matchAll(
      /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?[\w$".`[\]]*\s*ON\s+(?:ONLY\s+)?([^\s(;]+)/gi,
    )) {
      push(m[1], "other");
    }
    for (const m of text.matchAll(/\bINSERT\s+INTO\s+(?:ONLY\s+)?([^\s(;]+)/gi)) {
      push(m[1], "other");
    }
    for (const m of text.matchAll(/\bUPDATE\s+(?:ONLY\s+)?([^\s(;]+)/gi)) {
      push(m[1], "other");
    }
    for (const m of text.matchAll(/\bDELETE\s+FROM\s+(?:ONLY\s+)?([^\s(;]+)/gi)) {
      push(m[1], "other");
    }
  }
  out.sort(
    (a, b) => a.table.localeCompare(b.table) || OP_ORDER.indexOf(a.op) - OP_ORDER.indexOf(b.op),
  );
  return out;
}

// ---------------------------------------------------------------------------
// Endpoints changed (best-effort inference from patch hunks)
// ---------------------------------------------------------------------------

/**
 * LIMITS (by design, documented for the customer UI):
 * - Only ADDED lines are scanned; removed/context lines are ignored.
 * - Route detection is string matching, not parsing: Go
 *   (`HandleFunc`/`Handle(`/`.GET(`...), Express/Next-style
 *   (`app.get(`/`router.post(`), `fetch("...")`/`axios.*("...") and bare
 *   `"METHOD /path"` literals. Frameworks with other registration styles
 *   (attribute routing, YAML route files) yield file-path fallbacks at best.
 * - Entries are either route paths (`/api/widgets`) or, when a rewrite
 *   config is touched, the config file path itself. A route literal found
 *   in a non-route file is still reported (better noisy than silent).
 */
const ROUTE_REGISTRATION_LINE =
  /HandleFunc|Handle\s*\(|\.route\s*\(|createRoute|registerRoute|\.(get|post|put|patch|delete|options|head|all|use)\s*\(|\b(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s+['"`/]|fetch\s*\(\s*['"`]|axios\s*\.\s*(get|post|put|patch|delete|head|options)\s*\(/i;

const ROUTE_FILE =
  /(^|\/)(routes?|handlers?|controllers?|endpoints?|api)(\/|$)|(^|\/)app\/api\//i;

const REWRITE_CONFIG_FILE =
  /(^|\/)(next\.config\.[jt]s|vercel\.json|rewrites\.(json|js|ts)|routes\.(json|js|ts))$/i;

const REWRITE_HUNK = /(rewrites?|redirects?|destinations?|\bsource\b|\broutes?\b)/i;

const ROUTE_LITERAL = /['"`](\/[A-Za-z0-9_\-./{}:@]*)['"`]/g;

function extractEndpoints(slice: PatchSlice): string[] {
  const found = new Set<string>();
  for (const [path, added] of slice.addedByFile) {
    const isRouteFile = ROUTE_FILE.test(path);
    let literalFound = false;
    for (const line of added) {
      if (!isRouteFile && !ROUTE_REGISTRATION_LINE.test(line)) continue;
      ROUTE_LITERAL.lastIndex = 0;
      for (const m of line.matchAll(ROUTE_LITERAL)) {
        if (m[1]) {
          found.add(m[1]);
          literalFound = true;
        }
      }
    }
    if (isRouteFile && !literalFound && added.length > 0) {
      // A route file changed but no literal was extractable — surface the
      // file so the change is not silently dropped from the report.
      found.add(path);
    }
    if (REWRITE_CONFIG_FILE.test(path) && added.some((l) => REWRITE_HUNK.test(l))) {
      found.add(path);
    }
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function bulletList(items: string[]): string {
  return items.length === 0 ? "_None._" : items.map((i) => `- ${i}`).join("\n");
}

function buildSummary(input: {
  filesByArea: ImpactReport["filesByArea"];
  tablesTouched: TableTouched[];
  endpointsChanged: string[];
  breaking: boolean;
  destructiveOverrideReason: string | null;
  secretFindings: SecretRef[];
}): string {
  const { filesByArea, tablesTouched, endpointsChanged, breaking, destructiveOverrideReason: reason, secretFindings } =
    input;
  const totalFiles =
    filesByArea.backend.length +
    filesByArea.frontend.length +
    filesByArea.migrations.length +
    filesByArea.other.length;
  const fileLines =
    totalFiles === 0
      ? "_No files changed._"
      : [
          filesByArea.backend.length > 0 ? `- backend (${filesByArea.backend.length}): ${filesByArea.backend.join(", ")}` : null,
          filesByArea.frontend.length > 0
            ? `- frontend (${filesByArea.frontend.length}): ${filesByArea.frontend.join(", ")}`
            : null,
          filesByArea.migrations.length > 0
            ? `- migrations (${filesByArea.migrations.length}): ${filesByArea.migrations.join(", ")}`
            : null,
          filesByArea.other.length > 0 ? `- other (${filesByArea.other.length}): ${filesByArea.other.join(", ")}` : null,
        ]
          .filter((l): l is string => l !== null)
          .join("\n");
  const tableLines =
    tablesTouched.length === 0
      ? "_No tables touched._"
      : tablesTouched.map((t) => `- ${t.table} (${t.op})`).join("\n");
  const risks: string[] = [
    breaking
      ? "- **Breaking change: yes** — the migration is not additive-only and carries no valid override marker."
      : "- **Breaking change: no** — no non-additive migration detected.",
  ];
  if (reason !== null) risks.push(`- Destructive override: ${reason}`);
  risks.push(
    secretFindings.length === 0
      ? "- Secrets: none detected in added lines."
      : `- Secrets: ${secretFindings.length} finding(s) in added lines — remove and rotate before shipping.`,
  );
  return [
    "# Impact Report",
    "",
    "## Files",
    "",
    fileLines,
    "",
    "## Tables",
    "",
    tableLines,
    "",
    "## Endpoints",
    "",
    bulletList(endpointsChanged),
    "",
    "## Risks",
    "",
    risks.join("\n"),
    "",
  ].join("\n");
}

/**
 * Build an impact report for a proposed change.
 *
 * - `patch`: unified-diff text. Drives file bucketing, endpoint inference,
 *   secret findings, and (for `migrations/*.sql` hunks) migration analysis.
 * - `migrationSql`: explicit migration text, analysed in addition to any
 *   migration hunks found in `patch` (either source may be omitted).
 * - `breaking` is true iff `checkMigrationSafety` rejects any analysed
 *   migration SQL without a valid `-- veyra-allow-destructive: <reason>`
 *   marker; the marker reason is echoed in `destructiveOverrideReason`.
 */
export function generateImpactReport(input: ImpactInput): ImpactReport {
  const patch = input.patch ?? "";
  const slice = parsePatch(patch);

  const filesByArea: ImpactReport["filesByArea"] = {
    backend: [],
    frontend: [],
    migrations: [],
    other: [],
  };
  for (const file of slice.files) {
    filesByArea[classifyFileArea(file)].push(file);
  }
  for (const area of Object.keys(filesByArea) as (keyof typeof filesByArea)[]) {
    filesByArea[area].sort();
  }

  const secretFindings: SecretRef[] = scanPatchForSecrets(patch).map((f) => ({
    file: f.path,
    line: f.lineNumber ?? 0,
    kind: f.kind,
  }));

  // Migration sources: explicit SQL plus reconstructed SQL from migration
  // file hunks in the patch. Reuses checkMigrationSafety (additive-only
  // gate) and destructiveOverrideReason (marker capture) — no local copy
  // of either rule.
  const migrationSources: { file: string; sql: string }[] = [];
  const explicitSql = (input.migrationSql ?? "").trim();
  if (explicitSql.length > 0) {
    migrationSources.push({ file: input.migrationFile ?? "migration.sql", sql: input.migrationSql ?? "" });
  }
  for (const [path, added] of slice.addedByFile) {
    if (classifyFileArea(path) !== "migrations") continue;
    const sql = added.join("\n").trim();
    if (sql.length > 0) migrationSources.push({ file: path, sql });
  }

  let breaking = false;
  let overrideReason: string | null = null;
  for (const source of migrationSources) {
    const safety = checkMigrationSafety(source.sql, source.file);
    if (!safety.ok) {
      breaking = true;
    } else {
      const reason = destructiveOverrideReason(source.sql);
      if (reason !== null && overrideReason === null) overrideReason = reason;
    }
  }
  if (breaking) overrideReason = null;

  const tablesTouched = extractTables(migrationSources.map((s) => s.sql));
  const endpointsChanged = extractEndpoints(slice);
  const summaryMarkdown = buildSummary({
    filesByArea,
    tablesTouched,
    endpointsChanged,
    breaking,
    destructiveOverrideReason: overrideReason,
    secretFindings,
  });

  return {
    filesByArea,
    tablesTouched,
    endpointsChanged,
    breaking,
    destructiveOverrideReason: overrideReason,
    secretFindings,
    summaryMarkdown,
  };
}
