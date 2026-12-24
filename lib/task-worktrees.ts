import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { dataDir } from "./git";
import type { PlannedTask } from "./task-plan";

/**
 * Isolated per-task git worktrees for parallel implement turns (P2).
 *
 * The deterministic control-plane work (reset, preflight, app-spec
 * materialization + setup commit) happens in the org worktree BEFORE these
 * helpers fork task worktrees from one base commit. Each task gets its own
 * linked worktree + temporary branch; agents run in parallel there and the
 * resulting task commits are folded back into one linear implement commit in
 * original task order. Failure preserves the base state and cleans up.
 */

const GIT_ENV: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryGit(cwd: string, args: string[]): { ok: boolean; stdout: string; error: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: GIT_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return { ok: true, stdout, error: "" };
  } catch (err) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    return {
      ok: false,
      stdout: String(e.stdout ?? "").trim(),
      error: String(e.stderr ?? "").trim() || e.message || "git failed",
    };
  }
}

function canonicalPath(p: string): string {
  try {
    return resolve(realpathSync(p));
  } catch {
    return resolve(p);
  }
}

function stagedChanges(worktree: string): boolean {
  try {
    execFileSync("git", ["diff", "--cached", "--quiet"], {
      cwd: worktree,
      env: GIT_ENV,
      stdio: "ignore",
    });
    return false;
  } catch (err) {
    const status = (err as { status?: number | null }).status;
    if (status === 1) return true;
    throw err;
  }
}

export interface TaskWorktree {
  taskId: string;
  taskIndex: number;
  path: string;
  branch: string;
  baseSha: string;
}

export function taskWorktreeRootFor(slug: string, iterationId: number, attempt: number): string {
  return join(dataDir(), "task-worktrees", slug, `iteration-${iterationId}`, `attempt-${attempt}`);
}

export function taskWorktreePathFor(
  slug: string,
  iterationId: number,
  attempt: number,
  taskIndex: number,
  taskId: string
): string {
  // Include slug/iteration/attempt in the leaf so linked-worktree admin dirs
  // under a shared mirror stay unique when multiple orgs run concurrently.
  const leaf = `${slug}-i${iterationId}-a${attempt}-t${taskIndex}-${taskId}`;
  return join(taskWorktreeRootFor(slug, iterationId, attempt), leaf);
}

export function taskBranchFor(
  slug: string,
  iterationId: number,
  attempt: number,
  taskIndex: number,
  taskId: string
): string {
  return `veyra-task/${slug}/i${iterationId}-a${attempt}-t${taskIndex}-${taskId}`;
}

export interface CommitWorktreeFilesInput {
  worktree: string;
  files: string[];
  message: string;
}

export interface CommitWorktreeFilesResult {
  commitSha: string;
  created: boolean;
}

/**
 * Commit deterministic setup files (e.g. materialized app-spec files) in the
 * org worktree so every isolated task worktree branches from the same state.
 * Returns the current HEAD when there is nothing to commit.
 */
export function commitWorktreeFiles(input: CommitWorktreeFilesInput): CommitWorktreeFilesResult {
  const headBefore = git(input.worktree, ["rev-parse", "HEAD"]);
  const files = input.files.map((f) => f.trim()).filter(Boolean);
  if (files.length === 0) return { commitSha: headBefore, created: false };
  git(input.worktree, ["add", "--", ...files]);
  if (!stagedChanges(input.worktree)) return { commitSha: headBefore, created: false };
  git(input.worktree, [
    "-c",
    "user.name=VEYRA Builder",
    "-c",
    "user.email=builder@localhost",
    "commit",
    "--no-verify",
    "-qm",
    input.message,
  ]);
  return { commitSha: git(input.worktree, ["rev-parse", "HEAD"]), created: true };
}

export interface CreateTaskWorktreesInput {
  worktree: string;
  slug: string;
  iterationId: number;
  attempt: number;
  baseSha: string;
  tasks: PlannedTask[];
}

/**
 * Fork one linked worktree + temporary branch per task from `baseSha`.
 * Stale paths/branches from a crashed run for the same task key are removed
 * first. On failure, partially created worktrees are cleaned up before the
 * error propagates so the org repo stays untouched.
 */
