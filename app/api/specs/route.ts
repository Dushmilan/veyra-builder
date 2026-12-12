import { getDb, runMigrations } from "../../../lib/db";
import { assertRoleForTransition, roleFromRequest } from "../../../lib/roles";
import {
  createSpec,
  getSpec,
  isSpecStatus,
  listSpecsByOrg,
  updateSpecStatus,
  type SpecStatus,
} from "../../../lib/specs";

/**
 * Task 4.1 spec transport (structured change-request specs for the 3.x
 * customer UI).
 *
 * POST /api/specs creates a `draft` spec for `{slug}` (org resolved
 * server-side; client-supplied org ids are not part of the input and are
 * never consulted). GET lists one org's specs (`slug` required, optional
 * `status` + `environmentId` filters). PATCH moves one spec through the
 * status machine. No UI here — that is 3.x.
 *
 * Roles (see lib/roles.ts for the model): GET and POST are open to both
 * roles — org scoping is the enforcement there. PATCH enforces
 * owner-vs-customer: the `role` JSON field (or the `x-veyra-role` header)
 * defaults to `customer`; only `draft -> submitted` is customer-safe and
 * anything else answers 403. Server-rendered customer pages stamp the
 * customer role server-side.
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
  if (typeof body.title !== "string" || body.title.trim().length === 0) {
    return json({ error: "title is required" }, 400);
  }
  if (body.environmentId !== undefined && body.environmentId !== null && typeof body.environmentId !== "number") {
    return json({ error: "environmentId must be a number" }, 400);
  }
  if (body.createdBy !== undefined && body.createdBy !== null && typeof body.createdBy !== "string") {
    return json({ error: "createdBy must be a string" }, 400);
  }
  if (!orgExists(body.slug)) {
    return json({ error: `unknown organization ${JSON.stringify(body.slug)}` }, 404);
  }
  try {
    const { id } = createSpec({
      slug: body.slug,
      environmentId: (body.environmentId as number | null | undefined) ?? null,
      title: body.title,
      payload: (body.payload ?? null) as Parameters<typeof createSpec>[0]["payload"],
      createdBy: (body.createdBy as string | null | undefined) ?? null,
    });
    return json({ id }, 201);
  } catch (err) {
    const message = (err as Error).message;
    if (/unknown organization|unknown environment|must not be empty|must be|exceeds/.test(message)) {
      return json({ error: message }, 400);
    }
    throw err;
  }
}

export async function GET(req: Request): Promise<Response> {
  // Trust boundary: same as the feedback route — the Builder is a strictly
  // localhost, single-operator console, so loopback reachability IS the
  // authorization check. If this server ever binds beyond loopback,
  // authenticate first.
  const url = new URL(req.url);
  const slug = url.searchParams.get("slug");
  // Org scoping is mandatory: there is no cross-org spec listing.
  if (!slug) {
    return json({ error: "slug is required" }, 400);
  }
  const statusParam = url.searchParams.get("status") ?? undefined;
  if (statusParam !== undefined && !isSpecStatus(statusParam)) {
    return json({ error: `unknown spec status ${JSON.stringify(statusParam)}` }, 400);
  }
  const envParam = url.searchParams.get("environmentId") ?? undefined;
  let environmentId: number | undefined;
  if (envParam !== undefined) {
    environmentId = Number(envParam);
    if (!Number.isInteger(environmentId)) {
      return json({ error: "environmentId must be an integer" }, 400);
    }
  }
  if (!orgExists(slug)) {
    return json({ error: `unknown organization ${JSON.stringify(slug)}` }, 404);
  }
  try {
    const specs = listSpecsByOrg(slug, {
      ...(environmentId !== undefined ? { environmentId } : {}),
      ...(statusParam !== undefined ? { status: statusParam as SpecStatus } : {}),
    });
    return json({ specs }, 200);
  } catch (err) {
    const message = (err as Error).message;
    if (/unknown environment|unknown spec status/.test(message)) {
      return json({ error: message }, 400);
    }
    throw err;
  }
}

export async function PATCH(req: Request): Promise<Response> {
  // Trust boundary: same localhost-only note as GET above.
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
  if (!isSpecStatus(body.status)) {
    return json({ error: `unknown spec status ${JSON.stringify(body.status)}` }, 400);
  }
  const current = getSpec(body.id);
  if (!current) return json({ error: `unknown spec id ${body.id}` }, 404);
  const role = roleFromRequest(req, (body as Record<string, unknown>).role);
  try {
    assertRoleForTransition(current.status, body.status, role);
    const updated = updateSpecStatus(body.id, body.status);
    return json({ spec: updated }, 200);
  } catch (err) {
    const message = (err as Error).message;
    if (/owner required/.test(message)) {
      return json({ error: message }, 403);
    }
    if (/illegal spec transition/.test(message)) {
      return json({ error: message }, 409);
    }
    throw err;
  }
}
