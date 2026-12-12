import { getDb, runMigrations } from "../../../lib/db";
import {
  getFeedback,
  isFeedbackStatus,
  listFeedback,
  parseFeedbackBody,
  submitFeedback,
  transitionFeedback,
  type FeedbackStatus,
} from "../../../lib/feedback";

/**
 * Task 8 feedback transport (operator side).
 *
 * POST /api/feedback accepts the same body as the preview overlay's
 * same-origin POST (`{message, page_url, user_agent}` plus the extended
 * `{page, target, bbox, viewport, category}` fields) and stamps
 * org + ACTIVE preview_version_id server-side from the routing table —
 * client-supplied organization/version ids are not read, never trusted.
 * A screenshot job is enqueued per item for the Playwright worker.
 */

function json(data: unknown, status: number): Response {
  return Response.json(data, { status });
}

function orgExists(slug: string): boolean {
  runMigrations();
  const row = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug);
  return row !== undefined;
}

export async function POST(req: Request): Promise<Response> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  const body = (raw ?? {}) as Record<string, unknown>;
  if (typeof body.slug !== "string" || body.slug.length === 0) {
    return json({ error: "slug is required" }, 400);
  }
  let parsed;
  try {
    parsed = parseFeedbackBody(body);
  } catch (err) {
    // parseFeedbackBody only rejects client-controlled input (length caps).
    return json({ error: (err as Error).message }, 400);
  }
  if (parsed.message.trim().length === 0) {
    return json({ error: "feedback message must not be empty" }, 400);
  }
  if (!orgExists(body.slug)) {
    return json({ error: `unknown organization ${JSON.stringify(body.slug)}` }, 404);
  }
  try {
    const { id } = submitFeedback({
      slug: body.slug,
      page: parsed.page,
      target: parsed.target,
      bbox: parsed.bboxJson,
      viewport: parsed.viewportJson,
      message: parsed.message,
      category: parsed.category,
    });
    return json({ id }, 201);
  } catch (err) {
    if (/no live preview route/.test((err as Error).message)) {
      return json({ error: "no active preview version for this organization" }, 409);
    }
    throw err;
  }
}

export async function GET(req: Request): Promise<Response> {
  // Trust boundary: the Builder is a strictly localhost, single-operator
  // console (multi-user auth is an explicit non-goal of the approved
  // design), so loopback reachability IS the authorization check for this
  // read. If this server ever binds beyond loopback, authenticate first.
  const url = new URL(req.url);
  const slug = url.searchParams.get("slug") ?? undefined;
  const statusParam = url.searchParams.get("status") ?? undefined;
  if (statusParam !== undefined && !isFeedbackStatus(statusParam)) {
    return json({ error: `unknown feedback status ${JSON.stringify(statusParam)}` }, 400);
  }
  const filter: { slug?: string; status?: FeedbackStatus } = {};
  if (slug !== undefined) filter.slug = slug;
  if (statusParam !== undefined) filter.status = statusParam as FeedbackStatus;
  const feedback = listFeedback(filter);
  return json({ feedback }, 200);
}

export async function PATCH(req: Request): Promise<Response> {
  // Trust boundary: the Builder is a strictly localhost, single-operator
  // console (multi-user auth is an explicit non-goal of the approved
  // design), so loopback reachability IS the authorization check for this
  // mutation. If this server ever binds beyond loopback, authenticate first.
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  const body = (raw ?? {}) as Record<string, unknown>;
  if (typeof body.id !== "number") {
    return json({ error: "numeric id is required" }, 400);
  }
  if (!isFeedbackStatus(body.status)) {
    return json({ error: `unknown feedback status ${JSON.stringify(body.status)}` }, 400);
  }
  const current = getFeedback(body.id);
  if (!current) return json({ error: `unknown feedback id ${body.id}` }, 404);
  try {
    const updated = transitionFeedback(body.id, body.status);
    return json({ feedback: updated }, 200);
  } catch (err) {
    if (/illegal feedback transition/.test((err as Error).message)) {
      return json({ error: (err as Error).message }, 409);
    }
    throw err;
  }
}
