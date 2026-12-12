import { getDb } from "./db";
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
}

export interface OrgLoopStatus {
  generation: { status: string; jobId: number | null; error: string | null };
  iteration: LoopIterationStatus | null;
  activeVersion: number | null;
}

/** Latest `customization_iterations` row for one org (null when none). */
export function latestIterationFor(organizationId: number): LoopIterationStatus | null {
  const row = getDb()
    .prepare(
      "SELECT id, status, version_id AS versionId, error FROM customization_iterations WHERE organization_id = ? ORDER BY id DESC LIMIT 1"
    )
    .get(organizationId) as LoopIterationStatus | undefined;
  return row ?? null;
}

/** Latest generation/iteration/job state for one org slug. */
export function orgLoopStatus(slug: string): OrgLoopStatus {
  const generation = getGenerationStatus(slug);
  const org = getOrganization(slug);
  const iteration = org ? latestIterationFor(org.id) : null;
  const activeVersion = listVersions(slug).find((v) => v.isActive)?.id ?? null;
  return { generation, iteration, activeVersion };
}
