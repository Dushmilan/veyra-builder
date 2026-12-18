import { getDb } from "./db";

/** Keep the latest `generate` job payload bounded like worker/generate.ts. */
const JOB_ERROR_EXCERPT = 2000;

interface JobRow {
  id: number;
  payload_json: string;
}

function parsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Corrupt payload never blocks job bookkeeping.
  }
  return {};
}

function writePayload(jobId: number, payload: Record<string, unknown>): void {
  getDb()
    .prepare("UPDATE jobs SET payload_json = ? WHERE id = ?")
    .run(JSON.stringify(payload), jobId);
}

/** Link a `generate` job to the iteration created for it. */
export function linkGenerationJobToIteration(jobId: number, iterationId: number): void {
  const db = getDb();
  const row = db
    .prepare("SELECT id, payload_json FROM jobs WHERE id = ?")
    .get(jobId) as JobRow | undefined;
  if (!row) return;
  const payload = parsePayload(row.payload_json);
  payload.iterationId = iterationId;
  writePayload(jobId, payload);
}

/**
 * Mirror an iteration's lifecycle onto its `generate` job. Legacy jobs
 * (created before jobs carried `iterationId`) are matched by slug and
 * linked on first sync. Returns the synced job id, or null when none
 * exists (for example an iteration started via feedback, not generate).
 */
export function syncGenerationJobForIteration(
  iterationId: number,
  slug: string,
  status: "running" | "done" | "failed",
  error?: string | null
): number | null {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, payload_json FROM jobs WHERE kind = 'generate' ORDER BY id DESC")
    .all() as JobRow[];

  let target: JobRow | null = null;
  let legacy: JobRow | null = null;
  for (const row of rows) {
    const payload = parsePayload(row.payload_json);
    if (payload.iterationId === iterationId) {
      target = row;
      break;
    }
    if (
      !legacy &&
      payload.slug === slug &&
      (payload.iterationId === undefined || payload.iterationId === null)
    ) {
      legacy = row;
    }
  }
  target ??= legacy;
  if (!target) return null;

  const payload = parsePayload(target.payload_json);
  payload.iterationId = iterationId;
  if (status === "failed") {
    payload.error = (error ?? "").slice(0, JOB_ERROR_EXCERPT);
  } else {
    delete payload.error;
  }
  db.prepare("UPDATE jobs SET status = ?, payload_json = ? WHERE id = ?").run(
    status,
    JSON.stringify(payload),
    target.id
  );
  return target.id;
}
