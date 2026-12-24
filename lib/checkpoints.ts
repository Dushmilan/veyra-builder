import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { assertValidSha } from "./diffguard";

/**
 * Durable pipeline checkpoints: a validated commit is pinned under a
 * refs/veyra/checkpoints/... ref so later resets, retries, or task failures
 * cannot orphan the last good checkpoint. Git object reachability is the
 * recovery contract; snapshots remain the separate pre-reset preservation
 * mechanism for uncommitted edits.
 */

export interface WorktreeCheckpoint {
  ref: string;
  commitSha: string;
  createdAt: string;
}

function safeRefSegment(raw: string, maxLength: number): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[.-]+|[.-]+$/g, "")
      .slice(0, maxLength) || "checkpoint"
  );
}

export function checkpointRefFor(
  slug: string,
  iterationId: number,
  attempt: number,
  label = "gates"
): string {
  if (!Number.isInteger(iterationId) || iterationId < 0) {
    throw new Error(`invalid iteration id for checkpoint ref: ${iterationId}`);
  }
  if (!Number.isInteger(attempt) || attempt < 0) {
    throw new Error(`invalid attempt for checkpoint ref: ${attempt}`);
  }
  return `refs/veyra/checkpoints/${safeRefSegment(slug, 80)}/iteration-${iterationId}/attempt-${attempt}/${safeRefSegment(label, 40)}`;
}

/**
 * Pin `commitSha` at `ref` in the linked worktree's repository. Returns null
 * (rather than throwing) when the worktree is absent, the commit cannot be
 * resolved, or the ref update fails — checkpoint pinning is best-effort
 * bookkeeping on top of the state already recorded in DB artifacts.
 */
export function recordWorktreeCheckpoint(
  worktree: string,
  ref: string,
  commitSha: string
): WorktreeCheckpoint | null {
  try {
    assertValidSha(commitSha);
  } catch {
    return null;
  }
  if (!ref.startsWith("refs/veyra/checkpoints/")) return null;
  if (!existsSync(worktree) || !existsSync(join(worktree, ".git"))) return null;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  try {
    execFileSync("git", ["cat-file", "-e", `${commitSha}^{commit}`], {
      cwd: worktree,
      encoding: "utf8",
      env,
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    execFileSync("git", ["update-ref", ref, commitSha], {
      cwd: worktree,
      encoding: "utf8",
      env,
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ref, commitSha: commitSha.trim(), createdAt: new Date().toISOString() };
  } catch {
    return null;
  }
}
