import { readFile } from "node:fs/promises";
import { getDb, runMigrations } from "../../../../../lib/db";
import {
  ScreenshotUploadError,
  resolveStoredScreenshotPath,
  screenshotContentType,
  validateFeedbackScreenshot,
  writeFeedbackScreenshot,
} from "../../../../../lib/feedback-screenshots";

/**
 * Screenshot serving + upload attach for one feedback item.
 *
 * GET serves the customer upload (`feedback_items.screenshot_path`) when
 * present, else falls back to the latest Playwright `feedback_attachments`
 * row (legacy behavior, unchanged). An optional `?slug=` scopes the lookup:
 * the id must belong to that org's feedback or the answer is 404 — never
 * 403, per the tenant-isolation convention (cross-org reads fail exactly
 * like missing rows).
 *
 * POST attaches a multipart `screenshot` file to an existing item (same PNG/
 * JPEG magic, 5 MiB cap, server-chosen filename; optional `slug` field or
 * `?slug=` scopes the same way). Storage failures answer 500 with the row
 * untouched.
 */

type RouteContext = {
  params: { id: string } | Promise<{ id: string }>;
};

function badId(id: string): boolean {
  return !/^\d+$/.test(id);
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

function slugMismatch(req: Request, feedbackId: number): boolean {
  const url = new URL(req.url);
  const slug = url.searchParams.get("slug");
  if (slug === null) return false;
  return orgSlugFor(feedbackId) !== slug;
}

export async function GET(req: Request, ctx: RouteContext): Promise<Response> {
  // Trust boundary: same localhost single-operator assumption as
  // app/api/feedback/route.ts — loopback reachability is the check. If this
  // server ever binds beyond loopback, authenticate first.
  const { id } = await ctx.params;
  if (badId(id)) {
    return Response.json({ error: `invalid feedback id ${JSON.stringify(id)}` }, { status: 400 });
  }
  const feedbackId = Number(id);
  runMigrations();
  const item = getDb()
    .prepare("SELECT screenshot_path FROM feedback_items WHERE id = ?")
    .get(feedbackId) as { screenshot_path: string | null } | undefined;
  if (!item) {
    return Response.json({ error: `unknown feedback id ${id}` }, { status: 404 });
  }
  if (slugMismatch(req, feedbackId)) {
    return Response.json({ error: `unknown feedback id ${id}` }, { status: 404 });
  }
  if (item.screenshot_path) {
    const abs = resolveStoredScreenshotPath(item.screenshot_path);
    if (abs) {
      try {
        const bytes = await readFile(abs);
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            "content-type": screenshotContentType(item.screenshot_path),
            "cache-control": "private, max-age=60",
          },
        });
      } catch {
        // Fall through to the legacy attachment lookup below.
      }
    }
    return Response.json({ error: `screenshot file missing for feedback ${id}` }, { status: 404 });
  }
  const row = getDb()
    .prepare(
      `SELECT path FROM feedback_attachments
       WHERE feedback_id = ? AND kind = 'screenshot'
       ORDER BY id DESC LIMIT 1`
    )
    .get(feedbackId) as { path: string } | undefined;
  if (!row) {
    return Response.json({ error: `no screenshot for feedback ${id}` }, { status: 404 });
  }
  try {
    const bytes = await readFile(row.path);
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { "content-type": "image/png", "cache-control": "private, max-age=60" },
    });
  } catch {
    return Response.json({ error: `screenshot file missing for feedback ${id}` }, { status: 404 });
  }
}

export async function POST(req: Request, ctx: RouteContext): Promise<Response> {
  // Trust boundary: same localhost single-operator assumption as GET above.
  const { id } = await ctx.params;
  if (badId(id)) {
    return Response.json({ error: `invalid feedback id ${JSON.stringify(id)}` }, { status: 400 });
  }
  const feedbackId = Number(id);
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return Response.json({ error: "invalid multipart body" }, { status: 400 });
  }
  const file = form.get("screenshot");
  if (!(file instanceof File) || file.size === 0) {
    return Response.json({ error: "screenshot is required" }, { status: 400 });
  }
  runMigrations();
  const owner = orgSlugFor(feedbackId);
  if (!owner) {
    return Response.json({ error: `unknown feedback id ${id}` }, { status: 404 });
  }
  const url = new URL(req.url);
  const claimed = url.searchParams.get("slug") ?? (typeof form.get("slug") === "string" ? (form.get("slug") as string) : null);
  if (claimed !== null && claimed !== owner) {
    return Response.json({ error: `unknown feedback id ${id}` }, { status: 404 });
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  try {
    validateFeedbackScreenshot(bytes, file.name);
  } catch (err) {
    if (err instanceof ScreenshotUploadError) {
      if (err.code === "screenshot_too_large") {
        return Response.json({ error: err.code }, { status: 413 });
      }
      return Response.json({ error: err.code }, { status: 400 });
    }
    throw err;
  }
  try {
    const rel = writeFeedbackScreenshot(owner, feedbackId, bytes);
    getDb().prepare("UPDATE feedback_items SET screenshot_path = ? WHERE id = ?").run(rel, feedbackId);
    return Response.json({ screenshot_path: rel }, { status: 200 });
  } catch (err) {
    if (err instanceof ScreenshotUploadError) {
      return Response.json({ error: "screenshot_storage_failed" }, { status: 500 });
    }
    throw err;
  }
}
