import { getDb, runMigrations } from "./db";
import { getOrganization } from "./orgs";
import { getGenerationStatus } from "../worker/generate";
import { listVersions } from "../worker/iterations";

/**
 * Shared loop-status reader behind the org dashboard poller
 * (`app/api/orgs/[slug]/status/route.ts`). Plain module (NOT "use server":
 * App Router server-action modules may only export async functions).
 */

export interface LoopIterationStatus {
  id: number;
  status: string;
  versionId: number | null;
  error: string | null;
  /** Current pipeline stage (plan/implement/gates/stage/capture/review/promote), or null. */
  phase: string | null;
  /** Current pipeline attempt (0 = original, 1–2 = corrections). */
  attempt: number;
  /** True while the iteration awaits an operator decision post-escalation. */
  escalated: boolean;
  /** True while the iteration is paused after an infrastructure failure. */
  paused: boolean;
}

export interface OrgLoopStatus {
  generation: { status: string; jobId: number | null; error: string | null };
  iteration: LoopIterationStatus | null;
  activeVersion: number | null;
}

/** Latest `customization_iterations` row for one org (null when none). */
export function latestIterationFor(organizationId: number): LoopIterationStatus | null {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT id, status, version_id AS versionId, error, phase, attempt
       FROM customization_iterations WHERE organization_id = ? ORDER BY id DESC LIMIT 1`
    )
    .get(organizationId) as
    | (LoopIterationStatus & { escalated?: unknown; paused?: unknown })
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    versionId: row.versionId,
    error: row.error,
    phase: row.phase ?? null,
    attempt: typeof row.attempt === "number" ? row.attempt : 0,
    escalated: row.status === "escalated",
    paused: row.status === "paused",
  };
}

/** Latest generation/iteration/job state for one org slug. */
export function orgLoopStatus(slug: string): OrgLoopStatus {
  const generation = getGenerationStatus(slug);
  const org = getOrganization(slug);
  const iteration = org ? latestIterationFor(org.id) : null;
  const activeVersion = listVersions(slug).find((v) => v.isActive)?.id ?? null;
  return { generation, iteration, activeVersion };
}
