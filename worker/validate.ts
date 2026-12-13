import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join, delimiter } from "node:path";
import { getDb, runMigrations } from "../lib/db";
import { ensureSharedDeps } from "../lib/deps";
import {
  checkDiff,
  checkMigrationSafety,
  scanPatchForSecrets,
  assertValidSha,
} from "../lib/diffguard";
import { dataDir, ensureMirror } from "../lib/git";

/**
 * Task 5 validation gates: every agent commit passes these in a
 * Builder-owned clean worktree before it becomes a preview version.
 * Later tasks (publish, feedback, iteration) consume `recordVersion` rows.
 *
 * Validation never runs in the agent worktree: `validateCommit` checks out
 * the SHA detached under `data/validate/<sha>/` with the Builder's own
 * environment (never the agent sandbox env from worker/agent.ts).
 */

export interface CheckResult {
  name: string;
  ok: boolean;
  output: string;
  /**
   * Set by the migration-safety gate when it passed via an explicit
   * `-- veyra-allow-destructive: <reason>` override. Machine-readable
   * enforcement hook: publish refuses auto-publish while this is set
   * (audit-echo in output alone is not enforcement). Survives the
   * validation_result JSON round-trip through recordVersion.
   */
  destructiveOverride?: string;
}

export interface ValidationResult {
  ok: boolean;
  checks: CheckResult[];
  buildLog: string;
}

/** Runs one toolchain command in `cwd`; injectable so tests skip the toolchain. */
export type RunCheck = (
  cmd: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv
) => { ok: boolean; output: string };

export interface ValidateOptions {
  /**
   * Validate this checkout directly instead of creating the clean worktree.
   * Tests pass fixture repos here; production always omits it.
   */
  repoDir?: string;
  /** Override the toolchain runner (tests inject fakes). */
  runCheck?: RunCheck;
  /** Persist a validation_runs row (default true; tests opt out for isolation). */
  recordRun?: boolean;
  /** Diff `baseRef...sha` instead of the single commit (passed to checkDiff). */
  baseRef?: string;
}

export interface RecordVersionInput {
  slug: string;
  commitSha: string;
  result: ValidationResult;
  artifactDigest?: string | null;
}

