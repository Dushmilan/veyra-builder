import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join, delimiter } from "node:path";
import { performance } from "node:perf_hooks";
import { getDb, runMigrations } from "../lib/db";
import { ensureSharedDeps } from "../lib/deps";
import {
  checkDiff,
  checkMigrationSafety,
  scanPatchForSecrets,
  assertValidSha,
} from "../lib/diffguard";
import { dataDir, ensureMirror } from "../lib/git";
import { validateAppSpec } from "../lib/app-spec";
import { classifyToolchainFailure } from "../lib/toolchain-preflight";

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
   * Wall-clock duration of this check in milliseconds. Optional for
   * backward compatibility with historical `validation_result` /
   * `validation_runs` rows that predate timing telemetry.
   */
  durationMs?: number;
  /**
   * True when the check was deterministically not applicable to the
   * diff (e.g. backend Go checks on a frontend-only change). A skipped
   * check is recorded explicitly and never silently omitted.
   */
  skipped?: boolean;
  /** Machine-readable outcome; optional for legacy rows. */
  status?: "passed" | "failed" | "skipped";
  /** Structured classification for deterministic environment failures. */
  category?: "infra_unavailable";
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
  /**
   * Machine-readable failure class when `ok` is false. `infra_unavailable`
   * means the Builder toolchain could not run the checks (missing binary or
   * dependency tree) and must pause rather than trigger a model correction.
   */
  failureKind?: "infra_unavailable" | "validation_failed";
}

export interface RunCheckResult {
  ok: boolean;
  output: string;
}

/** Runs one toolchain command in `cwd`; injectable so tests skip the toolchain. */
export type RunCheck = (
  cmd: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv
) => RunCheckResult | Promise<RunCheckResult>;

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

function formatFailure(err: unknown, stdout?: unknown, stderr?: unknown): string {
  const e = err as { stdout?: unknown; stderr?: unknown; message?: string };
  const out = [stdout?.toString() ?? e.stdout?.toString() ?? "", stderr?.toString() ?? e.stderr?.toString() ?? ""]
    .join("\n")
    .trim();
  return truncate(out || e?.message || "command failed", PER_CHECK_OUTPUT_LIMIT);
}

/**
 * Default toolchain runner: async `execFile` (never blocks the event loop),
 * fail closed on any error. Injectable tests may supply a sync or async
 * `RunCheck`; production validation uses this async runner via the bounded
 * parallel scheduler.
 */
export function defaultRunCheck(
  cmd: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv
): Promise<RunCheckResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd[0] as string,
        cmd.slice(1),
        {
          cwd,
          encoding: "utf8",
          timeout: 10 * 60_000,
          env: { ...builderEnv(), ...env },
          maxBuffer: 16 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          if (!err) {
            resolve({ ok: true, output: truncate(String(stdout ?? "").trim(), PER_CHECK_OUTPUT_LIMIT) });
          } else {
            resolve({ ok: false, output: formatFailure(err, stdout, stderr) });
          }
        }
      );
    } catch (err) {
      resolve({ ok: false, output: formatFailure(err) });
    }
  });
}

/**
 * Async bounded-parallelism runner used by the synchronous `validateCommit`
 * API. `validateCommit` must stay synchronous for existing pipeline
 * callers, so it runs this helper in a short-lived Node child process
 * (spawnSync waits for the helper while the helper's own event loop runs
 * independent `execFile` checks concurrently). Keeping the scheduler here
 * avoids blocking Node's event loop inside the helper on one check.
 */
