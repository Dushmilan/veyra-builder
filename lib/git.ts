import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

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

function gitQuiet(args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function canonicalPath(p: string): string {
  try {
    return resolve(realpathSync(p));
  } catch {
    return resolve(p);
  }
}

function standaloneCommitHint(worktree: string): string {
  const head = gitQuiet(["-C", worktree, "rev-parse", "--verify", "HEAD^{commit}"]);
  if (!head) return "";
  const parents = gitQuiet(["-C", worktree, "rev-list", "--parents", "-n", "1", head]);
  if (parents && parents.split(/\s+/).filter(Boolean).length === 1) {
    return ` (standalone root commit ${head})`;
  }
  return ` (standalone HEAD ${head})`;
}

/** True when `sha` names a commit object available in the bare mirror. */
export function commitResolvesInMirror(sha: string, mirror: string = mirrorPath()): boolean {
  const s = typeof sha === "string" ? sha.trim() : "";
  if (!/^[0-9a-f]{40}$/i.test(s) && !/^[0-9a-f]{64}$/i.test(s)) return false;
  return gitQuiet(["--git-dir", mirror, "rev-parse", "--verify", `${s}^{commit}`]) !== null;
}

export interface WorktreeGitStateOptions {
  /** Bare mirror to validate against. Defaults to mirrorPath(). */
  mirror?: string;
  /** Commit that must resolve in the mirror (defaults to the worktree HEAD). */
  commitSha?: string;
}

export interface WorktreeGitState {
  ok: boolean;
  slug: string;
  path: string;
  mirror: string;
  expectedGitdir: string;
  expectedBranch: string;
  gitDir: string | null;
  head: string | null;
  commit: string | null;
  error: string | null;
}

/**
 * Inspect one org worktree's git linkage without mutating anything:
 * `.git` must be a linked-worktree gitfile (never a standalone `.git`
 * directory), its gitdir must be the mirror's expected `worktrees/<slug>`
 * admin dir, the commondir/backlink must point back to the mirror and
 * worktree path, the path must be registered in the mirror, and the HEAD
 * (plus `commitSha` when supplied) must resolve as a commit in the mirror.
 * Standalone repositories / root commits fail closed with diagnostics.
 */
export function inspectWorktreeGitState(
  slug: string,
  opts: WorktreeGitStateOptions = {}
): WorktreeGitState {
  assertValidSlug(slug);
  const mirror = canonicalPath(opts.mirror ?? mirrorPath());
  const path = worktreePathFor(slug);
  const canonicalWorktree = canonicalPath(path);
  const expectedGitdir = canonicalPath(join(mirror, "worktrees", slug));
  const base: WorktreeGitState = {
    ok: false,
    slug,
    path,
    mirror,
    expectedGitdir,
    expectedBranch: branchFor(slug),
    gitDir: null,
    head: null,
    commit: null,
    error: null,
  };
  const fail = (error: string, extra: Partial<WorktreeGitState> = {}): WorktreeGitState => ({
    ...base,
    ...extra,
    ok: false,
    error,
  });

  const gitEntry = join(path, ".git");
  let entryStat: ReturnType<typeof lstatSync>;
  try {
    entryStat = lstatSync(gitEntry);
  } catch {
    return fail(`missing .git gitfile at ${gitEntry}: ${path} is not a linked git worktree`);
  }
  if (entryStat.isDirectory()) {
    return fail(
      `found a standalone .git directory at ${gitEntry} instead of a linked-worktree gitfile${standaloneCommitHint(path)}`
    );
  }
  if (!entryStat.isFile()) {
    return fail(`${gitEntry} is not a regular linked-worktree gitfile`);
  }

  let raw: string;
  try {
    raw = readFileSync(gitEntry, "utf8");
  } catch (err) {
    return fail(`cannot read ${gitEntry}: ${(err as Error).message}`);
  }
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  const match = firstLine.match(/^gitdir:\s*(.+?)\s*$/);
  if (!match) {
    return fail(`malformed gitfile at ${gitEntry}: expected "gitdir: <path>"`);
  }
  const declared = (match[1] ?? "").trim();
  const target = isAbsolute(declared) ? resolve(declared) : resolve(path, declared);
  let targetStat: ReturnType<typeof statSync>;
  try {
    targetStat = statSync(target);
  } catch {
    return fail(`gitfile at ${gitEntry} points to missing gitdir ${target} (expected ${expectedGitdir})`);
  }
  if (!targetStat.isDirectory()) {
    return fail(`gitfile at ${gitEntry} points to ${target}, which is not a gitdir (expected ${expectedGitdir})`);
  }
  const gitDir = canonicalPath(target);
  if (gitDir !== expectedGitdir) {
    const mirrorWorktrees = canonicalPath(join(mirror, "worktrees"));
    const nonMirror = !gitDir.startsWith(`${mirrorWorktrees}/`);
    const hint = nonMirror ? standaloneCommitHint(path) : "";
    return fail(
      `gitdir ${gitDir}${nonMirror ? " (standalone/non-mirror repository)" : ""} does not match expected mirror worktree gitdir ${expectedGitdir}${hint}`,
      { gitDir }
    );
  }

  let commonRaw: string;
  try {
    commonRaw = readFileSync(join(gitDir, "commondir"), "utf8").trim();
  } catch (err) {
    return fail(
      `gitdir ${gitDir} is missing commondir linkage to mirror ${mirror}: ${(err as Error).message}`,
      { gitDir }
    );
  }
  const commonDir = canonicalPath(isAbsolute(commonRaw) ? commonRaw : resolve(gitDir, commonRaw));
  if (commonDir !== mirror) {
    return fail(`worktree gitdir ${gitDir} is linked to common dir ${commonDir}, expected mirror ${mirror}`, {
      gitDir,
    });
  }

  const backlinkFile = join(gitDir, "gitdir");
  let backlinkRaw: string;
  try {
    backlinkRaw = readFileSync(backlinkFile, "utf8").trim();
  } catch (err) {
    return fail(
      `mirror gitdir ${gitDir} is missing gitdir backlink to ${gitEntry}: ${(err as Error).message}`,
      { gitDir }
    );
  }
  const backlink = canonicalPath(isAbsolute(backlinkRaw) ? backlinkRaw : resolve(gitDir, backlinkRaw));
  if (backlink !== canonicalPath(gitEntry)) {
    return fail(`mirror gitdir ${gitDir} points back to ${backlink}, expected ${canonicalPath(gitEntry)}`, {
      gitDir,
    });
  }

  const porcelain = gitQuiet(["--git-dir", mirror, "worktree", "list", "--porcelain"]);
  if (porcelain === null) {
    return fail(`cannot read worktree registrations from mirror ${mirror}`, { gitDir });
  }
  let registered = false;
  for (const line of porcelain.split("\n")) {
    if (
      line.startsWith("worktree ") &&
      canonicalPath(line.slice("worktree ".length).trim()) === canonicalWorktree
    ) {
      registered = true;
      break;
    }
  }
  if (!registered) {
    return fail(`worktree ${path} is not registered in mirror ${mirror} (git worktree list does not list it)`, {
      gitDir,
    });
  }

  const head = gitQuiet(["-C", path, "rev-parse", "--verify", "HEAD^{commit}"]);
  if (!head) {
    return fail(`cannot resolve worktree HEAD in ${path}`, { gitDir });
  }
  let commit = head;
  if (opts.commitSha !== undefined) {
    const requested = String(opts.commitSha).trim();
    if (!/^[0-9a-f]{40}$/i.test(requested) && !/^[0-9a-f]{64}$/i.test(requested)) {
      return fail(`invalid commit SHA ${JSON.stringify(opts.commitSha)}`, { gitDir, head });
    }
    commit = requested.toLowerCase();
  }
  if (!commitResolvesInMirror(commit, mirror)) {
    let rootNote = "";
    const inWorktree =
      commit === head || gitQuiet(["-C", path, "rev-parse", "--verify", `${commit}^{commit}`]) !== null;
    if (inWorktree) {
      const parents = gitQuiet(["-C", path, "rev-list", "--parents", "-n", "1", commit]);
      if (parents && parents.split(/\s+/).filter(Boolean).length === 1) {
        rootNote = `; ${commit} is a root commit that exists only in the worktree repository (standalone repository state)`;
      }
    }
    return fail(`commit ${commit} does not resolve in mirror ${mirror}${rootNote}`, {
      gitDir,
      head,
      commit,
    });
  }

  return { ...base, ok: true, gitDir, head, commit };
}

/**
 * Fail closed with an actionable message unless `slug`'s worktree is a
 * healthy linked worktree of the bare mirror and its commit resolves there.
 */
export function assertValidWorktreeGitState(
  slug: string,
  opts: WorktreeGitStateOptions = {}
): WorktreeGitState {
  const state = inspectWorktreeGitState(slug, opts);
  if (!state.ok) {
    throw new Error(
      `invalid worktree git state for ${JSON.stringify(slug)} at ${state.path}: ${state.error}. ` +
        `Expected a linked worktree gitfile pointing at ${state.expectedGitdir} (branch ${state.expectedBranch}) of mirror ${state.mirror}. ` +
        `Repair by restoring the linked worktree/gitfile (or remove the standalone repository and recreate the worktree) before retrying.`
    );
  }
  return state;
}

/**
 * Ensure the per-org worktree exists: `git worktree add
 * data/worktrees/<slug> -b org/<slug> <sourceSha>` (checks out the existing
 * branch when a previous provision already created it).
 * Idempotent: a registered worktree is returned untouched — existing orgs
 * stay pinned to their original baseline, never auto-advanced by sync.
 * A registered path whose linked git state was corrupted fails closed with an
 * actionable diagnostic rather than silently running the agent in a standalone
 * repository.
 */
export interface EnsureWorktreeResult {
  path: string;
  branch: string;
  /** True when this call created the linked worktree. */
  created: boolean;
  /**
   * Baseline commit a freshly created branch was started from. Null for an
   * existing worktree/branch whose original baseline is not recoverable here
   * (the org branch may already contain generated application commits).
   */
  baselineCommit: string | null;
}

export function ensureWorktree(slug: string): EnsureWorktreeResult {
  assertValidSlug(slug);
  const mirror = ensureMirror();
  const branch = branchFor(slug);
  const path = worktreePathFor(slug);
  if (registeredWorktree(mirror, path)) {
    assertValidWorktreeGitState(slug, { mirror });
    return { path, branch, created: false, baselineCommit: null };
  }
  if (existsSync(path)) {
    throw new Error(
      `worktree path ${path} exists but is not registered in ${mirror}; remove it and retry`
    );
  }
  let baselineCommit: string | null = null;
  if (branchExists(mirror, branch)) {
    git(["--git-dir", mirror, "worktree", "add", path, branch]);
  } else {
    const base = resolveSourceSha(mirror);
    git(["--git-dir", mirror, "worktree", "add", path, "-b", branch, base]);
    baselineCommit = base;
  }
  assertValidWorktreeGitState(slug, { mirror });
  return { path, branch, created: true, baselineCommit };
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