const PER_CHECK_OUTPUT_LIMIT = 4000;
const BUILD_LOG_LIMIT = 20_000;

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars]`;
}

/** Builder-owned env for toolchain runs: the Builder's own process env. */
function builderEnv(): NodeJS.ProcessEnv {
  // Validation must be hermetic against the operator's shell: `next dev`
  // exports NODE_ENV=development, which makes `next build` refuse to
  // produce a production build. Pin production for every check.
  return { ...process.env, NODE_ENV: "production", GIT_TERMINAL_PROMPT: "0" };
}

/** Default toolchain runner: spawn `cmd` in `cwd`, fail closed on any error. */
export function defaultRunCheck(
  cmd: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv
): { ok: boolean; output: string } {
  try {
    const out = execFileSync(cmd[0], cmd.slice(1), {
      cwd,
      encoding: "utf8",
      timeout: 10 * 60_000,
      env: { ...builderEnv(), ...env },
    });
    return { ok: true, output: truncate(out.trim(), PER_CHECK_OUTPUT_LIMIT) };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: string };
    const out = [e.stdout?.toString() ?? "", e.stderr?.toString() ?? ""]
      .join("\n")
      .trim();
    return { ok: false, output: truncate(out || e.message || "command failed", PER_CHECK_OUTPUT_LIMIT) };
  }
}

interface ToolchainCheck {
  name: string;
  cmd: string[];
  /**
   * Subdirectory of the clean checkout the command runs in. VEYRA keeps
   * Go in backend/ and the Next app in frontend/ — running at the root
   * makes `go test ./...` fail with "directory prefix . does not contain
   * main module", and running tsc at the root can pass vacuously.
   */
  dir: "root" | "backend" | "frontend";
  /**
   * Extra env for this check, merged over builderEnv. NODE_ENV is the
   * reason this exists: `next build` refuses non-production, while a
   * forced production makes React load production bundles under vitest
   * (`React.act is not a function`). Each check gets what it needs.
   */
  env?: NodeJS.ProcessEnv;
  /** Extra pass rule beyond exit 0 (e.g. gofumpt lists files but exits 0). */
  pass?: (output: string) => boolean;
}

const TOOLCHAIN_CHECKS: ToolchainCheck[] = [
  {
    name: "gofumpt",
    cmd: ["gofumpt", "-l", "."],
    dir: "root",
    pass: (output) => output.trim() === "",
  },
  { name: "golangci-lint", cmd: ["golangci-lint", "run", "./..."], dir: "backend" },
  { name: "go test", cmd: ["go", "test", "./..."], dir: "backend" },
  { name: "tsc --noEmit", cmd: ["tsc", "--noEmit"], dir: "frontend" },
  // Unit suite only: frontend/e2e holds Playwright specs (no browsers in
  // the clean checkout), so collect them would fail the gate spuriously.
  { name: "vitest run", cmd: ["vitest", "run", "--exclude", "**/e2e/**"], dir: "frontend", env: { NODE_ENV: "test" } },
  { name: "next build", cmd: ["next", "build"], dir: "frontend" },
];

/**
 * Gate 2 (pure): secret leakage over the commit's added lines. The caller
 * supplies the unified patch (read from the clean checkout); this function
 * only scans. Fail closed: any finding fails the gate.
 */
export function checkSecrets(patch: string): CheckResult {
  const findings = scanPatchForSecrets(patch);
  if (findings.length === 0) {
    return { name: "secret-scan", ok: true, output: "no secret-shaped added lines" };
  }
  const lines = findings.map(
    (f) =>
      `- [${f.kind}] ${f.path}${f.lineNumber !== null ? `:${f.lineNumber}` : ""} ${f.excerpt}`
  );
  return {
    name: "secret-scan",
    ok: false,
    output: `secret-shaped material in added lines (remove it, rotate the credential):\n${lines.join("\n")}`,
  };
}

/** One new migration file's content for the migration-safety gate. */
export interface NewMigrationFile {
  path: string;
  sql: string;
}

/**
 * Gate 3 (pure): every NEW migration file must be additive-only unless it
 * carries an explicit `-- veyra-allow-destructive: <reason>` override
 * (auditable in the diff; echoed into the output). Tenancy
 * (organization_id) is enforced regardless of the override.
 */
export function checkMigrations(files: NewMigrationFile[]): CheckResult {
  if (files.length === 0) {
    return { name: "migration-safety", ok: true, output: "no new migration files" };
  }
  const notes: string[] = [];
  let ok = true;
  let override: string | null = null;
  for (const f of files) {
    const res = checkMigrationSafety(f.sql, f.path);
    if (!res.ok) {
      ok = false;
      for (const v of res.violations) notes.push(`- [${v.rule}] ${v.message}`);
    } else if (res.overrideReason !== null) {
      // Auditable pass: the override and its reason stay in the log.
      // The machine-readable flag below is what publish enforces on.
      override = res.overrideReason;
      notes.push(`- ${f.path}: PASS with explicit override (${res.overrideReason})`);
      notes.push(
        `requires-human-approval: destructive-override (${res.overrideReason})`
      );
    } else {
      notes.push(`- ${f.path}: additive-only PASS`);
    }
  }
  const check: CheckResult = { name: "migration-safety", ok, output: notes.join("\n") };
  // Last override wins for the message; any override blocks auto-publish.
  if (ok && override !== null) check.destructiveOverride = override;
  return check;
}

/**
 * Machine-readable destructive-override flag from a recorded validation
 * result (the shape recordVersion persists: `{ ok, checks }`). Returns the
 * override reason when the migration-safety gate passed via explicit
 * override, else null. Unparseable/legacy rows yield null (they predate
 * the flag and were gated without it).
 */
export function destructiveOverrideOf(
  validation: { checks?: Pick<CheckResult, "name" | "destructiveOverride">[] } | null | undefined
): string | null {
  try {
    for (const c of validation?.checks ?? []) {
      if (
        c?.name === "migration-safety" &&
        typeof c.destructiveOverride === "string" &&
        c.destructiveOverride.length > 0
      ) {
        return c.destructiveOverride;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Absolute path of the Builder-owned clean checkout for one SHA. */
export function validateWorktreeDir(sha: string): string {
  assertValidSha(sha);
  return join(dataDir(), "validate", sha);
}

function gitHead(cwd: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      env: builderEnv(),
    }).trim();
  } catch {
    return null;
  }
}

function gitStatusClean(cwd: string): boolean {
  try {
    const out = execFileSync("git", ["-C", cwd, "status", "--porcelain"], {
      encoding: "utf8",
      env: builderEnv(),
    }).trim();
    return out.length === 0;
  } catch {
    return false;
  }
}

/**
 * Restore a reused validate checkout to a pristine state: whatever a prior
 * toolchain run left behind (build output, `.next/`, coverage, edited
 * files) must not leak into the next validation. Returns true when the
 * tree is clean at its HEAD.
 */
function resetWorktreeClean(dir: string): boolean {
  try {
    execFileSync("git", ["-C", dir, "reset", "--hard", "HEAD"], {
      encoding: "utf8",
      env: builderEnv(),
    });
    execFileSync("git", ["-C", dir, "clean", "-fdx"], {
      encoding: "utf8",
      env: builderEnv(),
    });
    return gitHead(dir) !== null && gitStatusClean(dir);
  } catch {
    return false;
  }
}

/**
 * Ensure a fresh detached worktree of the bare mirror at `sha` under
 * `data/validate/<sha>/`. Re-validating the same SHA reuses the checkout
 * only after a `reset --hard` + `clean -fdx` proves it pristine; anything
 * else is deleted and checked out anew. Frontend dependencies are
 * (re)installed on every path — the reset wipes node_modules, and a
 * checkout without them would validate against the Builder's own
 * toolchain instead of the code's pinned versions.
 */
export function ensureValidateWorktree(sha: string): string {
  assertValidSha(sha);
  const dir = validateWorktreeDir(sha);
  if (existsSync(dir)) {
    if (!(gitHead(dir) === sha && resetWorktreeClean(dir))) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (!existsSync(dir)) {
    const mirror = ensureMirror();
    try {
      // Drop the pruning record of the worktree just deleted (if any) so the
      // re-add below cannot fail on a stale registration.
      try {
        execFileSync("git", ["--git-dir", mirror, "worktree", "prune"], {
          encoding: "utf8",
          env: builderEnv(),
        });
      } catch {
        // Prune is best-effort; the add below reports the real error.
      }
      execFileSync("git", ["--git-dir", mirror, "worktree", "add", "--detach", dir, sha], {
        encoding: "utf8",
        env: builderEnv(),
      });
    } catch (err) {
      throw new Error(`cannot check out ${sha} for validation: ${(err as Error).message}`);
    }
  }
  installFrontendDeps(dir);
  return dir;
}

/**
 * Install the checkout's frontend dependencies via the shared
 * content-addressed store (`lib/deps.ts`): one install per lockfile hash
 * under `data/deps/<hash>/`, symlinked in as `frontend/node_modules`.
 * Without this every frontend check resolves against the Builder's own
 * node_modules — wrong versions, missing packages (jsdom,
 * @testing-library, next itself) — and the gate validates nothing. Fail
 * closed: no deps, no validation.
 */
export function installFrontendDeps(dir: string): void {
  ensureSharedDeps(dir);
}

/**
 * Unified patch of one commit (or `baseRef...sha`), read in the clean
 * checkout. Used by the secret-scan gate: only added lines are scanned.
 */
export function readCommitPatch(sha: string, repoDir: string, baseRef?: string): string {
  assertValidSha(sha);
  const args = baseRef
    ? ["diff", `${baseRef}...${sha}`, "--", "."]
    : ["show", "--format=", "--no-ext-diff", "--unified=0", sha];
  try {
    return execFileSync("git", args, { cwd: repoDir, encoding: "utf8", env: builderEnv() });
  } catch (err) {
    throw new Error(`cannot read commit patch for ${sha}: ${(err as Error).message}`);
  }
}

/**
 * Contents of every migration file ADDED by one commit (or
 * `baseRef...sha`), read from the clean checkout at `sha`. Edits to landed
 * migrations are the diff-guard's job (protected-path violation) — this
 * gate only judges new files.
 */
export function readNewMigrationFiles(
  sha: string,
  repoDir: string,
  baseRef?: string
): NewMigrationFile[] {
  assertValidSha(sha);
  let raw: string;
  try {
    const args = baseRef
      ? ["diff", "--name-only", "--diff-filter=A", `${baseRef}...${sha}`, "--", "."]
      : ["diff-tree", "--no-commit-id", "--name-only", "--diff-filter=A", "-r", "--root", sha];
    raw = execFileSync("git", args, { cwd: repoDir, encoding: "utf8", env: builderEnv() }).trim();
  } catch (err) {
    throw new Error(`cannot list new files for ${sha}: ${(err as Error).message}`);
  }
  const files: NewMigrationFile[] = [];
  for (const line of raw.split("\n")) {
    const p = line.trim().replace(/^\.\//, "").replace(/^\/+/, "");
    if (!p.startsWith("backend/migrations/") || !p.endsWith(".sql")) continue;
    try {
      const sql = execFileSync("git", ["show", `${sha}:${p}`], {
        cwd: repoDir,
        encoding: "utf8",
        env: builderEnv(),
      });
      files.push({ path: p, sql });
    } catch (err) {
      throw new Error(`cannot read ${p} at ${sha}: ${(err as Error).message}`);
    }
  }
  return files;
}

/** Append a static gate result; fail fast (persist + return) when it fails. */
function failFastGate(
  sha: string,
  checks: CheckResult[],
  cmds: Map<string, string>,
  gate: CheckResult,
  recordRun: boolean
): ValidationResult | null {
  checks.push(gate);
  if (gate.ok) return null;
  const result: ValidationResult = { ok: false, checks, buildLog: toBuildLog(checks, cmds) };
  if (recordRun) persistValidationRun(sha, result);
  return result;
}

function toBuildLog(checks: CheckResult[], cmds: Map<string, string>): string {
  const sections = checks.map((c) => {
    const cmd = cmds.get(c.name);
    const header = cmd ? `## ${c.name} [${c.ok ? "PASS" : "FAIL"}]\n$ ${cmd}\n` : `## ${c.name} [${c.ok ? "PASS" : "FAIL"}]\n`;
    return `${header}${c.output}`;
  });
  return truncate(sections.join("\n\n"), BUILD_LOG_LIMIT);
}