const ASYNC_CHECK_RUNNER = [
  'const { execFile } = require("node:child_process");',
  'let raw = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { raw += chunk; });',
  'process.stdin.on("end", async () => {',
  "  try {",
  "    const payload = JSON.parse(raw || '{}');",
  "    const phases = [];",
  "    for (const phase of payload.phases || []) {",
  "      phases.push(await runPool(phase.jobs || [], phase.maxConcurrency || 1));",
  "    }",
  "    process.stdout.write(JSON.stringify({ ok: true, phases }));",
  "  } catch (err) {",
  "    process.stdout.write(JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }));",
  "  }",
  "});",
  "function runOne(job) {",
  "  return new Promise((resolve) => {",
  "    const started = process.hrtime.bigint();",
  "    const finish = (ok, output) => {",
  "      const ms = Number(process.hrtime.bigint() - started) / 1e6;",
  "      resolve({ ok, output, durationMs: Math.max(0, Math.round(ms)) });",
  "    };",
  "    try {",
  "      execFile(",
  "        job.cmd[0],",
  "        job.cmd.slice(1),",
  "        { cwd: job.cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: job.timeoutMs || 600000, env: job.env },",
  "        (err, stdout, stderr) => {",
  "          if (!err) {",
  "            finish(true, String(stdout || '').trim());",
  "          } else {",
  "            const out = [String(stdout || ''), String(stderr || '')].join('\\n').trim();",
  "            finish(false, out || (err && err.message) || 'command failed');",
  "          }",
  "        }",
  "      );",
  "    } catch (err) {",
  "      finish(false, (err && err.message) || 'command failed');",
  "    }",
  "  });",
  "}",
  "async function runPool(jobs, maxConcurrency) {",
  "  const results = new Array(jobs.length);",
  "  let next = 0;",
  "  const width = Math.max(1, Math.min(maxConcurrency || 1, jobs.length || 1));",
  "  async function worker() {",
  "    while (next < jobs.length) {",
  "      const i = next++;",
  "      results[i] = await runOne(jobs[i]);",
  "    }",
  "  }",
  "  const workers = [];",
  "  for (let i = 0; i < width; i++) workers.push(worker());",
  "  await Promise.all(workers);",
  "  return results;",
  "}",
].join("\n");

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
  /**
   * Scheduling phase. All "checks" run concurrently (bounded) because
   * they are read-only/unit checks with independent caches (Go build
   * cache is concurrency-safe; tsc/vitest do not share mutating output).
   * "build" runs alone after every other selected check has finished:
   * `next build` writes `.next/` and generated files that must not race
   * with tsc/vitest. Within a phase, results are still reported in the
   * canonical TOOLCHAIN_CHECKS order below.
   */
  phase: "checks" | "build";
}

const TOOLCHAIN_CHECKS: ToolchainCheck[] = [
  {
    name: "gofumpt",
    cmd: ["gofumpt", "-l", "."],
    dir: "root",
    pass: (output) => output.trim() === "",
    phase: "checks",
  },
  { name: "golangci-lint", cmd: ["golangci-lint", "run", "./..."], dir: "backend", phase: "checks" },
  { name: "go test", cmd: ["go", "test", "./..."], dir: "backend", phase: "checks" },
  { name: "tsc --noEmit", cmd: ["tsc", "--noEmit"], dir: "frontend", phase: "checks" },
  // Unit suite only: frontend/e2e holds Playwright specs (no browsers in
  // the clean checkout), so collect them would fail the gate spuriously.
  {
    name: "vitest run",
    cmd: ["vitest", "run", "--exclude", "**/e2e/**"],
    dir: "frontend",
    env: { NODE_ENV: "test" },
    phase: "checks",
  },
  { name: "next build", cmd: ["next", "build"], dir: "frontend", phase: "build" },
];

/** Bounded global concurrency for the independent "checks" phase. */
const CHECKS_PHASE_CONCURRENCY = 3;

const TOOLCHAIN_PHASES: { id: ToolchainCheck["phase"]; maxConcurrency: number }[] = [
  { id: "checks", maxConcurrency: CHECKS_PHASE_CONCURRENCY },
  { id: "build", maxConcurrency: 1 },
];

const BACKEND_GO_CHECK_NAMES: ReadonlySet<string> = new Set([
  "gofumpt",
  "golangci-lint",
  "go test",
]);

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
 * Gate 4 (pure): committed `app-spec/app.json` must be valid App Spec v1
 * JSON. Absent files are represented by the caller as an explicit skipped
 * check (no spec yet / legacy commit); malformed JSON or schema errors
 * fail closed with the validator's first error paths.
 */
