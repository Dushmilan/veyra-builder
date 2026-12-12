import { getDb, runMigrations } from "./db";
import { killProcessGroup } from "./sandbox";

/** Token counts for one (sub)agent turn. Children roll into the parent. */
export interface ChildUsage {
  input: number;
  output: number;
}

export interface TokenUsage {
  input: number;
  output: number;
  total?: number;
  children?: ChildUsage[];
}

export interface NormalizedUsage {
  input: number;
  output: number;
  total: number;
}

/**
 * Roll child-session usage into the parent: input/output are summed with
 * all children, and total defaults to that sum (an explicit total is kept).
 * Downstream tasks 9-10 consume ledgerTotal(); keep the shapes in sync.
 */
export function normalizeUsage(usage: TokenUsage): NormalizedUsage {
  const children = usage.children ?? [];
  const childInput = children.reduce((sum, c) => sum + (Number(c.input) || 0), 0);
  const childOutput = children.reduce((sum, c) => sum + (Number(c.output) || 0), 0);
  const input = (Number(usage.input) || 0) + childInput;
  const output = (Number(usage.output) || 0) + childOutput;
  return { input, output, total: usage.total ?? input + output };
}

/**
 * Reserve `n` tokens against a customization session: appends a `reserve`
 * ledger row (append-only; never UPDATE/DELETE) and bumps the session's
 * running reserved counter. Returns the ledger row id.
 */
export function reserveTokens(sessionId: number, n: number): number {
  runMigrations();
  const db = getDb();
  const tx = db.transaction((sid: number, count: number) => {
    const row = db
      .prepare(
        "INSERT INTO session_token_ledger (session_id, kind, input_tokens, output_tokens) VALUES (?, 'reserve', ?, 0) RETURNING id"
      )
      .get(sid, Math.max(0, Math.ceil(count))) as { id: number };
    db.prepare(
      "UPDATE customization_sessions SET tokens_reserved = tokens_reserved + ? WHERE id = ?"
    ).run(Math.max(0, Math.ceil(count)), sid);
    return row.id;
  });
  return tx(sessionId, n);
}

/**
 * Record observed usage for an agent run: appends an `actual` ledger row
 * against the run's session (children already rolled in via
 * normalizeUsage) and stamps the normalized totals onto
 * agent_runs.usage_json. Returns the normalized usage.
 */
export function recordActual(runId: number, usage: TokenUsage): NormalizedUsage {
  runMigrations();
  const norm = normalizeUsage(usage);
  const db = getDb();
  const run = db.prepare("SELECT session_id FROM agent_runs WHERE id = ?").get(runId) as
    | { session_id: number | null }
    | undefined;
  if (!run) throw new Error(`unknown agent run ${runId}`);
  if (run.session_id == null) {
    throw new Error(`agent run ${runId} has no session to charge usage against`);
  }
  const tx = db.transaction(() => {
    db.prepare(
      "INSERT INTO session_token_ledger (session_id, kind, input_tokens, output_tokens) VALUES (?, 'actual', ?, ?)"
    ).run(run.session_id, norm.input, norm.output);
    db.prepare("UPDATE agent_runs SET usage_json = ? WHERE id = ?").run(
      JSON.stringify(norm),
      runId
    );
  });
  tx();
  return norm;
}

/** Total tokens (input + output) ever logged for a session. */
export function ledgerTotal(sessionId: number): number {
  runMigrations();
  const row = getDb()
    .prepare(
      "SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total FROM session_token_ledger WHERE session_id = ?"
    )
    .get(sessionId) as { total: number };
  return row.total;
}

/** Mean of the most recent actual run totals; `fallback` when no history. */
export function rollingAvgActual(window = 20, fallback = 2000): number {
  runMigrations();
  const rows = getDb()
    .prepare(
      "SELECT usage_json FROM agent_runs WHERE usage_json != '{}' ORDER BY id DESC LIMIT ?"
    )
    .all(Math.max(1, window)) as { usage_json: string }[];
  if (rows.length === 0) return fallback;
  let sum = 0;
  for (const r of rows) {
    try {
      const u = JSON.parse(r.usage_json) as { total?: number; input?: number; output?: number };
      sum += Number(u.total) || (Number(u.input) || 0) + (Number(u.output) || 0);
    } catch {
      // Corrupt usage_json never blocks an estimate; skip the row.
    }
  }
  return Math.round(sum / rows.length);
}

/**
 * Pre-run budget estimate: prompt size (~4 bytes/token) plus the rolling
 * average of recent actual runs, so repeat prompts converge on reality.
 */
export function estimateTokens(prompt: string, fallbackAvg = 2000, window = 20): number {
  const promptTokens = Math.ceil(Buffer.byteLength(prompt, "utf8") / 4);
  return promptTokens + rollingAvgActual(window, fallbackAvg);
}

export type UsageSample = () => number | Promise<number>;

export interface EnforceOptions {
  /**
   * Kill the whole process GROUP (kill(-pid)) instead of just pid.
   * Use with children spawned `detached: true` (own pgid, e.g. the agent
   * sandbox wrapper) so grandchildren (npm, subagents) die too. With a
   * non-detached pid this falls back to a direct kill via killProcessGroup.
   */
  killGroup?: boolean;
  /** Injectable killer (tests stub the signal delivery). */
  kill?: (pid: number, sig: NodeJS.Signals) => void;
}

/**
 * 15s kill-switch: poll `sample()` every `intervalMs` (default 15s) and
 * SIGKILL the agent the moment sampled usage reaches `budget`. The ticker
 * also stops itself once the process exits. Returns a stop function; the
 * timer is unref'd so it never holds the event loop open.
 *
 * Phase 2.1: group-kill mode (opts.killGroup) takes down the whole sandbox
 * tree — plain pid kill left orphaned grandchildren (npm install, tool
 * servers) holding the worktree and budget.
 *
 * With no sampler the poller is a pure reaper: it just stops tracking when
 * the process exits (runAgent always passes a live sampler).
 */
export function pollUsageAndEnforce(
  pid: number,
  budget: number,
  sample?: UsageSample,
  intervalMs = 15_000,
  opts: EnforceOptions = {}
): () => void {
  let stopped = false;
  const timer = setInterval(() => {
    void tick();
  }, Math.max(1, intervalMs));
  if (typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as unknown as { unref: () => void }).unref();
  }
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      process.kill(pid, 0);
    } catch {
      stop(); // process already gone
      return;
    }
    if (!sample) return;
    let value: number;
    try {
      value = Number(await sample());
    } catch {
      return; // transient sampler failure must not kill the agent
    }
    if (Number.isFinite(value) && value >= budget) {
      try {
        if (opts.kill) {
          opts.kill(pid, "SIGKILL");
        } else if (opts.killGroup) {
          killProcessGroup(pid, "SIGKILL");
        } else {
          process.kill(pid, "SIGKILL");
        }
      } catch {
        // Lost a race with normal exit; nothing to enforce.
      }
      stop();
    }
  }
  void tick(); // immediate check so an already-breached budget kills fast
  return stop;
}
