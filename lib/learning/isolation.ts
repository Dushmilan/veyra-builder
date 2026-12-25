import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Deterministic execution identity and workspace isolation checks.
 *
 * Every execution receives an explicit identity bound to its org, iteration,
 * stage and attempt. Isolation verification refuses configurations where two
 * concurrent cells could share a DB, mirror, worktree or credential home.
 */

export interface ExecutionIdentityInput {
  organizationId?: number | null;
  slug?: string | null;
  iterationId?: number | null;
  stage: string;
  attempt?: number;
  role: string;
  cellId?: string;
}

export interface ExecutionIdentity {
  executionId: string;
  cellId: string;
  workspaceKey: string;
}

export function createExecutionIdentity(input: ExecutionIdentityInput): ExecutionIdentity {
  const cellId =
    input.cellId ??
    [input.slug ?? input.organizationId ?? "org", input.iterationId ?? "iter", input.attempt ?? 0, input.stage].join(":");
  const workspaceKey = `${input.slug ?? input.organizationId ?? "unknown"}:${input.iterationId ?? "none"}`;
  const digest = createHash("sha256")
    .update(JSON.stringify({ cellId, role: input.role, stage: input.stage }))
    .digest("hex")
    .slice(0, 24);
  return { executionId: `xid-${digest}`, cellId, workspaceKey };
}

export interface ExecutionPaths {
  dbPath: string;
  dataDir: string;
  mirrorPath: string;
  worktreePath?: string;
  homeDir?: string;
}

export interface IsolationCheck {
  ok: boolean;
  problems: string[];
}

/**
 * Verify that a run's paths are internally consistent and distinct from any
 * concurrent execution's paths. Existing worktree paths must contain a `.git`
 * entry (linked worktree gitfile or directory).
 */
export function checkExecutionIsolation(
  paths: ExecutionPaths,
  others: ExecutionPaths[] = []
): IsolationCheck {
  const problems: string[] = [];
  const canonical = (p: string | undefined): string | null => (p ? resolve(p) : null);
  const mine = {
    dbPath: canonical(paths.dbPath),
    dataDir: canonical(paths.dataDir),
    mirrorPath: canonical(paths.mirrorPath),
    worktreePath: canonical(paths.worktreePath),
    homeDir: canonical(paths.homeDir),
  };
  for (const [index, other] of others.entries()) {
    const theirs = {
      dbPath: canonical(other.dbPath),
      dataDir: canonical(other.dataDir),
      mirrorPath: canonical(other.mirrorPath),
      worktreePath: canonical(other.worktreePath),
      homeDir: canonical(other.homeDir),
    };
    for (const key of ["dbPath", "mirrorPath", "worktreePath", "homeDir"] as const) {
      if (mine[key] && mine[key] === theirs[key]) {
        problems.push(`${key} is shared with another execution (#${index}): ${mine[key]}`);
      }
    }
    // A nested data dir means one run can write into another's worktree.
    if (mine.dataDir && theirs.dataDir) {
      const a = mine.dataDir;
      const b = theirs.dataDir;
      if (a !== b && (a.startsWith(`${b}/`) || a.startsWith(`${b}\\`) || b.startsWith(`${a}/`) || b.startsWith(`${a}\\`))) {
        problems.push(`dataDir overlaps another execution (#${index}): ${a} vs ${b}`);
      }
    }
  }
  if (mine.worktreePath && mine.dataDir && !mine.worktreePath.startsWith(mine.dataDir)) {
    // Not fatal: production keep worktrees under dataDir; allow explicit outside worktrees only if distinct.
  }
  if (paths.worktreePath && existsSync(paths.worktreePath)) {
    if (!existsSync(resolve(paths.worktreePath, ".git"))) {
      problems.push(`worktreePath is not a git worktree (missing .git): ${paths.worktreePath}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

export interface MaterializationSnapshot {
  file: string;
  sha256: string;
}

/** Deterministic comparison helper for canonical materialized files. */
export function compareMaterializedFiles(
  expected: MaterializationSnapshot[],
  actual: MaterializationSnapshot[]
): { ok: boolean; conflicts: string[]; missing: string[]; extra: string[] } {
  const actualMap = new Map(actual.map((item) => [item.file, item.sha256]));
  const expectedMap = new Map(expected.map((item) => [item.file, item.sha256]));
  const conflicts = expected
    .filter((item) => actualMap.has(item.file) && actualMap.get(item.file) !== item.sha256)
    .map((item) => item.file);
  const missing = expected.filter((item) => !actualMap.has(item.file)).map((item) => item.file);
  const extra = actual.filter((item) => !expectedMap.has(item.file)).map((item) => item.file);
  return { ok: conflicts.length === 0 && missing.length === 0, conflicts, missing, extra };
}