function persistValidationRun(commitSha: string, result: ValidationResult): void {
  runMigrations();
  getDb()
    .prepare(
      "INSERT INTO validation_runs (commit_sha, ok, checks_json, build_log) VALUES (?, ?, ?, ?)"
    )
    .run(commitSha, result.ok ? 1 : 0, JSON.stringify(result.checks), result.buildLog);
}

/**
 * Validate one agent commit: protected paths first (fail fast — a rejected
 * diff never burns toolchain minutes), then secret-scan over added lines,
 * then migration-safety over new migration files, then the full
 * build/test toolchain in the clean checkout. Persists a
 * validation_runs row unless `recordRun: false`.
 */
export function validateCommit(sha: string, opts: ValidateOptions = {}): ValidationResult {
  assertValidSha(sha);
  runMigrations();
  const runCheck = opts.runCheck ?? defaultRunCheck;
  const recordRun = opts.recordRun !== false;
  const cmds = new Map<string, string>();
  const cwd = opts.repoDir ?? ensureValidateWorktree(sha);
  const checks: CheckResult[] = [];

  // Gate 1: protected paths + destructive-SQL scan. Fail fast.
  const diff = checkDiff(sha, { repoDir: cwd, baseRef: opts.baseRef });
  const diffOutput =
    diff.violations.length === 0
      ? "no protected paths or unsafe SQL"
      : diff.violations.map((v) => `- [${v.rule}] ${v.path ?? ""} ${v.message}`.trim()).join("\n");
  const early = failFastGate(sha, checks, cmds, { name: "diff-guard", ok: diff.ok, output: diffOutput }, recordRun);
  if (early) return early;

  // Gate 2: secret leakage in added lines (patch read from the checkout).
  let patch: string;
  try {
    patch = readCommitPatch(sha, cwd, opts.baseRef);
  } catch (err) {
    const failed = failFastGate(
      sha, checks, cmds,
      { name: "secret-scan", ok: false, output: (err as Error).message },
      recordRun
    );
    if (failed) return failed;
    throw new Error("unreachable");
  }
  const secretGate = failFastGate(sha, checks, cmds, checkSecrets(patch), recordRun);
  if (secretGate) return secretGate;

  // Gate 3: new migrations must be additive-only (explicit override excepted).
  let migrations: NewMigrationFile[];
  try {
    migrations = readNewMigrationFiles(sha, cwd, opts.baseRef);
  } catch (err) {
    const failed = failFastGate(
      sha, checks, cmds,
      { name: "migration-safety", ok: false, output: (err as Error).message },
      recordRun
    );
    if (failed) return failed;
    throw new Error("unreachable");
  }
  const migrationGate = failFastGate(sha, checks, cmds, checkMigrations(migrations), recordRun);
  if (migrationGate) return migrationGate;

  // Gate 4: full toolchain in the clean checkout.
  for (const tool of TOOLCHAIN_CHECKS) {
    cmds.set(tool.name, tool.cmd.join(" "));
    const checkCwd = tool.dir === "root" ? cwd : join(cwd, tool.dir);
    // Prefer the checkout's own toolchain (frontend/node_modules/.bin)
    // over whatever the Builder's PATH resolves — versions must match the
    // code under validation, not the Builder repo.
    const ownBin = join(checkCwd, "node_modules", ".bin");
    const checkEnv: NodeJS.ProcessEnv = {
      ...builderEnv(),
      PATH: `${ownBin}${delimiter}${builderEnv().PATH ?? ""}`,
      ...tool.env,
    };
    const res = runCheck(tool.cmd, checkCwd, checkEnv);
    const output = tool.pass && res.ok ? failWhenPassRuleMisses(tool, res.output) : res.output;
    checks.push({ name: tool.name, ok: res.ok && (!tool.pass || tool.pass(res.output)), output });
  }
  const result: ValidationResult = {
    ok: checks.every((c) => c.ok),
    checks,
    buildLog: toBuildLog(checks, cmds),
  };
  if (recordRun) persistValidationRun(sha, result);
  return result;
}

