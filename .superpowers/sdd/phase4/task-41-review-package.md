diff --git a/.superpowers/sdd/phase4/task-41-report.md b/.superpowers/sdd/phase4/task-41-report.md
new file mode 100644
index 0000000..73c35b0
--- /dev/null
+++ b/.superpowers/sdd/phase4/task-41-report.md
@@ -0,0 +1,30 @@
+# Task 4.1 report — structured spec storage for VEYRA Builder
+
+- Status: DONE
+- Commit: `83f1fc8` on master (not pushed, per instructions)
+- Branch: master, tree clean apart from this commit
+
+## What was built
+
+| File | Change |
+|---|---|
+| `migrations/000007_specs.sql` | New `change_specs` table: `organization_id` FK (NOT NULL), `environment_id` FK (nullable), `title`, `payload_json` (default `'{}'`), `status` (default `'draft'`), `created_by`, `created_at`/`updated_at`. Indexes on `(organization_id, status)` and `(organization_id, environment_id)`. No CHECK on status — app-level enforcement, same convention as `feedback_items.status`. |
+| `lib/specs.ts` | `createSpec` (org resolved server-side from slug, fail-closed on unknown org; env id verified to belong to the org; title/payload/createdBy caps), `getSpec` (null on unknown), `listSpecsByOrg(slug, {environmentId?, status?})` (org required, fail-closed), `updateSpecStatus` (draft→submitted→approved\|rejected, approved→superseded, rejected→draft, superseded terminal). All SQL parameterized. `parseSpecPayload`/`readSpecPayload` helpers. |
+| `app/api/specs/route.ts` | Minimal transport mirroring `app/api/feedback/route.ts`: POST→201, GET (slug required, status/environmentId filters)→200, PATCH→200/404/409. Same localhost trust-boundary note. No UI. |
+| `lib/specs.test.ts` | 8 tests, isolated sqlite (tmpdir `BUILDER_DB_PATH`/`BUILDER_DATA_DIR`, `runMigrations` in `beforeEach`). |
+
+## Test summary
+
+- New suite: 8/8 pass (create/get payload round-trip, org-A-vs-B scoping, env scoping + foreign-env rejection, happy-path machine, illegal-transition rejection incl. terminal state, unknown-org fail-closed on all entry points, malformed-input rejection, payload parser caps).
+- Full suite: **27 files / 231 tests green** (baseline was 26/223); `npx tsc --noEmit` clean.
+- Migration verified applied via the suite's `runMigrations` path (tmp DB); forward-only, `IF NOT EXISTS` throughout, so existing orgs/baselines are untouched.
+
+## Design decisions
+
+- Table named `change_specs` (matches descriptive existing names like `feedback_items`); module `lib/specs.ts` follows the `lib/feedback.ts` precedent (lib over worker — provision/validate are worker-side flows, specs are a domain store like feedback).
+- `environment_id` nullable per requirements, but always validated against the org when supplied.
+- GET requires `slug` (no cross-org listing), stricter than the feedback route's optional filter — deliberate, per the org-scoping requirement.
+
+## Concerns
+
+- None blocking. Minor: `change_specs.updated_at` is only refreshed on status change (no other mutation path exists yet); 3.x should route all mutations through `updateSpecStatus`/future edit helpers so the timestamp stays meaningful.
diff --git a/app/api/specs/route.ts b/app/api/specs/route.ts
new file mode 100644
index 0000000..87db134
--- /dev/null
+++ b/app/api/specs/route.ts
@@ -0,0 +1,140 @@
+import { getDb, runMigrations } from "../../../lib/db";
+import {
+  createSpec,
+  getSpec,
+  isSpecStatus,
+  listSpecsByOrg,
+  updateSpecStatus,
+  type SpecStatus,
+} from "../../../lib/specs";
+
+/**
+ * Task 4.1 spec transport (structured change-request specs for the 3.x
+ * customer UI).
+ *
+ * POST /api/specs creates a `draft` spec for `{slug}` (org resolved
+ * server-side; client-supplied org ids are not part of the input and are
+ * never consulted). GET lists one org's specs (`slug` required, optional
+ * `status` + `environmentId` filters). PATCH moves one spec through the
+ * status machine. No UI here — that is 3.x.
+ */
+
+function json(data: unknown, status: number): Response {
+  return Response.json(data, { status });
+}
+
+function orgExists(slug: string): boolean {
+  runMigrations();
+  const row = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug);
+  return row !== undefined;
+}
+
+export async function POST(req: Request): Promise<Response> {
+  let raw: unknown;
+  try {
+    raw = await req.json();
+  } catch {
+    return json({ error: "invalid JSON body" }, 400);
+  }
+  const body = (raw ?? {}) as Record<string, unknown>;
+  if (typeof body.slug !== "string" || body.slug.length === 0) {
+    return json({ error: "slug is required" }, 400);
+  }
+  if (typeof body.title !== "string" || body.title.trim().length === 0) {
+    return json({ error: "title is required" }, 400);
+  }
+  if (body.environmentId !== undefined && body.environmentId !== null && typeof body.environmentId !== "number") {
+    return json({ error: "environmentId must be a number" }, 400);
+  }
+  if (body.createdBy !== undefined && body.createdBy !== null && typeof body.createdBy !== "string") {
+    return json({ error: "createdBy must be a string" }, 400);
+  }
+  if (!orgExists(body.slug)) {
+    return json({ error: `unknown organization ${JSON.stringify(body.slug)}` }, 404);
+  }
+  try {
+    const { id } = createSpec({
+      slug: body.slug,
+      environmentId: (body.environmentId as number | null | undefined) ?? null,
+      title: body.title,
+      payload: (body.payload ?? null) as Parameters<typeof createSpec>[0]["payload"],
+      createdBy: (body.createdBy as string | null | undefined) ?? null,
+    });
+    return json({ id }, 201);
+  } catch (err) {
+    const message = (err as Error).message;
+    if (/unknown organization|unknown environment|must not be empty|must be|exceeds/.test(message)) {
+      return json({ error: message }, 400);
+    }
+    throw err;
+  }
+}
+
+export async function GET(req: Request): Promise<Response> {
+  // Trust boundary: same as the feedback route — the Builder is a strictly
+  // localhost, single-operator console, so loopback reachability IS the
+  // authorization check. If this server ever binds beyond loopback,
+  // authenticate first.
+  const url = new URL(req.url);
+  const slug = url.searchParams.get("slug");
+  // Org scoping is mandatory: there is no cross-org spec listing.
+  if (!slug) {
+    return json({ error: "slug is required" }, 400);
+  }
+  const statusParam = url.searchParams.get("status") ?? undefined;
+  if (statusParam !== undefined && !isSpecStatus(statusParam)) {
+    return json({ error: `unknown spec status ${JSON.stringify(statusParam)}` }, 400);
+  }
+  const envParam = url.searchParams.get("environmentId") ?? undefined;
+  let environmentId: number | undefined;
+  if (envParam !== undefined) {
+    environmentId = Number(envParam);
+    if (!Number.isInteger(environmentId)) {
+      return json({ error: "environmentId must be an integer" }, 400);
+    }
+  }
+  if (!orgExists(slug)) {
+    return json({ error: `unknown organization ${JSON.stringify(slug)}` }, 404);
+  }
+  try {
+    const specs = listSpecsByOrg(slug, {
+      ...(environmentId !== undefined ? { environmentId } : {}),
+      ...(statusParam !== undefined ? { status: statusParam as SpecStatus } : {}),
+    });
+    return json({ specs }, 200);
+  } catch (err) {
+    const message = (err as Error).message;
+    if (/unknown environment|unknown spec status/.test(message)) {
+      return json({ error: message }, 400);
+    }
+    throw err;
+  }
+}
+
+export async function PATCH(req: Request): Promise<Response> {
+  // Trust boundary: same localhost-only note as GET above.
+  let raw: unknown;
+  try {
+    raw = await req.json();
+  } catch {
+    return json({ error: "invalid JSON body" }, 400);
+  }
+  const body = (raw ?? {}) as Record<string, unknown>;
+  if (typeof body.id !== "number") {
+    return json({ error: "numeric id is required" }, 400);
+  }
+  if (!isSpecStatus(body.status)) {
+    return json({ error: `unknown spec status ${JSON.stringify(body.status)}` }, 400);
+  }
+  const current = getSpec(body.id);
+  if (!current) return json({ error: `unknown spec id ${body.id}` }, 404);
+  try {
+    const updated = updateSpecStatus(body.id, body.status);
+    return json({ spec: updated }, 200);
+  } catch (err) {
+    if (/illegal spec transition/.test((err as Error).message)) {
+      return json({ error: (err as Error).message }, 409);
+    }
+    throw err;
+  }
+}
diff --git a/lib/specs.test.ts b/lib/specs.test.ts
new file mode 100644
index 0000000..daaf07c
--- /dev/null
+++ b/lib/specs.test.ts
@@ -0,0 +1,144 @@
+import { describe, expect, test, beforeAll, beforeEach } from "vitest";
+import { tmpdir } from "node:os";
+import { join } from "node:path";
+import { rmSync } from "node:fs";
+import { closeDb, getDb, runMigrations } from "./db";
+import {
+  createSpec,
+  getSpec,
+  listSpecsByOrg,
+  parseSpecPayload,
+  readSpecPayload,
+  updateSpecStatus,
+} from "./specs";
+
+// Isolated sqlite root so the task-4.1 suite never touches the developer
+// checkout's data/ dir (same pattern as the other task suites).
+process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task41-specs-${process.pid}.db`);
+process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task41-specs-${process.pid}`);
+
+beforeAll(() => {
+  closeDb();
+  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
+  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
+});
+
+beforeEach(() => {
+  runMigrations();
+});
+
+/** Seed one org (+ optional preview env) directly; returns ids. */
+function seedOrg(slug: string, withEnv = false): { orgId: number; envId: number | null } {
+  runMigrations();
+  const org = getDb()
+    .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
+    .get(slug, slug) as { id: number };
+  let envId: number | null = null;
+  if (withEnv) {
+    const env = getDb()
+      .prepare(
+        "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, 'preview', ?) RETURNING id"
+      )
+      .get(org.id, `org-${slug}.localhost`) as { id: number };
+    envId = env.id;
+  }
+  return { orgId: org.id, envId };
+}
+
+const PAYLOAD = {
+  goals: ["faster checkout"],
+  acceptanceCriteria: ["checkout completes under 30s"],
+  fileHints: ["app/checkout/page.tsx"],
+};
+
+describe("spec storage", () => {
+  test("create/get round-trips the structured payload", () => {
+    seedOrg("acme", true);
+    const { id } = createSpec({ slug: "acme", title: "Checkout revamp", payload: PAYLOAD, createdBy: "customer" });
+    const row = getSpec(id);
+    expect(row).not.toBeNull();
+    expect(row).toMatchObject({ title: "Checkout revamp", status: "draft", created_by: "customer" });
+    expect(readSpecPayload(row!)).toEqual(PAYLOAD);
+  });
+
+  test("org A cannot see org B's specs", () => {
+    seedOrg("alpha");
+    seedOrg("beta");
+    createSpec({ slug: "alpha", title: "alpha-only" });
+    expect(listSpecsByOrg("alpha")).toHaveLength(1);
+    expect(listSpecsByOrg("beta")).toHaveLength(0);
+  });
+
+  test("environment scoping pins specs to the org's own env", () => {
+    const a = seedOrg("env-a", true);
+    const b = seedOrg("env-b", true);
+    const pinned = createSpec({ slug: "env-a", environmentId: a.envId, title: "pinned" });
+    createSpec({ slug: "env-a", title: "unpinned" });
+    expect(listSpecsByOrg("env-a", { environmentId: a.envId! }).map((s) => s.id)).toEqual([pinned.id]);
+    expect(listSpecsByOrg("env-a")).toHaveLength(2);
+    // Another org's env id is rejected, not silently ignored.
+    expect(() => createSpec({ slug: "env-a", environmentId: b.envId, title: "cross" })).toThrow(
+      /unknown environment/
+    );
+    expect(() => listSpecsByOrg("env-a", { environmentId: b.envId! })).toThrow(/unknown environment/);
+  });
+
+  test("status filters and the happy-path machine", () => {
+    seedOrg("flow");
+    const { id } = createSpec({ slug: "flow", title: "flow" });
+    expect(updateSpecStatus(id, "submitted").status).toBe("submitted");
+    expect(updateSpecStatus(id, "approved").status).toBe("approved");
+    expect(updateSpecStatus(id, "superseded").status).toBe("superseded");
+    expect(listSpecsByOrg("flow", { status: "superseded" }).map((s) => s.id)).toEqual([id]);
+    expect(listSpecsByOrg("flow", { status: "draft" })).toHaveLength(0);
+    const rejected = createSpec({ slug: "flow", title: "rework" });
+    updateSpecStatus(rejected.id, "submitted");
+    expect(updateSpecStatus(rejected.id, "rejected").status).toBe("rejected");
+    expect(updateSpecStatus(rejected.id, "draft").status).toBe("draft");
+  });
+
+  test("invalid transitions are rejected", () => {
+    seedOrg("guard");
+    const { id } = createSpec({ slug: "guard", title: "guarded" });
+    // Skip: draft -> approved is not a legal move.
+    expect(() => updateSpecStatus(id, "approved")).toThrow(/illegal spec transition draft -> approved/);
+    expect(getSpec(id)?.status).toBe("draft");
+    // Backward: submitted -> draft is not a legal move.
+    updateSpecStatus(id, "submitted");
+    expect(() => updateSpecStatus(id, "draft")).toThrow(/illegal spec transition/);
+    // Terminal: superseded exits nowhere.
+    updateSpecStatus(id, "approved");
+    updateSpecStatus(id, "superseded");
+    expect(() => updateSpecStatus(id, "draft")).toThrow(/illegal spec transition superseded -> draft/);
+    // Unknown target status and unknown id fail closed.
+    expect(() => updateSpecStatus(id, "shipped" as never)).toThrow(/unknown spec status/);
+    expect(() => updateSpecStatus(999_999, "submitted")).toThrow(/unknown spec id/);
+  });
+
+  test("unknown org fails closed on every entry point", () => {
+    expect(() => createSpec({ slug: "nope", title: "x" })).toThrow(/unknown organization/);
+    expect(() => listSpecsByOrg("nope")).toThrow(/unknown organization/);
+    expect(() => listSpecsByOrg("")).toThrow(/requires slug/);
+    expect(getSpec(999_999)).toBeNull();
+  });
+
+  test("malformed input is rejected before any write", () => {
+    seedOrg("strict");
+    expect(() => createSpec({ slug: "strict", title: "   " })).toThrow(/must not be empty/);
+    expect(() => createSpec({ slug: "strict", title: "x", payload: ["goals"] as never })).toThrow(
+      /must be an object/
+    );
+    expect(() =>
+      createSpec({ slug: "strict", title: "x", payload: { goals: "ship it" } as never })
+    ).toThrow(/must be an array of strings/);
+    expect(() => listSpecsByOrg("strict", { status: "shipped" as never })).toThrow(/unknown spec status/);
+    expect(listSpecsByOrg("strict")).toHaveLength(0);
+  });
+
+  test("payload parser canonicalizes and caps input", () => {
+    expect(parseSpecPayload(null)).toBe("{}");
+    expect(parseSpecPayload({})).toBe("{}");
+    expect(JSON.parse(parseSpecPayload({ goals: ["a"], extra: 1 } as never))).toEqual({ goals: ["a"] });
+    expect(readSpecPayload({ payload_json: "not json" } as never)).toBeNull();
+  });
+});
diff --git a/lib/specs.ts b/lib/specs.ts
new file mode 100644
index 0000000..7cb22d1
--- /dev/null
+++ b/lib/specs.ts
@@ -0,0 +1,274 @@
+import { getDb, runMigrations } from "./db";
+
+/**
+ * Task 4.1 structured change-request specs (storage + API layer for the
+ * 3.x customer UI).
+ *
+ * Scoping: every spec belongs to one organization (`organization_id`,
+ * resolved server-side from the slug — never trusted from client fields)
+ * and optionally to one of that org's preview environments. Unknown orgs
+ * fail closed; an environment id from another org is rejected.
+ *
+ * Status machine: draft → submitted → approved|rejected, with
+ * approved → superseded and rejected → draft (rework) allowed. Terminal:
+ * superseded. Same enforcement convention as feedback_items.status:
+ * the transition table here is the enforcement point.
+ */
+
+export const SPEC_STATUSES = ["draft", "submitted", "approved", "rejected", "superseded"] as const;
+
+export type SpecStatus = (typeof SPEC_STATUSES)[number];
+
+/** Legal transitions out of each status (terminal: none). */
+const TRANSITIONS: Record<SpecStatus, SpecStatus[]> = {
+  draft: ["submitted"],
+  submitted: ["approved", "rejected"],
+  approved: ["superseded"],
+  rejected: ["draft"],
+  superseded: [],
+};
+
+export function isSpecStatus(value: unknown): value is SpecStatus {
+  return (SPEC_STATUSES as readonly unknown[]).includes(value);
+}
+
+/** True when `to` is a legal move out of `from`. */
+export function canTransitionSpec(from: SpecStatus, to: SpecStatus): boolean {
+  return TRANSITIONS[from].includes(to);
+}
+
+/** Structured spec payload: goals, acceptance criteria, file hints. */
+export interface SpecPayload {
+  goals?: string[];
+  acceptanceCriteria?: string[];
+  fileHints?: string[];
+}
+
+export interface SpecRow {
+  id: number;
+  organization_id: number;
+  environment_id: number | null;
+  title: string;
+  payload_json: string;
+  status: SpecStatus;
+  created_by: string;
+  created_at: string;
+  updated_at: string;
+}
+
+export interface CreateSpecInput {
+  /** Builder org slug. The org id derives from this; never from client ids. */
+  slug: string;
+  /** Optional preview-environment id — must belong to the same org. */
+  environmentId?: number | null;
+  title: string;
+  payload?: SpecPayload | null;
+  /** Role string stamping who created the spec (e.g. "operator", "customer"). */
+  createdBy?: string | null;
+}
+
+/**
+ * Max stored lengths for free-text spec fields. The table has no CHECK
+ * constraints, so parsing is the enforcement point: anything over the cap
+ * throws and the HTTP layer answers 400.
+ */
+export const SPEC_LIMITS = {
+  title: 500,
+  createdBy: 100,
+  payloadJson: 100_000,
+  arrayItems: 200,
+  arrayItemChars: 2_000,
+} as const;
+
+/** Resolve a slug to its org id, throwing fail-closed on unknown orgs. */
+function orgIdFor(slug: string): number {
+  runMigrations();
+  const row = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as
+    | { id: number }
+    | undefined;
+  if (!row) throw new Error(`unknown organization ${JSON.stringify(slug)}`);
+  return row.id;
+}
+
+/** Validate an environment id belongs to the org (fail closed either way). */
+function assertEnvBelongsToOrg(environmentId: number, orgId: number): void {
+  runMigrations();
+  const row = getDb()
+    .prepare("SELECT id FROM preview_environments WHERE id = ? AND organization_id = ?")
+    .get(environmentId, orgId) as { id: number } | undefined;
+  if (!row) {
+    throw new Error(`unknown environment ${environmentId} for this organization`);
+  }
+}
+
+function checkStringArray(field: string, value: unknown): string[] | undefined {
+  if (value === undefined) return undefined;
+  if (!Array.isArray(value)) {
+    throw new Error(`spec payload ${field} must be an array of strings`);
+  }
+  if (value.length > SPEC_LIMITS.arrayItems) {
+    throw new Error(`spec payload ${field} exceeds ${SPEC_LIMITS.arrayItems} items`);
+  }
+  for (const item of value) {
+    if (typeof item !== "string") {
+      throw new Error(`spec payload ${field} must be an array of strings`);
+    }
+    if (item.length > SPEC_LIMITS.arrayItemChars) {
+      throw new Error(`spec payload ${field} item exceeds ${SPEC_LIMITS.arrayItemChars} characters`);
+    }
+  }
+  return value as string[];
+}
+
+/** Normalize and validate the structured payload; returns canonical JSON. */
+export function parseSpecPayload(raw: unknown): string {
+  if (raw === null || raw === undefined) return "{}";
+  if (typeof raw !== "object" || Array.isArray(raw)) {
+    throw new Error("spec payload must be an object");
+  }
+  const body = raw as Record<string, unknown>;
+  const out: SpecPayload = {};
+  const goals = checkStringArray("goals", body.goals);
+  const acceptanceCriteria = checkStringArray("acceptanceCriteria", body.acceptanceCriteria);
+  const fileHints = checkStringArray("fileHints", body.fileHints);
+  if (goals !== undefined) out.goals = goals;
+  if (acceptanceCriteria !== undefined) out.acceptanceCriteria = acceptanceCriteria;
+  if (fileHints !== undefined) out.fileHints = fileHints;
+  const json = JSON.stringify(out);
+  if (json.length > SPEC_LIMITS.payloadJson) {
+    throw new Error(`spec payload exceeds ${SPEC_LIMITS.payloadJson} characters`);
+  }
+  return json;
+}
+
+/** Parse a stored payload back to its structured form (null on corrupt rows). */
+export function readSpecPayload(row: SpecRow): SpecPayload | null {
+  try {
+    const parsed: unknown = JSON.parse(row.payload_json);
+    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
+    return parsed as SpecPayload;
+  } catch {
+    return null;
+  }
+}
+
+/**
+ * Create one spec for an org (optionally pinned to one of its preview
+ * environments). Throws on unknown org, foreign environment, empty title,
+ * or malformed payload. New specs always start as `draft`.
+ */
+export function createSpec(input: CreateSpecInput): { id: number } {
+  if (!input.slug || typeof input.slug !== "string") {
+    throw new Error("createSpec requires slug");
+  }
+  const orgId = orgIdFor(input.slug);
+  if (input.environmentId !== undefined && input.environmentId !== null) {
+    if (!Number.isInteger(input.environmentId)) {
+      throw new Error("spec environmentId must be an integer");
+    }
+    assertEnvBelongsToOrg(input.environmentId, orgId);
+  }
+  const title = typeof input.title === "string" ? input.title.trim() : "";
+  if (title.length === 0) throw new Error("spec title must not be empty");
+  if (title.length > SPEC_LIMITS.title) {
+    throw new Error(`spec title exceeds ${SPEC_LIMITS.title} characters`);
+  }
+  const createdBy = input.createdBy ?? "";
+  if (typeof createdBy !== "string") throw new Error("spec createdBy must be a string");
+  if (createdBy.length > SPEC_LIMITS.createdBy) {
+    throw new Error(`spec createdBy exceeds ${SPEC_LIMITS.createdBy} characters`);
+  }
+  const payloadJson = parseSpecPayload(input.payload);
+  runMigrations();
+  const row = getDb()
+    .prepare(
+      `INSERT INTO change_specs
+         (organization_id, environment_id, title, payload_json, status, created_by)
+       VALUES (?, ?, ?, ?, 'draft', ?) RETURNING id`
+    )
+    .get(orgId, input.environmentId ?? null, title, payloadJson, createdBy) as { id: number };
+  return { id: row.id };
+}
+
+/** Fetch one spec by id (null when unknown). */
+export function getSpec(id: number): SpecRow | null {
+  runMigrations();
+  const row = getDb().prepare("SELECT * FROM change_specs WHERE id = ?").get(id) as
+    | SpecRow
+    | undefined;
+  return row ?? null;
+}
+
+export interface ListSpecsFilter {
+  /** Preview-environment id — must belong to the org. */
+  environmentId?: number;
+  status?: SpecStatus;
+}
+
+/**
+ * List one org's specs newest-first, optionally filtered by environment
+ * and/or status. The org must exist (fail closed); unknown statuses and
+ * foreign environments throw.
+ */
+export function listSpecsByOrg(slug: string, filter: ListSpecsFilter = {}): SpecRow[] {
+  if (!slug || typeof slug !== "string") {
+    throw new Error("listSpecsByOrg requires slug");
+  }
+  const orgId = orgIdFor(slug);
+  if (filter.status !== undefined && !isSpecStatus(filter.status)) {
+    throw new Error(`unknown spec status ${JSON.stringify(filter.status)}`);
+  }
+  if (filter.environmentId !== undefined) {
+    if (!Number.isInteger(filter.environmentId)) {
+      throw new Error("spec environmentId must be an integer");
+    }
+    assertEnvBelongsToOrg(filter.environmentId, orgId);
+  }
+  runMigrations();
+  return getDb()
+    .prepare(
+      `SELECT * FROM change_specs
+       WHERE organization_id = ?
+         AND (? IS NULL OR environment_id = ?)
+         AND (? IS NULL OR status = ?)
+       ORDER BY created_at DESC, id DESC`
+    )
+    .all(
+      orgId,
+      filter.environmentId ?? null,
+      filter.environmentId ?? null,
+      filter.status ?? null,
+      filter.status ?? null
+    ) as SpecRow[];
+}
+
+/**
+ * Move one spec through the status machine. Throws when the id is
+ * unknown, the target status is unknown, or the transition is illegal
+ * (skips, backward moves other than rejected → draft, exits from
+ * terminal states).
+ */
+export function updateSpecStatus(id: number, to: SpecStatus): SpecRow {
+  if (!isSpecStatus(to)) {
+    throw new Error(`unknown spec status ${JSON.stringify(to)}`);
+  }
+  const current = getSpec(id);
+  if (!current) throw new Error(`unknown spec id ${id}`);
+  if (!isSpecStatus(current.status)) {
+    throw new Error(`spec ${id} has unknown status ${JSON.stringify(current.status)}`);
+  }
+  if (!canTransitionSpec(current.status, to)) {
+    throw new Error(`illegal spec transition ${current.status} -> ${to}`);
+  }
+  runMigrations();
+  getDb()
+    .prepare(
+      `UPDATE change_specs
+       SET status = ?, updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
+       WHERE id = ?`
+    )
+    .run(to, id);
+  const updated = getSpec(id);
+  if (!updated) throw new Error(`unknown spec id ${id}`);
+  return updated;
+}
diff --git a/migrations/000007_specs.sql b/migrations/000007_specs.sql
new file mode 100644
index 0000000..8c30b65
--- /dev/null
+++ b/migrations/000007_specs.sql
@@ -0,0 +1,22 @@
+-- Task 4.1 structured change-request specs, scoped per organization.
+-- Forward-only migration. The status machine
+-- (draft|submitted|approved|rejected|superseded) is enforced in
+-- lib/specs.ts — same convention as feedback_items.status (no CHECK;
+-- parsing is the enforcement point).
+
+CREATE TABLE IF NOT EXISTS change_specs (
+  id INTEGER PRIMARY KEY AUTOINCREMENT,
+  organization_id INTEGER NOT NULL REFERENCES organizations(id),
+  environment_id INTEGER REFERENCES preview_environments(id),
+  title TEXT NOT NULL DEFAULT '',
+  payload_json TEXT NOT NULL DEFAULT '{}',
+  status TEXT NOT NULL DEFAULT 'draft',
+  created_by TEXT NOT NULL DEFAULT '',
+  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
+  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
+);
+
+CREATE INDEX IF NOT EXISTS idx_change_specs_org_status
+  ON change_specs(organization_id, status);
+CREATE INDEX IF NOT EXISTS idx_change_specs_org_env
+  ON change_specs(organization_id, environment_id);