export function checkAppSpec(rawJson: string): CheckResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return {
      name: "app-spec",
      ok: false,
      output: `invalid app-spec/app.json: not valid JSON: ${(err as Error).message}`,
      status: "failed",
    };
  }
  const validated = validateAppSpec(parsed);
  if (validated.ok) {
    return {
      name: "app-spec",
      ok: true,
      output: "app-spec/app.json is valid App Spec v1",
      status: "passed",
    };
  }
  const errors = validated.errors
    .slice(0, 20)
    .map((e) => `- ${e.path || "$"}: ${e.message}`)
    .join("\n");
  return {
    name: "app-spec",
    ok: false,
    output: `invalid app-spec/app.json:\n${errors}`,
    status: "failed",
  };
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

/**
 * Read one file exactly as committed at `sha` from the validation
 * checkout. Returns null when the file does not exist in that commit.
 */
export function readFileAtCommit(sha: string, path: string, repoDir: string): string | null {
  assertValidSha(sha);
  try {
    return execFileSync("git", ["show", `${sha}:${path}`], {
      cwd: repoDir,
      encoding: "utf8",
      env: builderEnv(),
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function normalizeRepoPath(raw: string): string {
  return raw.trim().replace(/^\.\//, "").replace(/^\/+/, "");
}

/** True when a changed path can affect the backend Go module/toolchain. */
function isBackendGoRelevantPath(raw: string): boolean {
  const p = normalizeRepoPath(raw);
  if (p.length === 0) return false;
  if (p === "app-spec" || p.startsWith("app-spec/")) return false;
  if (p.endsWith(".go")) return true;
  if (p === "backend" || p.startsWith("backend/")) return true;
  if (p === "cmd" || p.startsWith("cmd/")) return true;
  // Root or nested Go module/workspace metadata (e.g. backend/go.mod).
  const base = p.slice(p.lastIndexOf("/") + 1);
  return base === "go.mod" || base === "go.sum" || base === "go.work" || base === "go.work.sum";
}

/**
 * Pure check-selection predicate: backend Go checks are required when the
 * diff touches any Go file, Go module/workspace metadata, `backend/`, or
 * `cmd/`. A frontend-only diff (or docs/config-only diff) is provably
 * backend-unaffected, so those three checks are recorded as skipped.
 */
export function needsBackendGoChecks(changedPaths: string[]): boolean {
  return changedPaths.some(isBackendGoRelevantPath);
}

/**
 * Paths changed by one commit (or `baseRef...sha`), matching the diff
 * range used by `checkDiff`, `readCommitPatch`, and
 * `readNewMigrationFiles`.
 */
function readChangedPaths(sha: string, repoDir: string, baseRef?: string): string[] {
  assertValidSha(sha);
  // --no-renames lists both sides of a rename/move, so moving or deleting
  // a backend Go file can never be mistaken for a frontend-only diff.
  const args = baseRef
    ? ["diff", "--name-only", "--no-renames", `${baseRef}...${sha}`, "--", "."]
    : ["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "--root", sha];
  try {
    const raw = execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: builderEnv(),
    }).trim();
    if (raw.length === 0) return [];
    return raw
      .split("\n")
      .map(normalizeRepoPath)
      .filter((p) => p.length > 0);
  } catch (err) {
    throw new Error(`cannot list changed paths for ${sha}: ${(err as Error).message}`);
  }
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
  const result: ValidationResult = {
    ok: false,
    checks,
    buildLog: toBuildLog(checks, cmds),
    failureKind: "validation_failed",
  };
  if (recordRun) persistValidationRun(sha, result);
  return result;
}

function toBuildLog(checks: CheckResult[], cmds: Map<string, string>): string {
  const sections = checks.map((c) => {
    const cmd = cmds.get(c.name);
    const skipped = c.skipped === true || c.status === "skipped";
    const label = skipped ? "SKIP" : c.ok ? "PASS" : "FAIL";
    const duration =
      typeof c.durationMs === "number" && Number.isFinite(c.durationMs) && !skipped
        ? ` (${Math.max(0, Math.round(c.durationMs))}ms)`
        : "";
    const header = cmd
      ? `## ${c.name} [${label}]${duration}\n$ ${cmd}\n`
      : `## ${c.name} [${label}]${duration}\n`;
    return `${header}${c.output}`;
  });
  return truncate(sections.join("\n\n"), BUILD_LOG_LIMIT);
}

interface PreparedToolCheck {
  tool: ToolchainCheck;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

function prepareToolCheck(tool: ToolchainCheck, root: string): PreparedToolCheck {
  const checkCwd = tool.dir === "root" ? root : join(root, tool.dir);
  // Prefer the checkout's own toolchain (frontend/node_modules/.bin)
  // over whatever the Builder's PATH resolves — versions must match the
  // code under validation, not the Builder repo.
  const ownBin = join(checkCwd, "node_modules", ".bin");
  const checkEnv: NodeJS.ProcessEnv = {
    ...builderEnv(),
    PATH: `${ownBin}${delimiter}${builderEnv().PATH ?? ""}`,
    ...tool.env,
  };
  return { tool, cwd: checkCwd, env: checkEnv };
}

function elapsedMs(start: number): number {
  return Math.max(0, Math.round(performance.now() - start));
}

function buildCheckResult(
  tool: ToolchainCheck,
  res: RunCheckResult,
  durationMs: number
): CheckResult {
  const output = tool.pass && res.ok ? failWhenPassRuleMisses(tool, res.output) : res.output;
  const ok = res.ok && (!tool.pass || tool.pass(res.output));
  const infraUnavailable = !ok && classifyToolchainFailure(output);
  return {
    name: tool.name,
    ok,
    output,
    durationMs: Math.max(0, Math.round(durationMs)),
    status: ok ? "passed" : "failed",
    ...(infraUnavailable ? { category: "infra_unavailable" as const } : {}),
  };
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function settleAsyncPhase(
  jobs: PreparedToolCheck[],
  firstIndex: number,
  firstPromise: Promise<RunCheckResult>,
  firstStarted: number,
  results: CheckResult[],
  maxConcurrency: number,
  runCheck: RunCheck
): Promise<CheckResult[]> {
  return new Promise((resolve, reject) => {
    let remaining = jobs.length - firstIndex;
    let active = 1;
    let next = firstIndex + 1;
    let done = false;

    const fail = (err: unknown): void => {
      if (done) return;
      done = true;
      reject(err);
    };

    const complete = (index: number, res: RunCheckResult, started: number): void => {
      if (done) return;
      const job = jobs[index] as PreparedToolCheck;
      results[index] = buildCheckResult(job.tool, res, performance.now() - started);
      remaining -= 1;
      pump();
      if (!done && remaining === 0 && active === 0) {
        done = true;
        resolve(results);
      }
    };

    const launch = (index: number): void => {
      const job = jobs[index] as PreparedToolCheck;
      const started = performance.now();
      let ret: RunCheckResult | Promise<RunCheckResult>;
      try {
        ret = runCheck(job.tool.cmd, job.cwd, job.env);
      } catch (err) {
        fail(err);
        return;
      }
      if (isPromiseLike(ret)) {
        active += 1;
        ret.then(
          (res) => {
            active -= 1;
            complete(index, res, started);
          },
          (err) => fail(err)
        );
      } else {
        results[index] = buildCheckResult(job.tool, ret, performance.now() - started);
        remaining -= 1;
      }
    };

    function pump(): void {
      while (!done && active < maxConcurrency && next < jobs.length) {
        const index = next;
        next += 1;
        launch(index);
      }
    }

    firstPromise.then(
      (res) => {
        active -= 1;
        complete(firstIndex, res, firstStarted);
      },
      (err) => fail(err)
    );
    pump();
    if (!done && remaining === 0 && active === 0) {
      done = true;
      resolve(results);
    }
  });
}

function runPhaseInjected(
  jobs: PreparedToolCheck[],
  maxConcurrency: number,
  runCheck: RunCheck
): CheckResult[] | Promise<CheckResult[]> {
  const results: CheckResult[] = new Array(jobs.length);
  let pos = 0;
  while (pos < jobs.length) {
    const job = jobs[pos] as PreparedToolCheck;
    const started = performance.now();
    const ret = runCheck(job.tool.cmd, job.cwd, job.env);
    if (isPromiseLike(ret)) {
      return settleAsyncPhase(jobs, pos, ret, started, results, maxConcurrency, runCheck);
    }
    results[pos] = buildCheckResult(job.tool, ret, performance.now() - started);
    pos += 1;
  }
  return results;
}

function runPhasesInjected(
  phases: { maxConcurrency: number; jobs: PreparedToolCheck[] }[],
  runCheck: RunCheck
): CheckResult[][] | Promise<CheckResult[][]> {
  const allPhases: CheckResult[][] = [];
  let index = 0;
  function runNext(): CheckResult[][] | Promise<CheckResult[][]> {
    while (index < phases.length) {
      const phase = phases[index] as { maxConcurrency: number; jobs: PreparedToolCheck[] };
      index += 1;
      const outcome = runPhaseInjected(phase.jobs, phase.maxConcurrency, runCheck);
      if (isPromiseLike(outcome)) {
        return outcome.then((phaseResults) => {
          allPhases.push(phaseResults);
          return runNext();
        });
      }
      allPhases.push(outcome);
    }
    return allPhases;
  }
  return runNext();
}

interface WorkerCheckResult {
  ok?: unknown;
  output?: unknown;
  durationMs?: unknown;
}

function runDefaultPhasesSync(
  phases: { maxConcurrency: number; jobs: PreparedToolCheck[] }[]
): CheckResult[][] {
  const payload = {
    phases: phases.map((phase) => ({
      maxConcurrency: phase.maxConcurrency,
      jobs: phase.jobs.map((job) => ({
        cmd: job.tool.cmd,
        cwd: job.cwd,
        env: job.env,
        timeoutMs: 10 * 60_000,
      })),
    })),
  };
  const child = spawnSync(process.execPath, ["-e", ASYNC_CHECK_RUNNER], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: builderEnv(),
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30 * 60_000,
  });
  if (child.error) {
    throw new Error(`validation toolchain runner failed: ${child.error.message}`);
  }
  if (child.status !== 0) {
    throw new Error(
      `validation toolchain runner exited ${String(child.status)}: ${String(child.stderr ?? "").trim() || "no stderr"}`
    );
  }
  let parsed: { ok?: unknown; error?: unknown; phases?: unknown };
  try {
    parsed = JSON.parse(child.stdout || "{}") as typeof parsed;
  } catch (err) {
    throw new Error(`validation toolchain runner returned invalid JSON: ${(err as Error).message}`);
  }
  if (!parsed.ok) {
    throw new Error(`validation toolchain runner error: ${String(parsed.error ?? "unknown")}`);
  }
  const phaseRows = Array.isArray(parsed.phases) ? (parsed.phases as unknown[]) : [];
  return phases.map((phase, phaseIndex) => {
    const rows = Array.isArray(phaseRows[phaseIndex])
      ? (phaseRows[phaseIndex] as WorkerCheckResult[])
      : [];
    return phase.jobs.map((job, jobIndex) => {
      const row = rows[jobIndex];
      if (!row || typeof row.ok !== "boolean") {
        return buildCheckResult(job.tool, { ok: false, output: "check did not report a result" }, 0);
      }
      const res: RunCheckResult = {
        ok: row.ok,
        output: truncate(String(row.output ?? "").trim(), PER_CHECK_OUTPUT_LIMIT),
      };
      const duration =
        typeof row.durationMs === "number" && Number.isFinite(row.durationMs) ? row.durationMs : 0;
      return buildCheckResult(job.tool, res, duration);
    });
  });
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
 * then migration-safety over new migration files, then App Spec v1 shape
 * when `app-spec/app.json` exists, then the affected build/test toolchain
 * in the clean checkout. Persists a validation_runs row unless
 * `recordRun: false`.
 *
 * Backend Go checks are skipped with an explicit recorded `skipped`
 * result only when the commit diff (or `baseRef...sha` range) provably
 * touches no Go-relevant path; protected-path, secret, migration, and
 * frontend/build gates always still run.
 */
export function validateCommit(
  sha: string,
  opts: ValidateOptions & {
    runCheck: (
      cmd: string[],
      cwd: string,
      env?: NodeJS.ProcessEnv
    ) => Promise<RunCheckResult>;
  }
): Promise<ValidationResult>;
export function validateCommit(sha: string, opts?: ValidateOptions): ValidationResult;
export function validateCommit(
  sha: string,
  opts: ValidateOptions = {}
): ValidationResult | Promise<ValidationResult> {
  assertValidSha(sha);
  runMigrations();
  const runCheck = opts.runCheck;
  const recordRun = opts.recordRun !== false;
  const cmds = new Map<string, string>();
  let cwd: string;
  try {
    cwd = opts.repoDir ?? ensureValidateWorktree(sha);
  } catch (err) {
    const output = `validation checkout unavailable: ${
      err instanceof Error ? err.message : String(err)
    }`;
    const failed: ValidationResult = {
      ok: false,
      checks: [
        {
          name: "validate-checkout",
          ok: false,
          output,
          durationMs: 0,
          status: "failed",
          category: "infra_unavailable",
        },
      ],
      buildLog: output,
      failureKind: "infra_unavailable",
    };
    if (recordRun) persistValidationRun(sha, failed);
    return failed;
  }
  const checks: CheckResult[] = [];

  // Gate 1: protected paths + destructive-SQL scan. Fail fast.
  const diffStarted = performance.now();
  const diff = checkDiff(sha, { repoDir: cwd, baseRef: opts.baseRef });
  const diffOutput =
    diff.violations.length === 0
      ? "no protected paths or unsafe SQL"
      : diff.violations.map((v) => `- [${v.rule}] ${v.path ?? ""} ${v.message}`.trim()).join("\n");
  const early = failFastGate(
    sha,
    checks,
    cmds,
    {
      name: "diff-guard",
      ok: diff.ok,
      output: diffOutput,
      durationMs: elapsedMs(diffStarted),
      status: diff.ok ? "passed" : "failed",
    },
    recordRun
  );
  if (early) return early;

  // Gate 2: secret leakage in added lines (patch read from the checkout).
  const secretStarted = performance.now();
  let patch: string;
  try {
    patch = readCommitPatch(sha, cwd, opts.baseRef);
  } catch (err) {
    const failed = failFastGate(
      sha, checks, cmds,
      {
        name: "secret-scan",
        ok: false,
        output: (err as Error).message,
        durationMs: elapsedMs(secretStarted),
        status: "failed",
      },
      recordRun
    );
    if (failed) return failed;
    throw new Error("unreachable");
  }
  const secretResult = checkSecrets(patch);
  const secretGate = failFastGate(
    sha,
    checks,
    cmds,
    {
      ...secretResult,
      durationMs: elapsedMs(secretStarted),
      status: secretResult.ok ? "passed" : "failed",
    },
    recordRun
  );
  if (secretGate) return secretGate;

  // Gate 3: new migrations must be additive-only (explicit override excepted).
  const migrationStarted = performance.now();
  let migrations: NewMigrationFile[];
  try {
    migrations = readNewMigrationFiles(sha, cwd, opts.baseRef);
  } catch (err) {
    const failed = failFastGate(
      sha, checks, cmds,
      {
        name: "migration-safety",
        ok: false,
        output: (err as Error).message,
        durationMs: elapsedMs(migrationStarted),
        status: "failed",
      },
      recordRun
    );
    if (failed) return failed;
    throw new Error("unreachable");
  }
  const migrationResult = checkMigrations(migrations);
  const migrationGate = failFastGate(
    sha,
    checks,
    cmds,
    {
      ...migrationResult,
      durationMs: elapsedMs(migrationStarted),
      status: migrationResult.ok ? "passed" : "failed",
    },
    recordRun
  );
  if (migrationGate) return migrationGate;

  // Gate 4: committed App Spec v1 (app-spec/app.json). Absent is an
  // explicit skipped check; present-but-invalid fails closed before the
  // toolchain burns time. Runs for every diff, frontend-only included.
  const specStarted = performance.now();
  const specRaw = readFileAtCommit(sha, "app-spec/app.json", cwd);
  const appSpecResult: CheckResult =
    specRaw === null
      ? {
          name: "app-spec",
          ok: true,
          output: "no app-spec/app.json in this commit (nothing to validate)",
          durationMs: elapsedMs(specStarted),
          status: "passed",
        }
      : {
          ...checkAppSpec(specRaw),
          durationMs: elapsedMs(specStarted),
        };
  const appSpecGate = failFastGate(sha, checks, cmds, appSpecResult, recordRun);
  if (appSpecGate) return appSpecGate;

  // Gate 5: affected toolchain checks in the clean checkout.
  let changedPaths: string[] | null;
  try {
    changedPaths = readChangedPaths(sha, cwd, opts.baseRef);
  } catch {
    // Fail conservatively: if changed paths cannot be resolved, run every
    // check rather than skipping any affected gate.
    changedPaths = null;
  }
  const skipBackendGo =
    changedPaths !== null && !needsBackendGoChecks(changedPaths);
  const skippedByName = new Map<string, CheckResult>();
  const selectedJobs: PreparedToolCheck[] = [];
  for (const tool of TOOLCHAIN_CHECKS) {
    cmds.set(tool.name, tool.cmd.join(" "));
    if (skipBackendGo && BACKEND_GO_CHECK_NAMES.has(tool.name)) {
      skippedByName.set(tool.name, {
        name: tool.name,
        ok: true,
        output: "skipped: no backend or Go paths changed in this diff",
        durationMs: 0,
        skipped: true,
        status: "skipped",
      });
      continue;
    }
    selectedJobs.push(prepareToolCheck(tool, cwd));
  }

  const preparedPhases = TOOLCHAIN_PHASES.map((phase) => ({
    maxConcurrency: phase.maxConcurrency,
    jobs: selectedJobs.filter((job) => job.tool.phase === phase.id),
  })).filter((phase) => phase.jobs.length > 0);

  const finish = (phaseResults: CheckResult[][]): ValidationResult => {
    const resultByName = new Map<string, CheckResult>();
    for (const phase of phaseResults) {
      for (const check of phase) resultByName.set(check.name, check);
    }
    for (const tool of TOOLCHAIN_CHECKS) {
      const skipped = skippedByName.get(tool.name);
      if (skipped) {
        checks.push(skipped);
        continue;
      }
      const ran = resultByName.get(tool.name);
      if (ran) {
        checks.push(ran);
        continue;
      }
      checks.push({
        name: tool.name,
        ok: false,
        output: "check did not run",
        durationMs: 0,
        status: "failed",
      });
    }
    const failedChecks = checks.filter((c) => !c.ok);
    const infraUnavailable =
      failedChecks.length > 0 &&
      failedChecks.some(
        (c) => c.category === "infra_unavailable" || classifyToolchainFailure(c.output)
      );
    const result: ValidationResult = {
      ok: checks.every((c) => c.ok),
      checks,
      buildLog: toBuildLog(checks, cmds),
      ...(failedChecks.length > 0
        ? { failureKind: infraUnavailable ? "infra_unavailable" : "validation_failed" }
        : {}),
    };
    if (recordRun) persistValidationRun(sha, result);
    return result;
  };

  if (!runCheck) {
    let phaseResults: CheckResult[][];
    try {
      phaseResults = runDefaultPhasesSync(preparedPhases);
    } catch (err) {
      const message = (err as Error).message;
      phaseResults = preparedPhases.map((phase) =>
        phase.jobs.map((job) => ({
          name: job.tool.name,
          ok: false,
          output: `validation toolchain runner failed: ${message}`,
          durationMs: 0,
          status: "failed" as const,
          category: "infra_unavailable" as const,
        }))
      );
    }
    return finish(phaseResults);
  }

  const outcome = runPhasesInjected(preparedPhases, runCheck);
  if (isPromiseLike(outcome)) {
    return outcome.then((phaseResults) => finish(phaseResults));
  }
  return finish(outcome);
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
  const validationPayload: Record<string, unknown> = {
    ok: input.result.ok,
    checks: input.result.checks,
    ...(input.result.failureKind ? { failureKind: input.result.failureKind } : {}),
  };
  const row = db
    .prepare(
      `INSERT INTO preview_versions (environment_id, commit_sha, artifact_digest, is_active, validation_result)
       VALUES (?, ?, ?, 0, ?) RETURNING id`
    )
    .get(
      env.id,
      input.commitSha,
      input.artifactDigest ?? null,
      JSON.stringify(validationPayload)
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