function failWhenPassRuleMisses(tool: ToolchainCheck, output: string): string {
  if (tool.pass && !tool.pass(output)) {
    return `files need formatting:\n${output}`;
  }
  return output;
}

/** Preview host for one org (mirrors lib/provision.ts appUrlFor). */
export function previewHostFor(slug: string): string {
  return `org-${slug}.localhost`;
}

/**
 * Record a validated commit as a preview version (inactive; the publish
 * task flips the active pointer). Ensures the org + preview-environment
 * rows, stores the validation result JSON, and returns the version id.
 */
export function recordVersion(input: RecordVersionInput): number {
  if (!input.slug || !input.commitSha) {
    throw new Error("recordVersion requires slug and commitSha");
  }
  assertValidSha(input.commitSha);
  runMigrations();
  const db = getDb();
  let org = db.prepare("SELECT id FROM organizations WHERE slug = ?").get(input.slug) as
    | { id: number }
    | undefined;
  if (!org) {
    org = db
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get(input.slug, input.slug) as { id: number };
  }
  let env = db
    .prepare("SELECT id FROM preview_environments WHERE organization_id = ? AND kind = 'preview'")
    .get(org.id) as { id: number } | undefined;
  if (!env) {
    env = db
      .prepare(
        "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, 'preview', ?) RETURNING id"
      )
      .get(org.id, previewHostFor(input.slug)) as { id: number };
  }
  const row = db
    .prepare(
      `INSERT INTO preview_versions (environment_id, commit_sha, artifact_digest, is_active, validation_result)
       VALUES (?, ?, ?, 0, ?) RETURNING id`
    )
    .get(
      env.id,
      input.commitSha,
      input.artifactDigest ?? null,
      JSON.stringify({ ok: input.result.ok, checks: input.result.checks })
    ) as { id: number };
  return row.id;
}