export function createTaskWorktrees(input: CreateTaskWorktreesInput): TaskWorktree[] {
  const baseSha = input.baseSha.trim();
  const verified = tryGit(input.worktree, ["rev-parse", "--verify", `${baseSha}^{commit}`]);
  if (!verified.ok) {
    throw new Error(`cannot create task worktrees: base commit ${baseSha} is not resolvable`);
  }
  mkdirSync(taskWorktreeRootFor(input.slug, input.iterationId, input.attempt), { recursive: true });
  const created: TaskWorktree[] = [];
  try {
    for (let taskIndex = 0; taskIndex < input.tasks.length; taskIndex++) {
      const task = input.tasks[taskIndex]!;
      const path = taskWorktreePathFor(
        input.slug,
        input.iterationId,
        input.attempt,
        taskIndex,
        task.id
      );
      const branch = taskBranchFor(input.slug, input.iterationId, input.attempt, taskIndex, task.id);
      if (existsSync(path)) {
        tryGit(input.worktree, ["worktree", "remove", "--force", path]);
        rmSync(path, { recursive: true, force: true });
      }
      tryGit(input.worktree, ["worktree", "prune"]);
      const branchRef = tryGit(input.worktree, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ]);
      if (branchRef.ok) tryGit(input.worktree, ["branch", "-D", branch]);
      const added = tryGit(input.worktree, ["worktree", "add", "-q", "-b", branch, path, baseSha]);
      if (!added.ok) {
        throw new Error(`git worktree add failed for ${task.id}: ${added.error}`);
      }
      created.push({ taskId: task.id, taskIndex, path, branch, baseSha });
    }
    return created;
  } catch (err) {
    cleanupTaskWorktrees({ worktree: input.worktree, worktrees: created });
    throw err instanceof Error ? err : new Error(String(err));
  }
}

export interface CleanupTaskWorktreesInput {
  worktree: string;
  worktrees: TaskWorktree[];
}

export interface CleanupTaskWorktreesResult {
  removed: string[];
  errors: string[];
}

/**
 * Remove task worktrees and their temporary branches. Best-effort: stale paths
 * are force-removed and pruned, and errors are reported instead of thrown so
 * cleanup can never mask the primary implement outcome.
 */
