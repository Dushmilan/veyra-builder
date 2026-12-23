import { getDb, runMigrations } from "../../../../../lib/db";
import {
  getEffectiveRequirement,
  recordClarificationAnswer,
} from "../../../../../lib/requirement-store";

/**
 * Answer one clarification on a feedback item's structured requirement.
 *
 * POST /api/feedback/[id]/clarification with `{clarificationId, answer}`
 * (optional `?slug=` or `slug` field scopes the item to its org; a mismatch
 * answers 404 like a missing row, same tenant-isolation convention as the
 * screenshot route). Recorded answers become `confirmed` statements in the
 * requirement, so a retried iteration sees what the customer actually said.
 *
 * Response: `{ requirement }` (the updated structured requirement).
 * Errors: unknown feedback/clarification → 404, already answered → 409,
 * malformed/empty answer → 400.
 */

type RouteContext = {
  params: { id: string } | Promise<{ id: string }>;
};

function json(data: unknown, status: number): Response {
  return Response.json(data, { status });
}

function orgSlugFor(feedbackId: number): string | null {
  const row = getDb()
    .prepare(
      `SELECT o.slug AS slug FROM feedback_items f
       JOIN organizations o ON o.id = f.organization_id
       WHERE f.id = ?`
    )
    .get(feedbackId) as { slug: string } | undefined;
  return row?.slug ?? null;
}

export async function POST(req: Request, ctx: RouteContext): Promise<Response> {
  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) {
    return json({ error: `invalid feedback id ${JSON.stringify(id)}` }, 400);
  }
  const feedbackId = Number(id);
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  const body = (raw ?? {}) as Record<string, unknown>;
  if (typeof body.clarificationId !== "string" || body.clarificationId.trim().length === 0) {
    return json({ error: "clarificationId is required" }, 400);
  }
  if (typeof body.answer !== "string") {
    return json({ error: "answer must be a string" }, 400);
  }
  runMigrations();
  const ownerSlug = orgSlugFor(feedbackId);
  if (!ownerSlug) {
    return json({ error: `unknown feedback id ${id}` }, 404);
  }
  const url = new URL(req.url);
  const claimed =
    url.searchParams.get("slug") ??
    (typeof body.slug === "string" ? body.slug : null);
  if (claimed !== null && claimed !== ownerSlug) {
    return json({ error: `unknown feedback id ${id}` }, 404);
  }
  if (!getEffectiveRequirement("feedback", feedbackId)) {
    return json({ error: `no structured requirement for feedback ${feedbackId}` }, 404);
  }
  try {
    const requirement = recordClarificationAnswer({
      subjectKind: "feedback",
      subjectId: feedbackId,
      clarificationId: body.clarificationId.trim(),
      answer: body.answer,
    });
    return json({ requirement }, 200);
  } catch (err) {
    const message = (err as Error).message;
    if (/unknown clarification/.test(message)) {
      return json({ error: message }, 404);
    }
    if (/already answered/.test(message)) {
      return json({ error: message }, 409);
    }
    if (/must not be empty|exceeds|must be a/.test(message)) {
      return json({ error: message }, 400);
    }
    throw err;
  }
}
