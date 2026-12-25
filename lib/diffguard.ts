import { execFileSync } from "node:child_process";
import { ensureMirror } from "./git";
import { isProtectedInvariantPath } from "./architecture-policy";

/**
 * Diff guard for Task 5 validation gates.
 *
 * Path list is copied from BUILDER_PROTECTED_PATHS.md (read-only reference;
 * never import across repos). Every agent commit is diffed in a
 * Builder-owned checkout and rejected when it touches a protected path or
 * ships destructive / multi-tenant-unsafe SQL.
 */

export interface FileChange {
  path: string;
  /** Single-letter git status: A/M/D/R/C/T/U... */
  status: string;
}

export interface Violation {
  path?: string;
  rule:
    | "protected-path"
    | "migration-history-append-only"
    | "destructive-drop"
    | "destructive-truncate"
    | "destructive-alter-drop"
    | "destructive-delete-without-where"
    | "missing-organization-id";
  message: string;
}

export interface DiffResult {
  ok: boolean;
  violations: Violation[];
}

/**
 * Reject anything that is not a full-length hex commit SHA (SHA-1 or
 * SHA-256). Hex-only by construction, so a validated SHA can never escape a
 * `data/validate/<sha>/` path join (`..`, `/`, `HEAD`, branch names and
 * empty strings are all rejected). Call before any filesystem or git use.
 */
export function assertValidSha(sha: string): void {
  const s = typeof sha === "string" ? sha.trim() : "";
  if (!/^[0-9a-f]{40}$/i.test(s) && !/^[0-9a-f]{64}$/i.test(s)) {
    throw new Error(`invalid commit SHA ${JSON.stringify(sha)}: want 40 or 64 hex chars`);
  }
}

/**
 * Protected paths (copied from BUILDER_PROTECTED_PATHS.md):
 * - `Makefile` — canonical build/test/deploy entry points.
 * - `.github/` — CI workflows and repo automation.
 * - `deploy/` — production manifests and environment wiring.
 * - `scripts/` — release/maintenance scripts with operator privileges.
 * - `next.config.ts` (any location; the plan lists `frontend/next.config.ts`)
 *   — app-wide Next.js config baked into the build.
 * - `.opencode/` — agent harness configuration.
 * - `backend/migrations/` — append-only SQL history: modifying or deleting a
 *   landed file diverges every environment. New files are allowed but still
 *   pass through the destructive-SQL scan below.
 */
const PROTECTED_DIRS = [
  ".github/",
  "deploy/",
  "scripts/",
  ".opencode/",
] as const;

const MIGRATIONS_DIR = "backend/migrations/";

function normalize(path: string): string {
  return path.replace(/^\.\//, "").replace(/^\/+/, "");
}

function basename(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

/** True when an agent diff must not touch `path` with the given status. */
export function isProtectedPath(path: string, status = "M"): boolean {
  const p = normalize(path);
  const base = basename(p);
  if (base === "Makefile") return true;
  if (base === "next.config.ts") return true;
  for (const dir of PROTECTED_DIRS) {
    if (p === dir.slice(0, -1) || p.startsWith(dir)) return true;
  }
  const appendMigration =
    (p === "backend/migrations" || p.startsWith(MIGRATIONS_DIR)) &&
    status.toUpperCase() === "A";
  // Baseline-as-Reference Architecture Policy: protected platform invariant
  // paths cannot be touched by ordinary business-application changes. New
  // migration files stay append-only and are handled by the migration rule
  // below plus the destructive-SQL scan.
  if (!appendMigration && isProtectedInvariantPath(p)) return true;
  // backend/migrations/ is append-only: new files pass (SQL-scanned), but
  // touching a landed file is a protected-path violation.
  if (p === "backend/migrations" || p.startsWith(MIGRATIONS_DIR)) {
    return status.toUpperCase() !== "A";
  }
  return false;
}

/** Flag every protected path in a change list. */
export function checkProtectedPaths(changes: FileChange[]): Violation[] {
  const violations: Violation[] = [];
  for (const change of changes) {
    const p = normalize(change.path);
    if (!isProtectedPath(p, change.status)) continue;
    const landedMigration =
      (p === "backend/migrations" || p.startsWith(MIGRATIONS_DIR)) &&
      change.status.toUpperCase() !== "A";
    violations.push({
      path: p,
      rule: landedMigration ? "migration-history-append-only" : "protected-path",
      message: landedMigration
        ? `backend/migrations/ history is append-only: ${p} (${change.status}) edits a landed migration`
        : `protected path must not be touched by the agent: ${p} (${change.status})`,
    });
  }
  return violations;
}

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|\s)--[^\n]*/g, "$1");
}

