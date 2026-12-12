import { execFileSync } from "node:child_process";
import { ensureMirror } from "./git";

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

function splitStatements(sql: string): string[] {
  return stripSqlComments(sql)
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Scan one migration file's SQL for destructive statements and for new
 * tables missing the per-org tenancy column. Comment-safe (line and block
 * comments are stripped first); string-literal false positives fail closed,
 * which is the safe direction for a gate.
 */
export function scanMigrationSql(sql: string, file: string): Violation[] {
  const violations: Violation[] = [];
  for (const stmt of splitStatements(sql)) {
    const at = (rule: Violation["rule"], message: string): void => {
      violations.push({ path: file, rule, message });
    };
    if (/\bALTER\b[\s\S]*\bDROP\b/i.test(stmt)) {
      at("destructive-alter-drop", `${file}: ALTER ... DROP is destructive: ${preview(stmt)}`);
      continue;
    }
    if (/\bDROP\b/i.test(stmt)) {
      at("destructive-drop", `${file}: DROP is destructive: ${preview(stmt)}`);
      continue;
    }
    if (/\bTRUNCATE\b/i.test(stmt)) {
      at("destructive-truncate", `${file}: TRUNCATE is destructive: ${preview(stmt)}`);
      continue;
    }
    if (/^\s*(WITH\b[\s\S]*?)?DELETE\s+FROM\b/i.test(stmt) && !/\bWHERE\b/i.test(stmt)) {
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
