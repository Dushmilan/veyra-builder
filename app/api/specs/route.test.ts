import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../../../lib/db";
import { POST, GET, PATCH } from "./route";

// Isolated sqlite root so the task-3.x specs-route suite never touches the
// developer checkout's data/ dir (same pattern as the feedback-route suite).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task3x-specs-route-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task3x-specs-route-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

/** Seed one org directly; slugs are unique per test so rows never collide. */
function seedOrg(slug: string): void {
  runMigrations();
  getDb().prepare("INSERT INTO organizations (slug, name) VALUES (?, ?)").run(slug, slug);
}

function post(body: unknown, headers?: Record<string, string>): Request {
  return new Request("http://builder.local/api/specs", {
    method: "POST",
    headers: { "content-type": "application/json", ...(headers ?? {}) },
    body: JSON.stringify(body),
  });
}

function patch(body: unknown, headers?: Record<string, string>): Request {
  return new Request("http://builder.local/api/specs", {
    method: "PATCH",
    headers: { "content-type": "application/json", ...(headers ?? {}) },
    body: JSON.stringify(body),
  });
}

function get(url: string): Request {
  return new Request(url);
}

describe("POST /api/specs", () => {
  test("creates a draft spec and stamps it customer-created", async () => {
    seedOrg("route-create");
    const res = await POST(
      post({ slug: "route-create", title: "Checkout revamp", createdBy: "customer" })
    );
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: number };
    expect(typeof created.id).toBe("number");
    const row = getDb().prepare("SELECT status, created_by FROM change_specs WHERE id = ?").get(created.id) as {
      status: string;
      created_by: string;
    };
    expect(row).toMatchObject({ status: "draft", created_by: "customer" });
  });

  test("rejects missing/empty fields (400) and unknown orgs (404)", async () => {
    seedOrg("route-guard");
    expect((await POST(post({ title: "no slug" }))).status).toBe(400);
    expect((await POST(post({ slug: "route-guard" }))).status).toBe(400);
    expect((await POST(post({ slug: "route-guard", title: "   " }))).status).toBe(400);
    expect((await POST(post({ slug: "ghost-org", title: "boo" }))).status).toBe(404);
    expect((await POST(post({ slug: "route-guard", title: "x", environmentId: 12345 }))).status).toBe(400);
  });
});

describe("GET /api/specs", () => {
  test("requires slug, 404s unknown orgs, rejects unknown statuses", async () => {
    seedOrg("route-get");
    expect((await GET(get("http://builder.local/api/specs"))).status).toBe(400);
    expect((await GET(get("http://builder.local/api/specs?slug=ghost-org"))).status).toBe(404);
    expect((await GET(get("http://builder.local/api/specs?slug=route-get&status=shipped"))).status).toBe(400);
    expect((await GET(get("http://builder.local/api/specs?slug=route-get&environmentId=abc"))).status).toBe(400);
  });

  test("lists one org's specs only (slug-scoped)", async () => {
    seedOrg("route-a");
    seedOrg("route-b");
    await POST(post({ slug: "route-a", title: "a-only" }));
    await POST(post({ slug: "route-a", title: "a-second" }));
    const a = (await (
      await GET(get("http://builder.local/api/specs?slug=route-a"))
    ).json()) as { specs: { title: string }[] };
    expect(a.specs.map((s) => s.title).sort()).toEqual(["a-only", "a-second"]);
    const b = (await (
      await GET(get("http://builder.local/api/specs?slug=route-b"))
    ).json()) as { specs: unknown[] };
    expect(b.specs).toHaveLength(0);
  });
});

describe("PATCH /api/specs", () => {
  test("walks the machine, 409s illegal transitions, 400s unknown statuses, 404s unknown ids", async () => {
    seedOrg("route-patch");
    const created = (await (
      await POST(post({ slug: "route-patch", title: "flow" }))
    ).json()) as { id: number };
    const asOwner = { "x-veyra-role": "owner" };
    expect((await PATCH(patch({ id: created.id, status: "submitted" }, asOwner))).status).toBe(200);
    // Skip: submitted -> superseded is not a legal move.
    const skipped = await PATCH(patch({ id: created.id, status: "superseded" }, asOwner));
    expect(skipped.status).toBe(409);
    expect(((await skipped.json()) as { error: string }).error).toMatch(/illegal spec transition/);
    expect((await PATCH(patch({ id: 999999, status: "submitted" }, asOwner))).status).toBe(404);
    expect((await PATCH(patch({ id: created.id, status: "shipped" }, asOwner))).status).toBe(400);
    expect((await PATCH(patch({ status: "submitted" }, asOwner))).status).toBe(400);
  });

  test("enforces owner-vs-customer: customers submit drafts, owners approve", async () => {
    seedOrg("route-roles");
    const created = (await (
      await POST(post({ slug: "route-roles", title: "review me", role: "customer" }))
    ).json()) as { id: number };
    // Customer approve attempt is forbidden even though the move is legal.
    const submitted = await PATCH(patch({ id: created.id, status: "submitted", role: "customer" }));
    expect(submitted.status).toBe(200); // draft -> submitted is the customer transition
    const denied = await PATCH(patch({ id: created.id, status: "approved" }));
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toMatch(/owner required/);
    // Default (no role claim) is a customer: also forbidden.
    const row = getDb().prepare("SELECT status FROM change_specs WHERE id = ?").get(created.id) as {
      status: string;
    };
    expect(row.status).toBe("submitted"); // the denied approve left it untouched
    const approved = await PATCH(patch({ id: created.id, status: "approved", role: "owner" }));
    expect(approved.status).toBe(200);
    expect(((await approved.json()) as { spec: { status: string } }).spec.status).toBe("approved");
    // Header claim works too.
    const superseded = await PATCH(
      patch({ id: created.id, status: "superseded" }, { "x-veyra-role": "owner" })
    );
    expect(superseded.status).toBe(200);
  });
});
