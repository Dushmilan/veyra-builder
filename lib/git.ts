import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Local VEYRA checkout that org mirrors/worktrees are cloned from. */
export function veyraPath(): string {
  return process.env.VEYRA_PATH ?? join(process.cwd(), "..", "Modern-Clickup");
}

/**
 * Canonical source for the bare mirror. Defaults to the local checkout
 * (localhost dev: no network, no credentials). Set to a git URL to decouple
 * the Builder from the filesystem (production shape).
 */
export function sourceRepo(): string {
  return process.env.BUILDER_SOURCE_REPO ?? veyraPath();
}

/**
 * Source ref new orgs branch from. Explicit — never clone-time HEAD.
 * Default is the current integration branch; change when it merges.
 */
export function sourceRef(): string {
  return process.env.BUILDER_SOURCE_REF ?? "feat/builder-prereqs";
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
 * Ensure the bare mirror of the VEYRA source exists, then synchronize it.
 * Idempotent: safe to call on every provision.
 *
 * Sync writes ONLY to refs/remotes/origin/* — never to refs/heads/* — so a
 * fetch can never move a checked-out org branch. Existing worktrees are
 * untouched; only new orgs see new commits (via resolveSourceSha).
 *
 * Fetch failures leave remote-tracking refs as-is (git fetch is atomic per
 * ref) and surface as a thrown error — the mirror stays usable at its
 * previous state.
 */
export function ensureMirror(): string {
  const mirror = mirrorPath();
  if (!existsSync(join(mirror, "HEAD"))) {
    const src = sourceRepo();
    if (!isGitRepo(src)) {
      throw new Error(`VEYRA source is not a git repo: ${src} (set BUILDER_SOURCE_REPO or VEYRA_PATH)`);
    }
    git(["clone", "--bare", src, mirror]);
  }
  syncMirror(mirror);
  return mirror;
}

/** True when `p` is a git repo (worktree checkout or bare, local path). */
function isGitRepo(p: string): boolean {
  // Remote URLs (https://, git@, ssh://) are not local paths — let git
  // itself validate them at clone/fetch time.
  if (/^(https?:\/\/|git@|ssh:\/\/|[^/]+@[^:]+:)/.test(p)) return true;
  return existsSync(join(p, ".git")) || existsSync(join(p, "HEAD"));
}

/** Directory holding the fetch lock: <dataDir>/mirror.fetch.lock/ */
function fetchLockDir(): string {
  return join(dataDir(), "mirror.fetch.lock");
}

const LOCK_STALE_MS = 5 * 60_000;

/**
 * Run `fn` under an exclusive mkdir-based lock. Stale locks (crashed
 * holder, older than LOCK_STALE_MS) are broken. Concurrent provisioners
 * spin briefly then proceed serially — the mirror can never be fetched
 * into a torn state.
 */
function withFetchLock<T>(fn: () => T): T {
  const lock = fetchLockDir();
  mkdirSync(dataDir(), { recursive: true });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      // Lock held — check staleness via the pid file inside.
      try {
        const pidRaw = readFileSync(join(lock, "pid"), "utf8").trim();
        const parts = pidRaw.split(":");
        const at = Number(parts[1] ?? 0);
        if (Date.now() - at > LOCK_STALE_MS) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        // No pid file yet (racer just created the dir) or unreadable —
        // treat as live and retry.
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for mirror fetch lock: ${lock}`);
      }
      // Brief backoff; 100ms keeps contention cheap without busy-spinning.
      const end = Date.now() + 100;
      while (Date.now() < end) {
        // spin
      }
    }
  }
  try {
    writeFileSync(join(lock, "pid"), `${process.pid}:${Date.now()}`, "utf8");
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Fetch the source into refs/remotes/origin/* only. Never touches
 * refs/heads/*, so active org worktrees cannot move under us.
 */
export function syncMirror(mirror: string = mirrorPath()): string {
  if (!existsSync(join(mirror, "HEAD"))) {
    return ensureMirror();
  }
  const src = sourceRepo();
  withFetchLock(() => {
    // Explicit refspec into the remote-tracking namespace: even if the
    // source's HEAD moves, no local branch ref is created or updated.
    // Tags are excluded (no --tags) to keep the mirror small.
    git(["--git-dir", mirror, "fetch", "--prune", src, "+refs/heads/*:refs/remotes/origin/*"]);
  });
  return mirror;
}

/**
 * Resolve the SHA new orgs branch from: origin/<sourceRef>.
 * Throws when the ref is absent (misconfigured BUILDER_SOURCE_REF or a
 * source that never pushed that branch) — fail closed, never fall back
 * to a stale HEAD.
 */
export function resolveSourceSha(mirror: string = mirrorPath()): string {
  const ref = sourceRef();
  try {
    return git(["--git-dir", mirror, "rev-parse", "--verify", `refs/remotes/origin/${ref}`]);
  } catch {
    throw new Error(
      `source ref ${JSON.stringify(ref)} not found in mirror ${mirror} (set BUILDER_SOURCE_REF to a branch pushed by ${sourceRepo()})`
    );
  }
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
 * data/worktrees/<slug> -b org/<slug> <sourceSha>` (checks out the existing
 * branch when a previous provision already created it).
 * Idempotent: a registered worktree is returned untouched — existing orgs
 * stay pinned to their original baseline, never auto-advanced by sync.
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
    const base = resolveSourceSha(mirror);
    git(["--git-dir", mirror, "worktree", "add", path, "-b", branch, base]);
  }
  return { path, branch };
}

export interface WorktreeSnapshot {
  /** Durable git ref under refs/veyra/snapshots/... holding the snapshot commit. */
  ref: string;
  /** Commit SHA of the snapshot (working-tree contents including untracked files). */
  commitSha: string;
  /** HEAD the snapshot was taken against. */
  baseSha: string;
  /** ISO timestamp when the snapshot was created. */
  createdAt: string;
}

/**
 * Capture the worktree's current working tree (tracked modifications,
 * deletions, and untracked non-ignored files) as a standalone commit stored
 * under `opts.ref`, without touching HEAD, the branch, the real index, or the
 * working tree. Returns null when the tree is clean (nothing to preserve).
 *
 * Used before any destructive implement worktree reset so timed-out/failed
 * agent edits stay recoverable (`git show <ref>:<path>`, `git diff <baseSha>
 * <ref>`, or `git cherry-pick <ref>`). Uses a temporary index so partially
 * staged agent edits are included in the snapshot without mutating the repo
 * index.
 */
export function snapshotWorktree(
  worktree: string,
  opts: { ref: string; message?: string; env?: NodeJS.ProcessEnv }
): WorktreeSnapshot | null {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    ...(opts.env ?? {}),
  };
  const run = (args: string[], extraEnv?: Partial<NodeJS.ProcessEnv>): string =>
    execFileSync("git", args, {
      cwd: worktree,
      encoding: "utf8",
      env: extraEnv ? { ...env, ...extraEnv } : env,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  const status = run(["status", "--porcelain"]);
  if (!status) return null;
  const baseSha = run(["rev-parse", "HEAD"]);
  const tmp = mkdtempSync(join(tmpdir(), "veyra-snapshot-"));
  try {
    const indexEnv = { GIT_INDEX_FILE: join(tmp, "index") };
    // Build the snapshot tree in a throwaway index: read-tree seeds it from
    // HEAD; add -A records modifications/deletions/untracked files from the
    // working tree; write-tree emits the immutable tree object.
    run(["read-tree", baseSha], indexEnv);
    run(["add", "-A"], indexEnv);
    const tree = run(["write-tree"], indexEnv);
    const createdAt = new Date().toISOString();
    const message = opts.message ?? `veyra: worktree snapshot ${opts.ref}`;
    const commitSha = run([
      "-c", "user.name=VEYRA Builder",
      "-c", "user.email=builder@localhost",
      "commit-tree", tree, "-p", baseSha, "-m", message,
    ]);
    run(["update-ref", opts.ref, commitSha]);
    return { ref: opts.ref, commitSha, baseSha, createdAt };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
