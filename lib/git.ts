import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/** Local VEYRA checkout that org mirrors/worktrees are cloned from. */
export function veyraPath(): string {
  return process.env.VEYRA_PATH ?? join(process.cwd(), "..", "Modern-Clickup");
}

/** Builder working-data root (bare mirror + org worktrees live under here). */
export function dataDir(): string {
  return process.env.BUILDER_DATA_DIR ?? join(process.cwd(), "data");
}

/** Location of the bare mirror (`git clone --bare`) of the VEYRA checkout. */
export function mirrorPath(): string {
  return process.env.BUILDER_MIRROR_PATH ?? join(dataDir(), "mirror.git");
}

/** Per-org branch name. */
export function branchFor(slug: string): string {
  return `org/${slug}`;
}

/** Per-org worktree checkout path: data/worktrees/<slug>. */
export function worktreePathFor(slug: string): string {
  return resolve(join(dataDir(), "worktrees", slug));
}

/** Slugs become branch names, directory names and DB-name suffixes. */
export function assertValidSlug(slug: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug)) {
    throw new Error(
      `invalid slug ${JSON.stringify(slug)}: want 1-40 chars of [a-z0-9-] starting with [a-z0-9]`
    );
  }
}

function git(args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

/**
 * Ensure the bare mirror of the LOCAL VEYRA checkout exists.
 * Idempotent: an existing mirror is returned untouched (no fetch).
 */
export function ensureMirror(): string {
  const mirror = mirrorPath();
  if (existsSync(join(mirror, "HEAD"))) return mirror;
  const src = veyraPath();
  if (!existsSync(join(src, ".git")) && !existsSync(join(src, "HEAD"))) {
    throw new Error(`VEYRA source is not a git repo: ${src} (set VEYRA_PATH)`);
  }
  git(["clone", "--bare", src, mirror]);
  return mirror;
}

function registeredWorktree(mirror: string, path: string): boolean {
  const out = git(["--git-dir", mirror, "worktree", "list", "--porcelain"]);
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ") && resolve(line.slice("worktree ".length)) === path) {
      return true;
    }
  }
  return false;
}

function branchExists(mirror: string, branch: string): boolean {
  try {
    execFileSync("git", ["--git-dir", mirror, "show-ref", "--verify", `refs/heads/${branch}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensure the per-org worktree exists: `git worktree add
 * data/worktrees/<slug> -b org/<slug>` (checks out the existing branch
 * when a previous provision already created it).
 * Idempotent: a registered worktree is returned untouched.
 */
export function ensureWorktree(slug: string): { path: string; branch: string } {
  assertValidSlug(slug);
  const mirror = ensureMirror();
  const branch = branchFor(slug);
  const path = worktreePathFor(slug);
  if (registeredWorktree(mirror, path)) return { path, branch };
  if (existsSync(path)) {
    throw new Error(
      `worktree path ${path} exists but is not registered in ${mirror}; remove it and retry`
    );
  }
  if (branchExists(mirror, branch)) {
    git(["--git-dir", mirror, "worktree", "add", path, branch]);
  } else {
    git(["--git-dir", mirror, "worktree", "add", path, "-b", branch]);
  }
  return { path, branch };
}
