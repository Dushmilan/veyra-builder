import { getDb, runMigrations } from "../../../lib/db";
import {
  ScreenshotUploadError,
  validateFeedbackScreenshot,
} from "../../../lib/feedback-screenshots";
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
 * A screenshot job is enqueued per item for the Playwright worker, unless
 * the caller attached an upload (then the item already has its image).
 *
 * Uploads ride as multipart/form-data: the same text fields plus an optional
 * `screenshot` file (PNG/JPEG magic only, 5 MiB cap, server-chosen filename
 * `data/feedback/<slug>/<id>.<ext>`). Wrong magic → 400
 * `invalid_screenshot_type`, oversize → 413 `screenshot_too_large`, storage
 * failure → 500 with no half-written row. The JSON flow below is unchanged.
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
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    return postMultipart(req);
  }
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

/**
 * Multipart variant of POST: same text fields (read as strings) plus an
 * optional `screenshot` file. An empty file part (plain form submit with no
 * file chosen) counts as no upload — the file-less flow stays unchanged.
 */
async function postMultipart(req: Request): Promise<Response> {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ error: "invalid multipart body" }, 400);
  }
  const text: Record<string, unknown> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") text[key] = value;
  }
  if (typeof text.slug !== "string" || text.slug.length === 0) {
    return json({ error: "slug is required" }, 400);
  }
  const file = form.get("screenshot");
  let screenshot: { bytes: Buffer; filename?: string } | null = null;
  if (file instanceof File && file.size > 0) {
    const bytes = Buffer.from(await file.arrayBuffer());
    try {
      validateFeedbackScreenshot(bytes, file.name);
    } catch (err) {
      if (err instanceof ScreenshotUploadError) {
        if (err.code === "screenshot_too_large") return json({ error: err.code }, 413);
        return json({ error: err.code }, 400);
      }
      throw err;
    }
    screenshot = { bytes, filename: file.name };
  }
  let parsed;
  try {
    parsed = parseFeedbackBody(text);
  } catch (err) {
    return json({ error: (err as Error).message }, 400);
  }
  if (parsed.message.trim().length === 0) {
    return json({ error: "feedback message must not be empty" }, 400);
  }
  if (!orgExists(text.slug)) {
    return json({ error: `unknown organization ${JSON.stringify(text.slug)}` }, 404);
  }
  try {
    const { id } = submitFeedback({
      slug: text.slug,
      page: parsed.page,
      target: parsed.target,
      bbox: parsed.bboxJson,
      viewport: parsed.viewportJson,
      message: parsed.message,
      category: parsed.category,
      screenshot,
    });
    return json({ id }, 201);
  } catch (err) {
    if (err instanceof ScreenshotUploadError) {
      if (err.code === "screenshot_too_large") return json({ error: err.code }, 413);
      if (err.code === "screenshot_storage_failed") return json({ error: err.code }, 500);
      return json({ error: err.code }, 400);
    }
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
