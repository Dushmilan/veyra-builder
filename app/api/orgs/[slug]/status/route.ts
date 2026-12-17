import { getOrganization } from "../../../../../lib/orgs";
import { ledgerTotal } from "../../../../../lib/tokens";
import { isBudgetExhausted } from "../../../../../worker/release";
import { orgLoopStatus } from "../../../../../lib/loop-status";

/**
 * Task 4: per-org loop status for dashboard polling.
 *
 * Returns `{ generation, iteration, progress, budget: { total, budget,
 * exhausted }, activeVersion }`. Generation/iteration/active-version come
 * from the control-plane SQLite rows (job + iteration tables, active version
 * pointer); `iteration.progress` (mirrored at top-level `progress`) carries
 * live pipeline diagnostics — current stage/attempt, last agent/stage
 * activity, elapsed vs timeout budget, pause reason, candidate version state
 * and resume state — recomputed on every request. `budget.total` is the
 * session ledger total against the open session's `token_budget`. 404 on
 * unknown slugs. Localhost only, no auth.
 */

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  ctx: { params: Promise<{ slug: string }> }
): Promise<Response> {
  const { slug } = await ctx.params;
  const org = getOrganization(slug);
  if (!org) {
    return Response.json({ error: `unknown org ${JSON.stringify(slug)}` }, { status: 404 });
  }
  const { generation, iteration, activeVersion } = orgLoopStatus(slug);
  const total = org.session ? ledgerTotal(org.session.id) : 0;
  return Response.json({
    generation,
    iteration,
    progress: iteration?.progress ?? null,
    budget: {
      total,
      budget: org.session?.token_budget ?? 0,
      exhausted: isBudgetExhausted(slug),
    },
    activeVersion,
  });
}
