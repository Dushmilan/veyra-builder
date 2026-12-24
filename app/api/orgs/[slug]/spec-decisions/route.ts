import { getDb, runMigrations } from "../../../../../lib/db";
import {
  getBlockingSpecDecisions,
  getSpecProvenance,
  resolveSpecDecision,
} from "../../../../../lib/spec-provenance-store";
import type { ProvenanceOrigin } from "../../../../../lib/app-spec-contract";

/**
 * Operator resolution surface for App Spec provenance decisions.
 *
 * GET  /api/orgs/[slug]/spec-decisions
 *   -> { revisionId, provenance, blocking }
 * POST /api/orgs/[slug]/spec-decisions
 *   body { path, origin?, evidence?, resolvedBy?, resolvedAt? }
 *   -> resolves one blocking (inferred/unresolved) decision on the latest
 *      brief revision and returns the updated provenance + remaining blockers.
 *
 * The Builder is a localhost single-operator console, matching the other
 * org-scoped API routes. Responses never include credentials or brief prose.
 */

function json(data: unknown, status: number): Response {
  return Response.json(data, { status });
}

function orgBySlug(slug: string): { id: number } | undefined {
  runMigrations();
  return getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as
    | { id: number }
    | undefined;
}

function latestRevisionId(orgId: number): number | null {
  const row = getDb()
    .prepare(
      "SELECT id FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision DESC LIMIT 1"
    )
    .get(orgId) as { id: number } | undefined;
  return row?.id ?? null;
}

export async function GET(
  _req: Request,
  context: { params: Promise<{ slug: string }> }
): Promise<Response> {
  const { slug } = await context.params;
  const org = orgBySlug(slug);
  if (!org) return json({ error: `unknown organization ${JSON.stringify(slug)}` }, 404);
  const revisionId = latestRevisionId(org.id);
  if (revisionId === null) {
    return json({ revisionId: null, provenance: null, blocking: [] }, 200);
  }
  return json(
    {
      revisionId,
      provenance: getSpecProvenance(revisionId),
      blocking: getBlockingSpecDecisions(revisionId),
    },
    200
  );
}

export async function POST(
  req: Request,
  context: { params: Promise<{ slug: string }> }
): Promise<Response> {
  const { slug } = await context.params;
  const org = orgBySlug(slug);
  if (!org) return json({ error: `unknown organization ${JSON.stringify(slug)}` }, 404);
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  const body = (raw ?? {}) as Record<string, unknown>;
  if (typeof body.path !== "string" || body.path.trim().length === 0) {
    return json({ error: "path is required" }, 400);
  }
  const revisionId =
    typeof body.revisionId === "number" && Number.isInteger(body.revisionId)
      ? body.revisionId
      : latestRevisionId(org.id);
  if (revisionId === null) {
    return json({ error: "organization has no brief revision" }, 404);
  }
  const revisionOwner = getDb()
    .prepare("SELECT organization_id FROM customization_brief_revisions WHERE id = ?")
    .get(revisionId) as { organization_id: number } | undefined;
  if (!revisionOwner || revisionOwner.organization_id !== org.id) {
    return json({ error: `unknown brief revision ${revisionId} for this organization` }, 404);
  }
  const resolvedBy =
    typeof body.resolvedBy === "string" && body.resolvedBy.trim().length > 0
      ? body.resolvedBy.trim()
      : "operator";
  const origin =
    body.origin === "customer_stated" || body.origin === "operator_confirmed"
      ? (body.origin as ProvenanceOrigin)
      : undefined;
  const evidence = typeof body.evidence === "string" ? body.evidence : undefined;
  if (origin === "customer_stated" && (!evidence || evidence.trim().length === 0)) {
    return json({ error: "customer_stated resolution requires evidence" }, 400);
  }
  try {
    const provenance = resolveSpecDecision(revisionId, body.path.trim(), {
      resolvedBy,
      ...(origin ? { origin } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      ...(typeof body.resolvedAt === "string" ? { resolvedAt: body.resolvedAt } : {}),
    });
    return json(
      {
        revisionId,
        provenance,
        blocking: getBlockingSpecDecisions(revisionId),
      },
      200
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = /unknown spec decision|unknown brief revision/.test(message)
      ? 404
      : /not blocking|requires/.test(message)
        ? 409
        : 400;
    return json({ error: message }, status);
  }
}
