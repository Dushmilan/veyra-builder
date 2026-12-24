import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Filesystem-truth mutation telemetry.
 *
 * Tool category is not reliable evidence of a file edit: shell heredocs,
 * `python - <<EOF`, `sed -i`, patch and tee all mutate files without invoking
 * an edit tool. This watcher snapshots the worktree's git-visible state before
 * and during an agent turn and attributes observed content changes
 * independently of the tool name. Ignored build/dependency artifacts are not
 * reported (git respects .gitignore).
 */

export interface WorkspaceFileState {
  fingerprint: string;
  size: number;
}

export interface WorkspaceSnapshot {
  head: string | null;
  /** Dirty/untracked paths relative to HEAD (or all if head is null). */
  files: Record<string, WorkspaceFileState>;
  error?: string;
}

export interface MutationEvent {
  /** Milliseconds since watcher start. */
  atMs: number;
  observedAt: string;
  paths: string[];
  added: string[];
  modified: string[];
  deleted: string[];
}

export interface SnapshotOptions {
  gitBinary?: string;
  timeoutMs?: number;
}

function gitText(
  root: string,
  args: string[],
  opts: SnapshotOptions
): string {
  return execFileSync(opts.gitBinary ?? "git", ["-C", root, ...args], {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 5000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function fingerprintFile(path: string): WorkspaceFileState | null {
  if (!existsSync(path)) return null;
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    // Symlinks and submodules are represented by type/size metadata only.
    return { fingerprint: `nonfile:${stat.isDirectory() ? "dir" : "other"}:${stat.size}`, size: stat.size };
  }
  // Large build artifacts are fingerprinted by size/mtime to keep polling cheap.
  if (stat.size > 2 * 1024 * 1024) {
    return {
      fingerprint: `stat:${stat.size}:${Math.trunc(stat.mtimeMs)}`,
      size: stat.size,
    };
  }
  try {
    const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
    return { fingerprint: hash, size: stat.size };
  } catch {
    return { fingerprint: `unreadable:${stat.size}`, size: stat.size };
  }
}

/**
 * Snapshot git-visible worktree changes (dirty tracked files + untracked
 * non-ignored files). Reads file content hashes so a touch-only mtime change
 * is not mistaken for a mutation and a same-size rewrite is detected.
 */
export function snapshotWorkspace(
  root: string,
  opts: SnapshotOptions = {}
): WorkspaceSnapshot {
  let head: string | null = null;
  try {
    head = gitText(root, ["rev-parse", "HEAD"], opts).trim() || null;
  } catch {
    head = null;
  }
  let status = "";
  try {
    status = gitText(
      root,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      opts
    );
  } catch (error) {
    return {
      head,
      files: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const records = status.split("\0").filter((record) => record.length > 0);
  const files: Record<string, WorkspaceFileState> = {};
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    if (record.length < 4) continue;
    const xy = record.slice(0, 2);
    const path = record.slice(3);
    if (!path) continue;
    const state = fingerprintFile(join(root, path));
    files[path] = state ?? { fingerprint: "deleted", size: 0 };
    // Renames/copies include the original path as the next NUL record.
    if (xy.includes("R") || xy.includes("C")) i += 1;
  }
  return { head, files };
}

function sameState(a: WorkspaceFileState | undefined, b: WorkspaceFileState | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.fingerprint === b.fingerprint && a.size === b.size;
}

/** Compare two snapshots and describe actual file mutations. */
export function diffWorkspaceSnapshots(
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  atMs = 0,
  observedAt: string = new Date().toISOString()
): MutationEvent | null {
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const path of [...paths].sort()) {
    const b = before.files[path];
    const a = after.files[path];
    if (sameState(b, a)) continue;
    if (!a) deleted.push(path);
    else if (!b) added.push(path);
    else modified.push(path);
  }
  const changed = [...added, ...modified, ...deleted];
  if (changed.length === 0) return null;
  return { atMs, observedAt, paths: changed, added, modified, deleted };
}

export interface MutationWatcherOptions extends SnapshotOptions {
  intervalMs?: number;
  now?: () => number;
  snapshot?: (root: string) => WorkspaceSnapshot;
  onMutation?: (event: MutationEvent) => void;
}

/**
 * Polling workspace watcher. `poll()` is synchronous and safe to call from a
 * timer or manually; `stop()` performs a final poll so last-moment mutations
 * are captured.
 */
export class WorkspaceMutationWatcher {
  private readonly root: string;
  private readonly opts: MutationWatcherOptions;
  private readonly snapshotFn: (root: string) => WorkspaceSnapshot;
  private readonly now: () => number;
  private last: WorkspaceSnapshot;
  private startedAt: number;
  private timer: NodeJS.Timeout | null = null;
  private readonly events: MutationEvent[] = [];
  private stopped = false;

  constructor(root: string, opts: MutationWatcherOptions = {}) {
    this.root = root;
    this.opts = opts;
    this.snapshotFn = opts.snapshot ?? ((r) => snapshotWorkspace(r, opts));
    this.now = opts.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.last = this.snapshotFn(root);
  }

  start(): void {
    if (this.timer || this.stopped) return;
    const interval = Math.max(50, this.opts.intervalMs ?? 500);
    this.timer = setInterval(() => {
      try {
        this.poll();
      } catch {
        // Telemetry must never crash the agent run.
      }
    }, interval);
    this.timer.unref?.();
  }

  /** Poll now and record any new mutation since the previous snapshot. */
  poll(): MutationEvent | null {
    if (this.stopped) return null;
    const next = this.snapshotFn(this.root);
    const event = diffWorkspaceSnapshots(
      this.last,
      next,
      Math.max(0, this.now() - this.startedAt),
      new Date().toISOString()
    );
    this.last = next;
    if (event) {
      this.events.push(event);
      try {
        this.opts.onMutation?.(event);
      } catch {
        // Listener failures are isolated from telemetry.
      }
    }
    return event;
  }

  stop(): MutationEvent[] {
    if (!this.stopped) {
      try {
        this.poll();
      } catch {
        // Ignore final snapshot failure.
      }
      this.stopped = true;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    return [...this.events];
  }

  eventsSeen(): MutationEvent[] {
    return [...this.events];
  }
}

export function mutationPaths(events: MutationEvent[]): string[] {
  return [...new Set(events.flatMap((event) => event.paths))].sort();
}