export function splitStatements(sql: string): string[] {
  return stripSqlComments(sql)
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Explicit override flag for destructive migrations: a SQL comment of the
 * form `-- veyra-allow-destructive: <reason>` in the migration file. The
 * reason is required (a bare marker does not count) and is echoed into
 * gate output so the override stays auditable in the diff itself.
 * String literals are stripped before detection so a marker smuggled into
 * a data literal cannot waive the scan.
 */
export const DESTRUCTIVE_OVERRIDE_TOKEN = "veyra-allow-destructive";

function stripStringLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
}

export function destructiveOverrideReason(sql: string): string | null {
  const scrubbed = stripStringLiterals(sql);
  const m = scrubbed.match(/veyra-allow-destructive\s*:\s*([^\n\r*]+)/i);
  if (!m) return null;
  const reason = (m[1] ?? "").trim();
  return reason.length > 0 ? reason : null;
}

/**
 * Scan one migration file's SQL for destructive statements and for new
 * tables missing the per-org tenancy column. Comment-safe (line and block
 * comments are stripped first); string-literal false positives fail closed,
 * which is the safe direction for a gate.
 *
 * A file carrying an explicit `-- veyra-allow-destructive: <reason>`
 * comment waives the destructive-* rules (the reason is reported by the
 * migration-safety gate) — but never the organization_id tenancy rule.
 */
export function scanMigrationSql(sql: string, file: string): Violation[] {
  const violations: Violation[] = [];
  const override = destructiveOverrideReason(sql);
  for (const stmt of splitStatements(sql)) {
    const at = (rule: Violation["rule"], message: string): void => {
      violations.push({ path: file, rule, message });
    };
    if (/\bALTER\b[\s\S]*\bDROP\b/i.test(stmt)) {
      if (!override) at("destructive-alter-drop", `${file}: ALTER ... DROP is destructive: ${preview(stmt)}`);
      continue;
    }
    if (/\bDROP\b/i.test(stmt)) {
      if (!override) at("destructive-drop", `${file}: DROP is destructive: ${preview(stmt)}`);
      continue;
    }
    if (/\bTRUNCATE\b/i.test(stmt)) {
      if (!override) at("destructive-truncate", `${file}: TRUNCATE is destructive: ${preview(stmt)}`);
      continue;
    }
    if (/^\s*(WITH\b[\s\S]*?)?DELETE\s+FROM\b/i.test(stmt) && !/\bWHERE\b/i.test(stmt)) {
      if (!override)
        at(
          "destructive-delete-without-where",
          `${file}: DELETE without WHERE wipes the table: ${preview(stmt)}`
        );
      continue;
    }
    if (/\bCREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED|GLOBAL|LOCAL)\s+)*TABLE\b/i.test(stmt)) {
      if (!/\borganization_id\b/i.test(stmt)) {
        at(
          "missing-organization-id",
          `${file}: new table is missing the organization_id tenancy column: ${preview(stmt)}`
        );
      }
    }
  }
  return violations;
}

function preview(stmt: string): string {
  const oneLine = stmt.replace(/\s+/g, " ").trim();
  return oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine;
}

