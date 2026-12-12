import { getDb } from "../lib/db";

export interface Job {
  id: number;
  kind: string;
  payload_json: string;
  status: string;
}

/** Claim the oldest queued job (single worker take). Returns null when idle. */
export function claimNextJob(): Job | null {
  const db = getDb();
  const row = db
    .prepare("SELECT id, kind, payload_json, status FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 1")
    .get() as Job | undefined;
  if (!row) return null;
  db.prepare("UPDATE jobs SET status = 'running', claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(row.id);
  return { ...row, status: "running" };
}

/** Mark a job terminal. Full dispatch (agent/validate/publish/...) lands in later tasks. */
export function finishJob(id: number, status: "done" | "failed"): void {
  getDb().prepare("UPDATE jobs SET status = ? WHERE id = ?").run(status, id);
}

if (require.main === module) {
  // Skeleton loop: claim one job per tick, no-op dispatch for now.
  const job = claimNextJob();
  if (!job) {
    console.log("worker: idle, no queued jobs");
  } else {
    console.log(`worker: claimed job ${job.id} (${job.kind}) — no handler yet`);
    finishJob(job.id, "done");
  }
}
