import { readFile } from "node:fs/promises";
import { getDb, runMigrations } from "../../../../../lib/db";

/**
 * Serve the latest screenshot attachment for one feedback item, so the
 * inbox can render it without exposing `data/` to the web server.
 */

type RouteContext = {
  params: { id: string } | Promise<{ id: string }>;
};

export async function GET(_req: Request, ctx: RouteContext): Promise<Response> {
  // Trust boundary: same localhost single-operator assumption as
  // app/api/feedback/route.ts — loopback reachability is the check. If this
  // server ever binds beyond loopback, authenticate first.
  const { id } = await ctx.params;
  if (!/^\d+$/.test(id)) {
    return Response.json({ error: `invalid feedback id ${JSON.stringify(id)}` }, { status: 400 });
  }
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT path FROM feedback_attachments
       WHERE feedback_id = ? AND kind = 'screenshot'
       ORDER BY id DESC LIMIT 1`
    )
    .get(Number(id)) as { path: string } | undefined;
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
