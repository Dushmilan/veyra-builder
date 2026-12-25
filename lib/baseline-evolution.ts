import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isProtectedInvariantPath } from "./architecture-policy";
import { sourceRef } from "./git";
import {
  latestBaselineLineage,
  recordBaselineLineage,
  type BaselineLineage,
} from "./architecture-decisions-store";

/**
 * Explicit, controlled integration of future baseline improvements into an
 * organization's worktree. The shared baseline is never modified in place:
 * an upgrade is a reviewable merge into the org branch, after which gates,
 * acceptance checks and architecture validation must pass before an operator
 * commits and records baseline lineage.
 */

export type BaselineUpgradeStatus =
  | "up_to_date"
  | "upgrade_available"
  | "merged_pending_commit"
  | "conflict"
  | "invalid_worktree"
  | "dirty_worktree"
  | "target_unreachable"
  | "failed";

export interface BaselineUpgradePlan {
  ok: boolean;
  status: BaselineUpgradeStatus;
  worktree: string;
  targetCommit: string;
  currentHead?: string;
  mergeBase?: string;
  changedPaths?: string[];
  protectedPathChanges?: string[];
  message?: string;
}

function git(worktree: string, args: string[]): string {
  return execFileSync("git", ["-C", worktree, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function gitTry(worktree: string, args: string[]): { ok: boolean; output: string } {
  try {
    return { ok: true, output: git(worktree, args) };
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const output = [e.stdout, e.stderr, e.message]
      .filter(Boolean)
      .map((part) => String(part))
      .join("\n")
      .trim();
    return { ok: false, output };
  }
}

function splitLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function planBaselineUpgrade(input: {
  worktree: string;
  targetCommit: string;
}): BaselineUpgradePlan {
  const worktree = input.worktree;
  const targetCommit = input.targetCommit.trim();
  if (!worktree || !existsSync(join(worktree, ".git"))) {
    return {
      ok: false,
      status: "invalid_worktree",
      worktree,
      targetCommit,
      message: "worktree is missing or is not a git checkout",
    };
  }
  if (!/^[0-9a-f]{7,64}$/i.test(targetCommit)) {
    return {
      ok: false,
      status: "target_unreachable",
      worktree,
      targetCommit,
      message: "targetCommit must be a commit SHA",
    };
  }
  const verify = gitTry(worktree, ["rev-parse", "--verify", `${targetCommit}^{commit}`]);
  if (!verify.ok) {
    return {
      ok: false,
      status: "target_unreachable",
      worktree,
      targetCommit,
      message: `target commit is not available in the worktree: ${verify.output}`,
    };
  }
  const resolvedTarget = verify.output.split(/\r?\n/)[0]?.trim() ?? targetCommit;
  const head = gitTry(worktree, ["rev-parse", "HEAD"]);
  if (!head.ok) {
    return {
      ok: false,
      status: "failed",
      worktree,
      targetCommit: resolvedTarget,
      message: `cannot resolve worktree HEAD: ${head.output}`,
    };
  }
  const status = gitTry(worktree, ["status", "--porcelain"]);
  if (!status.ok) {
    return {
      ok: false,
      status: "failed",
      worktree,
      targetCommit: resolvedTarget,
      currentHead: head.output,
      message: `cannot inspect worktree status: ${status.output}`,
    };
  }
  if (status.output.trim().length > 0) {
    return {
      ok: false,
      status: "dirty_worktree",
      worktree,
      targetCommit: resolvedTarget,
      currentHead: head.output,
      message: "worktree has uncommitted changes; commit or discard them before a baseline upgrade",
    };
  }
  const ancestor = gitTry(worktree, ["merge-base", "--is-ancestor", resolvedTarget, "HEAD"]);
  if (ancestor.ok) {
    return {
      ok: true,
      status: "up_to_date",
      worktree,
      targetCommit: resolvedTarget,
      currentHead: head.output,
      changedPaths: [],
      protectedPathChanges: [],
    };
  }
  if (!/exit code 1/i.test(ancestor.output) && ancestor.output.length > 0) {
    // merge-base --is-ancestor exits 1 for "not ancestor" with no output.
    if (gitTry(worktree, ["merge-base", resolvedTarget, "HEAD"]).ok === false) {
      return {
        ok: false,
        status: "failed",
        worktree,
        targetCommit: resolvedTarget,
        currentHead: head.output,
        message: `cannot compare baseline target with worktree HEAD: ${ancestor.output}`,
      };
    }
  }
  const mergeBase = gitTry(worktree, ["merge-base", resolvedTarget, "HEAD"]);
  if (!mergeBase.ok) {
    return {
      ok: false,
      status: "failed",
      worktree,
      targetCommit: resolvedTarget,
      currentHead: head.output,
      message: `no common merge base with baseline target: ${mergeBase.output}`,
    };
  }
  const changed = gitTry(worktree, ["diff", "--name-only", mergeBase.output, resolvedTarget]);
  if (!changed.ok) {
    return {
      ok: false,
      status: "failed",
      worktree,
      targetCommit: resolvedTarget,
      currentHead: head.output,
      mergeBase: mergeBase.output,
      message: `cannot list baseline changes: ${changed.output}`,
    };
  }
  const changedPaths = splitLines(changed.output);
  return {
    ok: true,
    status: "upgrade_available",
    worktree,
    targetCommit: resolvedTarget,
    currentHead: head.output,
    mergeBase: mergeBase.output,
    changedPaths,
    protectedPathChanges: changedPaths.filter((path) => isProtectedInvariantPath(path)),
  };
}

export interface BaselineUpgradeResult extends BaselineUpgradePlan {
  conflicts?: string[];
  stagedPaths?: string[];
}

/**
 * Integrate a baseline target into an org worktree with an explicit merge.
 * The merge is left uncommitted (`merged_pending_commit`) so gates and
 * validation can run first. Conflicts abort the merge by default, leaving the
 * worktree untouched; set `keepConflicts` to leave conflict markers for
 * operator resolution.
 */
export function integrateBaselineUpgrade(input: {
  worktree: string;
  targetCommit: string;
  keepConflicts?: boolean;
}): BaselineUpgradeResult {
  const plan = planBaselineUpgrade(input);
  if (!plan.ok || plan.status !== "upgrade_available") {
    return { ...plan };
  }
  const merge = gitTry(input.worktree, [
    "merge",
    "--no-ff",
    "--no-commit",
    plan.targetCommit,
  ]);
  if (merge.ok) {
    const staged = gitTry(input.worktree, ["diff", "--cached", "--name-only"]);
    return {
      ...plan,
      ok: true,
      status: "merged_pending_commit",
      stagedPaths: staged.ok ? splitLines(staged.output) : plan.changedPaths ?? [],
    };
  }
  const unmerged = gitTry(input.worktree, ["diff", "--name-only", "--diff-filter=U"]);
  const conflicts = unmerged.ok ? splitLines(unmerged.output) : [];
  if (!input.keepConflicts) {
    gitTry(input.worktree, ["merge", "--abort"]);
  }
  return {
    ...plan,
    ok: false,
    status: "conflict",
    conflicts,
    message: conflicts.length
      ? `baseline merge conflicted in ${conflicts.length} file(s): ${conflicts.join(", ")}`
      : `baseline merge failed: ${merge.output}`,
  };
}

export function commitBaselineUpgrade(input: {
  worktree: string;
  message?: string;
}): { ok: boolean; commit?: string; message?: string } {
  const message =
    input.message?.trim() ||
    "veyra: integrate baseline reference architecture update";
  const status = gitTry(input.worktree, ["status", "--porcelain"]);
  if (!status.ok) return { ok: false, message: status.output };
  if (status.output.trim().length === 0) {
    return { ok: false, message: "nothing staged or changed to commit" };
  }
  const commit = gitTry(input.worktree, ["commit", "-m", message, "--no-verify"]);
  if (!commit.ok) return { ok: false, message: commit.output };
  const head = gitTry(input.worktree, ["rev-parse", "HEAD"]);
  return { ok: true, commit: head.ok ? head.output : undefined };
}

export function abortBaselineUpgrade(worktree: string): { ok: boolean; message?: string } {
  const result = gitTry(worktree, ["merge", "--abort"]);
  return result.ok ? { ok: true } : { ok: false, message: result.output };
}

/**
 * Record the baseline lineage for a provisioned org when none exists yet.
 * Existing orgs keep their recorded baseline; new baseline improvements are
 * only applied through explicit upgrades.
 *
 * The baseline commit must come from the baseline source resolution
 * (`ensureWorktree` on a fresh branch), never from the org worktree HEAD:
 * pre-existing orgs can have generated application commits on HEAD.
 */
export function recordProvisionedBaselineLineage(input: {
  slug: string;
  organizationId?: number | null;
  baselineCommit?: string | null;
}): BaselineLineage | null {
  if (latestBaselineLineage(input.slug)) return null;
  const rawCommit = input.baselineCommit?.trim() ?? "";
  const baselineCommit =
    /^[0-9a-f]{40}$/i.test(rawCommit) || /^[0-9a-f]{64}$/i.test(rawCommit)
      ? rawCommit
      : null;
  return recordBaselineLineage({
    slug: input.slug,
    organizationId: input.organizationId ?? null,
    baselineRef: sourceRef(),
    baselineCommit,
    source: "provision",
    note: baselineCommit
      ? "initial baseline lineage recorded at provisioning"
      : "baseline lineage recorded for existing worktree; baseline commit not resolved",
  });
}
