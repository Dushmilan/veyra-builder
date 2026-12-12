import { getDb, runMigrations } from "../lib/db";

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

// ESM/CJS-safe main guard (works under tsx, ts-node, and plain node
// regardless of module resolution): run only when this file is the entrypoint.
if ((process.argv[1] ?? "").replace(/\\/g, "/").endsWith("worker/index.ts")) {
  // Skeleton loop: claim one job per tick, no-op dispatch for now.
  runMigrations();
  const job = claimNextJob();
  if (!job) {
    console.log("worker: idle, no queued jobs");
  } else {
    console.log(`worker: claimed job ${job.id} (${job.kind}) — no handler yet`);
    finishJob(job.id, "done");
  }
}