/**
 * Recorded validation outcome for one preview version, read back from the
 * `validation_result` column that `recordVersion` wrote.
 *
 * Grandfather rule (narrow): ONLY a true legacy absence — NULL or empty
 * text, i.e. rows written before `recordVersion` stored a result — fails
 * OPEN with a logged warning. A row whose column is PRESENT but
 * unparseable (corrupt JSON, wrong shape, non-boolean `ok`) is NOT
 * legacy: it means something tampered with or mangled a recorded result,
 * and failing open would let a corrupted gate pass silently. Those fail
 * CLOSED via `kind: "corrupt"`. New rows always carry `{ ok, checks }`,
 * so the absent path only ever matches genuinely old rows.
 */
export type RecordedValidation =
  | { kind: "absent" }
  | { kind: "recorded"; ok: boolean }
  | { kind: "corrupt" };

export function readRecordedValidation(versionId: number): RecordedValidation {
  runMigrations();
  const row = getDb()
    .prepare("SELECT validation_result FROM preview_versions WHERE id = ?")
    .get(versionId) as { validation_result?: string | null } | undefined;
  if (!row) throw new Error(`unknown preview version ${versionId}`);
  const raw = row.validation_result;
  if (raw === null || raw === undefined || raw === "") return { kind: "absent" };
  try {
    const parsed = JSON.parse(raw) as { ok?: unknown } | null;
    if (parsed && typeof parsed === "object" && typeof parsed.ok === "boolean") {
      return { kind: "recorded", ok: parsed.ok };
    }
  } catch {
    // Corrupt JSON: falls through to the corrupt verdict below — a
    // present-but-unreadable result is never grandfathered.
  }
  return { kind: "corrupt" };
}

/**
 * Refuse to publish or production-release a version whose RECORDED
 * validation result is not ok (closes the Phase 4.2 deferred item
 * "publishVersion not verifying validation ok"). Reads the stored result —
 * never re-runs validation, never trusts a caller-supplied flag — so an
 * agent cannot talk its way past the gate. True legacy rows (NULL/empty
 * result) fail open with a `console.warn` (see `readRecordedValidation`);
 * present-but-unreadable results fail closed. Throws carrying
 * `validation_not_ok` otherwise.
 */
export function assertVersionValidated(versionId: number): void {
  const rec = readRecordedValidation(versionId);
  if (rec.kind === "absent") {
    console.warn(
      `version ${versionId} has no recorded validation result (legacy row predates validation_result); ` +
        `allowing publish/release with a grandfather warning — re-validate before trusting this version`
    );
    return;
  }
  if (rec.kind === "corrupt") {
    throw new Error(
      `refusing to ship version ${versionId}: its recorded validation result is present but unreadable (validation_not_ok) — re-validate and record a clean passing version first`
    );
  }
  if (!rec.ok) {
    throw new Error(
      `refusing to ship version ${versionId}: its recorded validation result is not ok (validation_not_ok) — fix the failing checks and record a passing version first`
    );
  }
}
