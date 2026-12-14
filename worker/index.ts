import { getDb, runMigrations } from "../lib/db";
import { reconcileOnStartup, recoverySummary, type RecoveryResult } from "./recovery";

export interface Job {
  id: number;
  kind: string;
  payload_json: string;
  status: string;
}

/** Claim the oldest queued job atomically (single UPDATE...RETURNING). Returns null when idle. */
export function claimNextJob(): Job | null {
  // Screenshot jobs are owned by the iteration pipeline (claimItemScreenshots
  // in worker/iterations.ts) — the daemon has no screenshot handler, so it
  // must leave them queued instead of claiming and dropping them.
  const row = getDb()
    .prepare(
      `UPDATE jobs SET status = 'running', claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND kind != 'screenshot' ORDER BY id LIMIT 1)
       RETURNING id, kind, payload_json, status`
    )
    .get() as Job | undefined;
  return row ?? null;
}

/** Mark a job terminal. Full dispatch (agent/validate/publish/...) lands in later tasks. */
export function finishJob(id: number, status: "done" | "failed"): void {
  getDb().prepare("UPDATE jobs SET status = ? WHERE id = ?").run(status, id);
}

export interface WorkerEntrypointDeps {
  reconcile?: () => Promise<RecoveryResult>;
  claim?: () => Job | null;
}

/** Real worker boot: migrations → reconcile dead-process state → claim. */
export async function runWorkerEntrypoint(deps: WorkerEntrypointDeps = {}): Promise<void> {
  runMigrations();
  // This ordering is safety-critical: no newly claimed work can be mistaken
  // for a stranded running iteration, and stranded rows are paused before any
  // claim loop starts. Reconciliation never resumes them automatically.
  const recovery = await (deps.reconcile ?? reconcileOnStartup)();
  console.log(`worker: recovery ${recoverySummary(recovery)}`);
  const job = (deps.claim ?? claimNextJob)();
  if (!job) {
    console.log("worker: idle, no queued jobs");
  } else {
    console.log(`worker: claimed job ${job.id} (${job.kind}) — no handler yet`);
    finishJob(job.id, "done");
  }
}

// ESM/CJS-safe main guard (works under tsx, ts-node, and plain node
// regardless of module resolution): run only when this file is the entrypoint.
if ((process.argv[1] ?? "").replace(/\\/g, "/").endsWith("worker/index.ts")) {
  void runWorkerEntrypoint().catch((err) => {
    console.error("worker: boot failed", err);
    process.exitCode = 1;
  });
}
