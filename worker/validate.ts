import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join, delimiter } from "node:path";
import { getDb, runMigrations } from "../lib/db";
import { checkDiff, assertValidSha } from "../lib/diffguard";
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
 * Install the checkout's frontend dependencies (`npm ci` off the
 * committed lockfile). Without this every frontend check resolves
 * against the Builder's own node_modules — wrong versions, missing
 * packages (jsdom, @testing-library, next itself) — and the gate
 * validates nothing. Fail closed: no deps, no validation.
 */
export function installFrontendDeps(dir: string): void {
  const frontend = join(dir, "frontend");
  if (!existsSync(join(frontend, "package.json"))) return;
  const lockfile = existsSync(join(frontend, "package-lock.json")) || existsSync(join(frontend, "npm-shrinkwrap.json"));
  // NOTE: run with cwd=frontend, not `npm --prefix`. With --prefix npm
  // resolves the project root from the caller cwd and installs a partial
  // tree (43 packages, no .bin) instead of the lockfile's 340.
  const args = lockfile
    ? ["ci", "--no-audit", "--no-fund"]
    : ["install", "--no-audit", "--no-fund"];
  try {
    // NOTE: builderEnv pins NODE_ENV=production for hermetic checks, but
    // npm treats that as "omit devDependencies" — the exact packages the
    // checks need (vitest, jsdom, @types/*). Install as development.
    execFileSync("npm", args, {
      cwd: frontend,
      encoding: "utf8",
      env: { ...builderEnv(), NODE_ENV: "development" },
      timeout: 10 * 60_000,
    });
  } catch (err) {
    throw new Error(
      `cannot install frontend dependencies for validation: ${(err as Error).message}`
    );
  }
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
 * Validate one agent commit: diff guard first (fail fast — a rejected diff
 * never burns toolchain minutes), then the full build/test toolchain in
 * the clean checkout. Persists a validation_runs row unless
 * `recordRun: false`.
 */
export function validateCommit(sha: string, opts: ValidateOptions = {}): ValidationResult {
  assertValidSha(sha);
  runMigrations();
  const runCheck = opts.runCheck ?? defaultRunCheck;
  const cmds = new Map<string, string>();
  const cwd = opts.repoDir ?? ensureValidateWorktree(sha);

  // Gate 1: protected paths + destructive-SQL scan. Fail fast.
  const diff = checkDiff(sha, { repoDir: cwd, baseRef: opts.baseRef });
  const diffOutput =
    diff.violations.length === 0
      ? "no protected paths or unsafe SQL"
      : diff.violations.map((v) => `- [${v.rule}] ${v.path ?? ""} ${v.message}`.trim()).join("\n");
  const checks: CheckResult[] = [{ name: "diff-guard", ok: diff.ok, output: diffOutput }];
  if (!diff.ok) {
    const result: ValidationResult = { ok: false, checks, buildLog: toBuildLog(checks, cmds) };
    if (opts.recordRun !== false) persistValidationRun(sha, result);
    return result;
  }

  // Gate 2: full toolchain in the clean checkout.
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
  if (opts.recordRun !== false) persistValidationRun(sha, result);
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