/**
 * Additive-only allowlist for NEW migration files (Phase 4.2). Stricter
 * than scanMigrationSql: only schema/data additions pass without an
 * explicit `-- veyra-allow-destructive: <reason>` override —
 *   CREATE TABLE, CREATE [UNIQUE] INDEX, ALTER TABLE ... ADD COLUMN,
 *   ALTER TABLE ... ADD CONSTRAINT, INSERT INTO.
 * Everything else (RENAME, ALTER COLUMN TYPE, UPDATE, DELETE, GRANT,
 * COMMENT ON, DO blocks, ...) fails closed. The override waives the whole
 * file; tenancy (organization_id) is enforced separately and never waived.
 */
const ADDITIVE_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: "CREATE TABLE", re: /^\s*CREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED|GLOBAL|LOCAL)\s+)*TABLE\b/i },
  { kind: "CREATE INDEX", re: /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i },
  {
    kind: "ADD COLUMN",
    re: /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?\S+\s+ADD\s+(?:COLUMN\b|CONSTRAINT\b)/i,
  },
  { kind: "INSERT", re: /^\s*INSERT\s+INTO\b/i },
];

export interface MigrationSafetyResult {
  file: string;
  ok: boolean;
  violations: Violation[];
  /** Non-null when an explicit override waived this file. */
  overrideReason: string | null;
}

export function checkMigrationSafety(sql: string, file: string): MigrationSafetyResult {
  const override = destructiveOverrideReason(sql);
  const violations: Violation[] = [];
  if (override === null) {
    const statements = splitStatements(sql);
    statements.forEach((stmt, i) => {
      if (ADDITIVE_PATTERNS.some((p) => p.re.test(stmt))) return;
      violations.push({
        path: file,
        rule: "destructive-drop",
        message: `${file} statement ${i + 1} is not additive-only: ${preview(stmt)}`,
      });
    });
  }
  // Tenancy is never waived by the override.
  for (const v of scanMigrationSql(sql, file)) {
    if (v.rule === "missing-organization-id") violations.push(v);
  }
  return { file, ok: violations.length === 0, violations, overrideReason: override };
}

/** One secret-shaped added line found in a commit patch. */
export interface SecretFinding {
  path: string;
  /** 1-based line number in the NEW file (null when unparseable). */
  lineNumber: number | null;
  kind: string;
  /** Redacted excerpt (first 8 chars + marker) — never the full secret. */
  excerpt: string;
}

const SECRET_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: "private-key", re: /-----BEGIN (?:RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { kind: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { kind: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{10,}/ },
  { kind: "openai-key", re: /\bsk-(?!ant-)[A-Za-z0-9]{20,}/ },
  { kind: "opencode-key", re: /\boc_sk_[A-Za-z0-9_-]{10,}/ },
  {
    kind: "secret-assignment",
    re: /\b(api[_-]?key|api[_-]?secret|auth[_-]?token|access[_-]?token|secret[_-]?key|client[_-]?secret)\b\s*[:=]\s*['"]?[A-Za-z0-9_.\-/+]{16,}['"]?/i,
  },
];

function redact(line: string, match: string): string {
  const i = line.indexOf(match);
  const head = i >= 0 ? line.slice(Math.max(0, i - 24), i + 8) : line.slice(0, 32);
  return `${head}…<redacted>`;
}

/**
 * Scan a unified patch (e.g. `git show <sha>`) for secret-shaped ADDED
 * lines. Context and removed lines are ignored; `+++ /dev/null` files
 * contribute no added lines by construction. Fail closed: any match is a
 * finding (no placeholder carve-outs — test keys belong in env/fixtures,
 * not in diffs). Pure: the caller supplies the patch text.
 */
export function scanPatchForSecrets(patch: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  let path = "";
  let newLine = 0;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim();
      path = p.replace(/^b\//, "");
      newLine = 0;
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!raw.startsWith("+") || raw.startsWith("+++")) continue;
    if (path === "/dev/null" || path === "") continue;
    const line = raw.slice(1);
    const lineNumber = newLine > 0 ? newLine : null;
    if (newLine > 0) newLine += 1;
    for (const { kind, re } of SECRET_PATTERNS) {
      const m = line.match(re);
      if (m) {
        findings.push({ path, lineNumber, kind, excerpt: redact(line, m[0]) });
        break; // one finding per line (first/highest-signal match wins)
      }
    }
  }
  return findings;
}

export interface CheckDiffOptions {
  /** Repo to diff in (worktree or normal checkout). Defaults to the bare mirror. */
  repoDir?: string;
  /** When set, diff `baseRef...sha` instead of the single commit `sha`. */
  baseRef?: string;
}

function git(args: string[], cwd: string): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
  } catch (err) {
    throw new Error(`git ${args.join(" ")} failed: ${(err as Error).message}`);
  }
}

