import { performance } from "node:perf_hooks";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ensureSharedDeps, type SharedDeps } from "./deps";

/**
 * Deterministic toolchain/dependency preflight for an org worktree.
 *
 * Runs before the implement agent is spawned so a missing `node_modules`
 * (the clover-comb-grooming failure: `vitest: not found`, `tsc: not found`)
 * pauses as a structured infra failure instead of burning model time and
 * being misread as a model-fixable gate correction. Injectable seams keep
 * unit tests hermetic; a non-git fixture or a fixture without a lockfile is
 * skipped rather than triggering a real `npm install`.
 */

export const REQUIRED_FRONTEND_BINS = ["tsc", "vitest", "next"] as const;

export type PreflightStatus = "passed" | "failed" | "skipped";

export interface PreflightCheck {
  name: string;
  ok: boolean;
  status: PreflightStatus;
  output: string;
  durationMs: number;
}

export interface ToolchainPreflightResult {
  ok: boolean;
  status: PreflightStatus;
  checks: PreflightCheck[];
  /** Set only for a deterministic environment failure (not a code failure). */
  failureKind?: "infra_unavailable";
  summary: string;
  worktree: string;
  missingBins?: string[];
  deps?: SharedDeps | null;
}

export interface ToolchainPreflightOptions {
  worktree: string;
  requiredBins?: readonly string[];
  /** Injectable dependency installer (tests supply a fake). */
  ensureDeps?: (worktree: string) => SharedDeps | null;
}

const TOOLCHAIN_NOT_FOUND_PATTERNS: RegExp[] = [
  /\bENOENT\b/,
  /\bspawn\s+[^\n]+\s+ENOENT\b/i,
  /\b(?:command not found|not recognized as an internal or external command)\b/i,
  /\b(?:sh|bash|zsh|dash):\s*(?:\d+:)?\s*[^\n:]+:\s*(?:command )?not found\b/i,
  /(?:^|\n)\s*[a-z][a-z0-9._/-]*:\s*(?:command )?not found\s*(?:\n|$)/,
  /\bexit(?:ed)?(?:\s+with)?(?:\s+(?:status|code))?\s+127\b/i,
  /\bstatus\s+127\b/i,
];

/** True when a tool command itself was unavailable (missing binary/module runner). */
export function classifyToolchainFailure(output: string): boolean {
  if (!output) return false;
  return TOOLCHAIN_NOT_FOUND_PATTERNS.some((re) => re.test(output));
}

function hasLocalBin(frontend: string, name: string): boolean {
  const binDir = join(frontend, "node_modules", ".bin");
  for (const candidate of [name, `${name}.cmd`, `${name}.exe`, `${name}.ps1`]) {
    if (existsSync(join(binDir, candidate))) return true;
  }
  return false;
}

function elapsedMs(start: number): number {
  return Math.max(0, Math.round(performance.now() - start));
}

/**
 * Verify that the worktree has a usable frontend dependency tree and the
 * local toolchain binaries needed by validation. Returns `skipped` (ok) when
 * there is no linked worktree / frontend package / lockfile, so fixture
 * tests never invoke npm while real generated orgs fail closed.
 */
export function runToolchainPreflight(
  opts: ToolchainPreflightOptions
): ToolchainPreflightResult {
  const started = performance.now();
  const worktree = opts.worktree;
  const required = opts.requiredBins ?? REQUIRED_FRONTEND_BINS;
  const checks: PreflightCheck[] = [];
  const skip = (output: string): ToolchainPreflightResult => {
    checks.push({
      name: "toolchain-preflight",
      ok: true,
      status: "skipped",
      output,
      durationMs: elapsedMs(started),
    });
    return {
      ok: true,
      status: "skipped",
      checks,
      summary: output,
      worktree,
    };
  };

  if (!existsSync(worktree) || !existsSync(join(worktree, ".git"))) {
    return skip("worktree is absent or not a linked git checkout; preflight skipped");
  }
  const frontend = join(worktree, "frontend");
  if (!existsSync(join(frontend, "package.json"))) {
    return skip("no frontend/package.json in this worktree; preflight skipped");
  }
  const lockfile = existsSync(join(frontend, "package-lock.json"))
    ? "package-lock.json"
    : existsSync(join(frontend, "npm-shrinkwrap.json"))
      ? "npm-shrinkwrap.json"
      : null;

  const missingBefore = required.filter((name) => !hasLocalBin(frontend, name));
  if (lockfile === null) {
    if (missingBefore.length === 0) {
      checks.push({
        name: "frontend-toolchain",
        ok: true,
        status: "passed",
        output: `local bins present without a lockfile: ${required.join(", ")}`,
        durationMs: elapsedMs(started),
      });
      return {
        ok: true,
        status: "passed",
        checks,
        summary: "local frontend bin present (no lockfile to provision)",
        worktree,
      };
    }
    return skip(
      `no frontend lockfile and missing local bin(s) ${missingBefore.join(", ")}; dependency provisioning skipped`
    );
  }

  const depsStarted = performance.now();
  let deps: SharedDeps | null = null;
  if (missingBefore.length > 0) {
    try {
      const ensureDeps = opts.ensureDeps ?? ensureSharedDeps;
      deps = ensureDeps(worktree);
      if (!deps) {
        const output = `dependency provisioning returned no install for ${lockfile}`;
        checks.push({
          name: "frontend-deps",
          ok: false,
          status: "failed",
          output,
          durationMs: elapsedMs(depsStarted),
        });
        return {
          ok: false,
          status: "failed",
          checks,
          failureKind: "infra_unavailable",
          summary: output,
          worktree,
        };
      }
    } catch (err) {
      const output = `frontend dependency provisioning failed: ${
        err instanceof Error ? err.message : String(err)
      }`;
      checks.push({
        name: "frontend-deps",
        ok: false,
        status: "failed",
        output,
        durationMs: elapsedMs(depsStarted),
      });
      return {
        ok: false,
        status: "failed",
        checks,
        failureKind: "infra_unavailable",
        summary: output,
        worktree,
      };
    }
  }
  const missingAfter = required.filter((name) => !hasLocalBin(frontend, name));
  const depsOutput =
    missingBefore.length === 0
      ? `local bins already present (${lockfile})`
      : deps
        ? `provisioned shared deps ${deps.hash}${deps.hit ? " (cache hit)" : ""} from ${lockfile}`
        : `local bins present (${lockfile})`;
  checks.push({
    name: "frontend-deps",
    ok: missingAfter.length === 0,
    status: missingAfter.length === 0 ? "passed" : "failed",
    output:
      missingAfter.length === 0
        ? depsOutput
        : `${depsOutput}; missing local bin(s): ${missingAfter.join(", ")}`,
    durationMs: elapsedMs(depsStarted),
  });

  if (missingAfter.length > 0) {
    const output = `missing required frontend toolchain bin(s): ${missingAfter.join(", ")}`;
    return {
      ok: false,
      status: "failed",
      checks,
      failureKind: "infra_unavailable",
      summary: output,
      worktree,
      missingBins: missingAfter,
      deps,
    };
  }
  return {
    ok: true,
    status: "passed",
    checks,
    summary: `${required.join(", ")} available in frontend/node_modules/.bin (${lockfile})`,
    worktree,
    deps,
  };
}