export function cleanupTaskWorktrees(input: CleanupTaskWorktreesInput): CleanupTaskWorktreesResult {
  const removed: string[] = [];
  const errors: string[] = [];
  for (const wt of input.worktrees) {
    try {
      const rm = tryGit(input.worktree, ["worktree", "remove", "--force", wt.path]);
      if (!rm.ok) {
        if (existsSync(wt.path)) rmSync(wt.path, { recursive: true, force: true });
        else errors.push(`remove worktree ${wt.taskId}: ${rm.error}`);
      }
      tryGit(input.worktree, ["worktree", "prune"]);
      const branch = tryGit(input.worktree, ["branch", "-D", wt.branch]);
      if (!branch.ok && !/not found/i.test(branch.error)) {
        errors.push(`delete branch ${wt.branch}: ${branch.error}`);
      }
      removed.push(wt.taskId);
    } catch (err) {
      errors.push(`cleanup ${wt.taskId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  tryGit(input.worktree, ["worktree", "prune"]);
  return { removed, errors };
}

export class TaskMergeError extends Error {
  taskId: string;
  conflictPaths: string[];
  constructor(taskId: string, message: string, conflictPaths: string[] = []) {
    super(message);
    this.name = "TaskMergeError";
    this.taskId = taskId;
    this.conflictPaths = conflictPaths;
  }
}

export interface MergeTaskCommitInput {
  taskId: string;
  taskIndex: number;
  commitSha: string;
}

export interface MergeTaskCommitsInput {
  worktree: string;
  slug: string;
  iterationId: number;
  attempt: number;
  baseSha: string;
  tasks: MergeTaskCommitInput[];
  message?: string;
}

export interface MergeTaskCommitsResult {
  commitSha: string;
  appliedTaskIds: string[];
  skippedTaskIds: string[];
  taskCommitRefs: Record<string, string>;
}

function taskCommitRefFor(
  slug: string,
  iterationId: number,
  attempt: number,
  taskIndex: number,
  taskId: string
): string {
  return `refs/veyra/task-commits/${slug}/iteration-${iterationId}/attempt-${attempt}/${taskIndex}-${taskId}`;
}

/**
 * Fold task commits into one linear implement commit on the org worktree.
 * Applies task diffs in original task order with `cherry-pick --no-commit`,
 * then creates a single-parent commit so diff/scope gates see every task's
 * changed paths. Task commits are pinned under refs/veyra/task-commits/...
 * before temporary branches are cleaned up. On conflict the org worktree is
 * restored to `baseSha` and TaskMergeError is thrown.
 */
export function mergeTaskCommits(input: MergeTaskCommitsInput): MergeTaskCommitsResult {
  const status = git(input.worktree, ["status", "--porcelain"]);
  if (status.length > 0) {
    throw new Error("cannot merge task commits: org worktree is not clean");
  }
  const head = git(input.worktree, ["rev-parse", "HEAD"]);
  if (head !== input.baseSha) {
    throw new Error(
      `cannot merge task commits: org worktree HEAD ${head} does not match task base ${input.baseSha}`
    );
  }
  const appliedTaskIds: string[] = [];
  const skippedTaskIds: string[] = [];
  const taskCommitRefs: Record<string, string> = {};
  for (const task of input.tasks) {
    const sha = task.commitSha.trim();
    if (!/^[0-9a-f]{40}$/i.test(sha) && !/^[0-9a-f]{64}$/i.test(sha)) {
      throw new TaskMergeError(task.taskId, `task ${task.taskId} returned invalid commit ${sha}`);
    }
    const exists = tryGit(input.worktree, ["cat-file", "-e", `${sha}^{commit}`]);
    if (!exists.ok) {
      throw new TaskMergeError(
        task.taskId,
        `task ${task.taskId} commit ${sha} is not resolvable in the org repo`
      );
    }
    const ref = taskCommitRefFor(
      input.slug,
      input.iterationId,
      input.attempt,
      task.taskIndex,
      task.taskId
    );
    tryGit(input.worktree, ["update-ref", ref, sha]);
    taskCommitRefs[task.taskId] = ref;
    // A task that produced no changes returns the base HEAD; skip it.
    if (sha === input.baseSha) {
      skippedTaskIds.push(task.taskId);
      continue;
    }
    const identical = tryGit(input.worktree, ["diff", "--quiet", input.baseSha, sha, "--"]);
    if (identical.ok) {
      skippedTaskIds.push(task.taskId);
      continue;
    }
    const ancestor = tryGit(input.worktree, [
      "merge-base",
      "--is-ancestor",
      input.baseSha,
      sha,
    ]);
    if (!ancestor.ok) {
      throw new TaskMergeError(
        task.taskId,
        `task ${task.taskId} commit ${sha} is not based on task base ${input.baseSha}`
      );
    }
    // Apply every commit the task produced since the base (typically one
    // pipeline commit; handles agents that committed multiple times too).
    const listed = tryGit(input.worktree, ["rev-list", "--reverse", `${input.baseSha}..${sha}`]);
    if (!listed.ok) {
      throw new TaskMergeError(
        task.taskId,
        `cannot list task ${task.taskId} commits: ${listed.error}`
      );
    }
    const taskCommits = listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (taskCommits.length === 0) {
      skippedTaskIds.push(task.taskId);
      continue;
    }
    for (const commit of taskCommits) {
      const applied = tryGit(input.worktree, [
        "-c",
        "user.name=VEYRA Builder",
        "-c",
        "user.email=builder@localhost",
        "cherry-pick",
        "--no-commit",
        commit,
      ]);
      if (!applied.ok) {
        const conflicted = tryGit(input.worktree, ["diff", "--name-only", "--diff-filter=U"]);
        const conflictPaths = conflicted.stdout.split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
        tryGit(input.worktree, ["cherry-pick", "--abort"]);
        tryGit(input.worktree, ["reset", "--hard", input.baseSha]);
        tryGit(input.worktree, ["clean", "-fd"]);
        const detail =
          conflictPaths.length > 0 ? `conflicts: ${conflictPaths.join(", ")}` : applied.error;
        throw new TaskMergeError(
          task.taskId,
          `task ${task.taskId} merge failed: ${detail}`,
          conflictPaths
        );
      }
    }
    appliedTaskIds.push(task.taskId);
  }
  if (!stagedChanges(input.worktree)) {
    return {
      commitSha: input.baseSha,
      appliedTaskIds,
      skippedTaskIds,
      taskCommitRefs,
    };
  }
  const message =
    input.message ??
    `veyra: apply ${appliedTaskIds.length} parallel task(s) (${appliedTaskIds.join(", ")})`;
  git(input.worktree, [
    "-c",
    "user.name=VEYRA Builder",
    "-c",
    "user.email=builder@localhost",
    "commit",
    "--no-verify",
    "-qm",
    message,
  ]);
  return {
    commitSha: git(input.worktree, ["rev-parse", "HEAD"]),
    appliedTaskIds,
    skippedTaskIds,
    taskCommitRefs,
  };
}

export interface AssertTaskWorktreeOptions {
  commitSha?: string;
  expectedCommonDir?: string;
}

/**
 * Validate that `worktree` is a healthy linked git worktree (gitfile ->
 * worktree gitdir -> commondir/backlink/registration) and, when given, that
 * `commitSha` resolves in its common repository. Used by the agent runner for
 * explicit per-task worktrees so a crash/corruption cannot silently commit to
 * a standalone repo outside the org mirror.
 */
export function assertValidTaskWorktree(worktree: string, opts: AssertTaskWorktreeOptions = {}): void {
  const path = resolve(worktree);
  const gitEntry = join(path, ".git");
  let entryStat: ReturnType<typeof lstatSync>;
  try {
    entryStat = lstatSync(gitEntry);
  } catch {
    throw new Error(`task worktree ${path} is missing .git`);
  }
  if (!entryStat.isFile()) {
    throw new Error(`task worktree ${path} .git is not a linked-worktree gitfile`);
  }
  const raw = readFileSync(gitEntry, "utf8");
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  const match = firstLine.match(/^gitdir:\s*(.+?)\s*$/);
  if (!match) throw new Error(`task worktree ${path} has malformed .git gitfile`);
  const declared = (match[1] ?? "").trim();
  const gitDir = canonicalPath(isAbsolute(declared) ? declared : resolve(path, declared));
  let gitDirStat: ReturnType<typeof lstatSync>;
  try {
    gitDirStat = lstatSync(gitDir);
  } catch {
    throw new Error(`task worktree ${path} gitdir ${gitDir} is missing`);
  }
  if (!gitDirStat.isDirectory()) throw new Error(`task worktree ${path} gitdir ${gitDir} is not a directory`);
  let commonRaw: string;
  try {
    commonRaw = readFileSync(join(gitDir, "commondir"), "utf8").trim();
  } catch {
    throw new Error(`task worktree ${path} gitdir is missing commondir`);
  }
  const commonDir = canonicalPath(isAbsolute(commonRaw) ? commonRaw : resolve(gitDir, commonRaw));
  if (opts.expectedCommonDir) {
    const expected = canonicalPath(opts.expectedCommonDir);
    if (commonDir !== expected) {
      throw new Error(`task worktree ${path} common dir ${commonDir} does not match org repo ${expected}`);
    }
  }
  let backlinkRaw: string;
  try {
    backlinkRaw = readFileSync(join(gitDir, "gitdir"), "utf8").trim();
  } catch {
    throw new Error(`task worktree ${path} gitdir is missing backlink`);
  }
  const backlink = canonicalPath(isAbsolute(backlinkRaw) ? backlinkRaw : resolve(gitDir, backlinkRaw));
  if (backlink !== canonicalPath(gitEntry)) {
    throw new Error(`task worktree ${path} gitdir backlink points elsewhere`);
  }
  const top = tryGit(path, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || canonicalPath(top.stdout) !== canonicalPath(path)) {
    throw new Error(`task worktree ${path} top-level check failed`);
  }
  const list = tryGit(path, ["--git-dir", commonDir, "worktree", "list", "--porcelain"]);
  if (!list.ok) throw new Error(`task worktree ${path} registration cannot be read: ${list.error}`);
  const registered = list.stdout
    .split(/\r?\n/)
    .some(
      (line) =>
        line.startsWith("worktree ") &&
        canonicalPath(line.slice("worktree ".length).trim()) === canonicalPath(path)
    );
  if (!registered) throw new Error(`task worktree ${path} is not registered in ${commonDir}`);
  const head = tryGit(path, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!head.ok) throw new Error(`task worktree ${path} has no resolvable HEAD`);
  if (opts.commitSha !== undefined) {
    const sha = String(opts.commitSha).trim();
    if (!/^[0-9a-f]{40}$/i.test(sha) && !/^[0-9a-f]{64}$/i.test(sha)) {
      throw new Error(`task worktree ${path} returned invalid commit ${sha}`);
    }
    const resolved = tryGit(path, ["cat-file", "-e", `${sha}^{commit}`]);
    if (!resolved.ok) throw new Error(`task worktree ${path} commit ${sha} does not resolve`);
  }
}