const GIT_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

/** Files changed by `sha` (or `baseRef...sha`) with per-file status. */
function listChangedFiles(sha: string, repoDir: string, baseRef?: string): FileChange[] {
  const raw = baseRef
    ? git(["diff", "--name-status", `${baseRef}...${sha}`], repoDir)
    : git(["diff-tree", "--no-commit-id", "--name-status", "-r", "--root", sha], repoDir);
  if (raw.length === 0) return [];
  const changes: FileChange[] = [];
  for (const line of raw.split("\n")) {
    const parts = line.split("\t");
    const statusField = parts[0] ?? "";
    const status = statusField.replace(/^[A-Z].*$/, (m) => m[0] ?? m).slice(0, 1) || "M";
    // Rename/copy rows are `R100\told\tnew`: the new path is what matters.
    const path = parts.length > 2 ? (parts[parts.length - 1] as string) : (parts[1] as string);
    if (path) changes.push({ path, status });
  }
  return changes;
}

function readFileAt(sha: string, path: string, repoDir: string): string {
  return git(["show", `${sha}:${path}`], repoDir);
}

/**
 * Validate one agent commit: protected-path guard plus destructive-SQL and
 * tenancy scan over added `backend/migrations/*.sql` files. Throws when the
 * SHA is unknown. Runs in a Builder-owned checkout — never the agent
 * worktree (see worker/validate.ts).
 */
export function checkDiff(sha: string, opts: CheckDiffOptions = {}): DiffResult {
  assertValidSha(sha);
  const repoDir = opts.repoDir ?? ensureMirror();
  let changes: FileChange[];
  try {
    changes = listChangedFiles(sha, repoDir, opts.baseRef);
  } catch (err) {
    throw new Error(`unknown commit ${(opts.baseRef ? `${opts.baseRef}...` : "") + sha}: ${(err as Error).message}`);
  }
  const violations = checkProtectedPaths(changes);
  for (const change of changes) {
    const p = normalize(change.path);
    if (!p.startsWith(MIGRATIONS_DIR) || !p.endsWith(".sql")) continue;
    if (change.status.toUpperCase() !== "A") continue; // edits already rejected above
    let sql: string;
    try {
      sql = readFileAt(sha, p, repoDir);
    } catch (err) {
      throw new Error(`cannot read ${p} at ${sha}: ${(err as Error).message}`);
    }
    violations.push(...scanMigrationSql(sql, p));
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Name-only diff for the contract scope gate: the paths changed by
 * `sha` (or by `baseRef...sha` when given), reusing checkDiff's
 * internals. Runs against the bare mirror by default, like checkDiff.
 * Throws on an invalid or unknown SHA, before/after git respectively.
 */
export function changedPathsForSha(sha: string, baseRef?: string): string[] {
  assertValidSha(sha);
  const repoDir = ensureMirror();
  let changes: FileChange[];
  try {
    changes = listChangedFiles(sha, repoDir, baseRef);
  } catch (err) {
    throw new Error(`unknown commit ${(baseRef ? `${baseRef}...` : "") + sha}: ${(err as Error).message}`);
  }
  return changes.map((change) => change.path);
}
