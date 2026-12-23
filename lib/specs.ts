import { getDb, runMigrations } from "./db";
import {
  parseStructuredRequirement,
  type StructuredRequirement,
} from "./requirements";

/**
 * Task 4.1 structured change-request specs (storage + API layer for the
 * 3.x customer UI).
 *
 * Scoping: every spec belongs to one organization (`organization_id`,
 * resolved server-side from the slug — never trusted from client fields)
 * and optionally to one of that org's preview environments. Unknown orgs
 * fail closed; an environment id from another org is rejected.
 *
 * Status machine: draft → submitted → approved|rejected, with
 * approved → superseded and rejected → draft (rework) allowed. Terminal:
 * superseded. Same enforcement convention as feedback_items.status:
 * the transition table here is the enforcement point.
 */

export const SPEC_STATUSES = ["draft", "submitted", "approved", "rejected", "superseded"] as const;

export type SpecStatus = (typeof SPEC_STATUSES)[number];

/** Legal transitions out of each status (terminal: none). */
const TRANSITIONS: Record<SpecStatus, SpecStatus[]> = {
  draft: ["submitted"],
  submitted: ["approved", "rejected"],
  approved: ["superseded"],
  rejected: ["draft"],
  superseded: [],
};

export function isSpecStatus(value: unknown): value is SpecStatus {
  return (SPEC_STATUSES as readonly unknown[]).includes(value);
}

/** True when `to` is a legal move out of `from`. */
export function canTransitionSpec(from: SpecStatus, to: SpecStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Structured spec payload: goals, acceptance criteria, file hints, requirement. */
export interface SpecPayload {
  goals?: string[];
  acceptanceCriteria?: string[];
  fileHints?: string[];
  /** Workstream B: provenance-tagged structured requirement (optional; old rows omit it). */
  requirement?: StructuredRequirement;
}

export interface SpecRow {
  id: number;
  organization_id: number;
  environment_id: number | null;
  title: string;
  payload_json: string;
  status: SpecStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface CreateSpecInput {
  /** Builder org slug. The org id derives from this; never from client ids. */
  slug: string;
  /** Optional preview-environment id — must belong to the same org. */
  environmentId?: number | null;
  title: string;
  payload?: SpecPayload | null;
  /** Role string stamping who created the spec (e.g. "operator", "customer"). */
  createdBy?: string | null;
}

/**
 * Max stored lengths for free-text spec fields. The table has no CHECK
 * constraints, so parsing is the enforcement point: anything over the cap
 * throws and the HTTP layer answers 400.
 */
export const SPEC_LIMITS = {
  title: 500,
  createdBy: 100,
  payloadJson: 100_000,
  arrayItems: 200,
  arrayItemChars: 2_000,
} as const;

/** Resolve a slug to its org id, throwing fail-closed on unknown orgs. */
function orgIdFor(slug: string): number {
  runMigrations();
  const row = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as
    | { id: number }
    | undefined;
  if (!row) throw new Error(`unknown organization ${JSON.stringify(slug)}`);
  return row.id;
}

/** Validate an environment id belongs to the org (fail closed either way). */
function assertEnvBelongsToOrg(environmentId: number, orgId: number): void {
  runMigrations();
  const row = getDb()
    .prepare("SELECT id FROM preview_environments WHERE id = ? AND organization_id = ?")
    .get(environmentId, orgId) as { id: number } | undefined;
  if (!row) {
    throw new Error(`unknown environment ${environmentId} for this organization`);
  }
}

function checkStringArray(field: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`spec payload ${field} must be an array of strings`);
  }
  if (value.length > SPEC_LIMITS.arrayItems) {
    throw new Error(`spec payload ${field} exceeds ${SPEC_LIMITS.arrayItems} items`);
  }
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`spec payload ${field} must be an array of strings`);
    }
    if (item.length > SPEC_LIMITS.arrayItemChars) {
      throw new Error(`spec payload ${field} item exceeds ${SPEC_LIMITS.arrayItemChars} characters`);
    }
  }
  return value as string[];
}

/** Normalize and validate the structured payload; returns canonical JSON. */
export function parseSpecPayload(raw: unknown): string {
  if (raw === null || raw === undefined) return "{}";
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("spec payload must be an object");
  }
  const body = raw as Record<string, unknown>;
  const out: SpecPayload = {};
  const goals = checkStringArray("goals", body.goals);
  const acceptanceCriteria = checkStringArray("acceptanceCriteria", body.acceptanceCriteria);
  const fileHints = checkStringArray("fileHints", body.fileHints);
  const requirement =
    body.requirement === undefined || body.requirement === null
      ? undefined
      : parseStructuredRequirement(body.requirement);
  if (goals !== undefined) out.goals = goals;
  if (acceptanceCriteria !== undefined) out.acceptanceCriteria = acceptanceCriteria;
  if (fileHints !== undefined) out.fileHints = fileHints;
  if (requirement !== undefined) out.requirement = requirement;
  const json = JSON.stringify(out);
  if (json.length > SPEC_LIMITS.payloadJson) {
    throw new Error(`spec payload exceeds ${SPEC_LIMITS.payloadJson} characters`);
  }
  return json;
}

/** Parse a stored payload back to its structured form (null on corrupt rows). */
export function readSpecPayload(row: SpecRow): SpecPayload | null {
  try {
    const parsed: unknown = JSON.parse(row.payload_json);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as SpecPayload;
  } catch {
    return null;
  }
}

/**
 * Create one spec for an org (optionally pinned to one of its preview
 * environments). Throws on unknown org, foreign environment, empty title,
 * or malformed payload. New specs always start as `draft`.
 */
export function createSpec(input: CreateSpecInput): { id: number } {
  if (!input.slug || typeof input.slug !== "string") {
    throw new Error("createSpec requires slug");
  }
  const orgId = orgIdFor(input.slug);
  if (input.environmentId !== undefined && input.environmentId !== null) {
    if (!Number.isInteger(input.environmentId)) {
      throw new Error("spec environmentId must be an integer");
    }
    assertEnvBelongsToOrg(input.environmentId, orgId);
  }
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (title.length === 0) throw new Error("spec title must not be empty");
  if (title.length > SPEC_LIMITS.title) {
    throw new Error(`spec title exceeds ${SPEC_LIMITS.title} characters`);
  }
  const createdBy = input.createdBy ?? "";
  if (typeof createdBy !== "string") throw new Error("spec createdBy must be a string");
  if (createdBy.length > SPEC_LIMITS.createdBy) {
    throw new Error(`spec createdBy exceeds ${SPEC_LIMITS.createdBy} characters`);
  }
  const payloadJson = parseSpecPayload(input.payload);
  runMigrations();
  const row = getDb()
    .prepare(
      `INSERT INTO change_specs
         (organization_id, environment_id, title, payload_json, status, created_by)
       VALUES (?, ?, ?, ?, 'draft', ?) RETURNING id`
    )
    .get(orgId, input.environmentId ?? null, title, payloadJson, createdBy) as { id: number };
  return { id: row.id };
}

/**
 * Replace the structured payload (e.g. clarifications answered or an
 * enrichment result attached). Only specs still in `draft` or `submitted`
 * may change — approved/superseded/rejected specs are frozen.
 */
export function updateSpecPayload(id: number, payload: SpecPayload | null): SpecRow {
  const current = getSpec(id);
  if (!current) throw new Error(`unknown spec id ${id}`);
  if (current.status !== "draft" && current.status !== "submitted") {
    throw new Error(`cannot update payload of ${current.status} spec ${id}`);
  }
  const payloadJson = parseSpecPayload(payload);
  runMigrations();
  getDb()
    .prepare(
      `UPDATE change_specs
       SET payload_json = ?, updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       WHERE id = ?`
    )
    .run(payloadJson, id);
  const updated = getSpec(id);
  if (!updated) throw new Error(`unknown spec id ${id}`);
  return updated;
}

/** Fetch one spec by id (null when unknown). */
export function getSpec(id: number): SpecRow | null {
  runMigrations();
  const row = getDb().prepare("SELECT * FROM change_specs WHERE id = ?").get(id) as
    | SpecRow
    | undefined;
  return row ?? null;
}

export interface ListSpecsFilter {
  /** Preview-environment id — must belong to the org. */
  environmentId?: number;
  status?: SpecStatus;
}

/**
 * List one org's specs newest-first, optionally filtered by environment
 * and/or status. The org must exist (fail closed); unknown statuses and
 * foreign environments throw.
 */
export function listSpecsByOrg(slug: string, filter: ListSpecsFilter = {}): SpecRow[] {
  if (!slug || typeof slug !== "string") {
    throw new Error("listSpecsByOrg requires slug");
  }
  const orgId = orgIdFor(slug);
  if (filter.status !== undefined && !isSpecStatus(filter.status)) {
    throw new Error(`unknown spec status ${JSON.stringify(filter.status)}`);
  }
  if (filter.environmentId !== undefined) {
    if (!Number.isInteger(filter.environmentId)) {
      throw new Error("spec environmentId must be an integer");
    }
    assertEnvBelongsToOrg(filter.environmentId, orgId);
  }
  runMigrations();
  return getDb()
    .prepare(
      `SELECT * FROM change_specs
       WHERE organization_id = ?
         AND (? IS NULL OR environment_id = ?)
         AND (? IS NULL OR status = ?)
       ORDER BY created_at DESC, id DESC`
    )
    .all(
      orgId,
      filter.environmentId ?? null,
      filter.environmentId ?? null,
      filter.status ?? null,
      filter.status ?? null
    ) as SpecRow[];
}

/**
 * Move one spec through the status machine. Throws when the id is
 * unknown, the target status is unknown, or the transition is illegal
 * (skips, backward moves other than rejected → draft, exits from
 * terminal states).
 */
export function updateSpecStatus(id: number, to: SpecStatus): SpecRow {
  if (!isSpecStatus(to)) {
    throw new Error(`unknown spec status ${JSON.stringify(to)}`);
  }
  const current = getSpec(id);
  if (!current) throw new Error(`unknown spec id ${id}`);
  if (!isSpecStatus(current.status)) {
    throw new Error(`spec ${id} has unknown status ${JSON.stringify(current.status)}`);
  }
  if (!canTransitionSpec(current.status, to)) {
    throw new Error(`illegal spec transition ${current.status} -> ${to}`);
  }
  runMigrations();
  getDb()
    .prepare(
      `UPDATE change_specs
       SET status = ?, updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       WHERE id = ?`
    )
    .run(to, id);
  const updated = getSpec(id);
  if (!updated) throw new Error(`unknown spec id ${id}`);
  return updated;
}

/**
 * Approved specs for one org that have not been linked to an iteration yet —
 * the bridge candidates for the next iteration start, oldest first. Throws
 * on unknown organizations (fail closed).
 */
export function listUnbridgedApprovedSpecs(slug: string): SpecRow[] {
  if (!slug || typeof slug !== "string") {
    throw new Error("listUnbridgedApprovedSpecs requires slug");
  }
  const orgId = orgIdFor(slug);
  runMigrations();
  return getDb()
    .prepare(
      `SELECT s.* FROM change_specs s
       WHERE s.organization_id = ? AND s.status = 'approved'
         AND NOT EXISTS (SELECT 1 FROM iteration_specs x WHERE x.spec_id = s.id)
       ORDER BY s.created_at ASC, s.id ASC`
    )
    .all(orgId) as SpecRow[];
}

/** Specs linked to one iteration (empty for feedback-only/generate iterations). */
export function specsForIteration(iterationId: number): SpecRow[] {
  runMigrations();
  return getDb()
    .prepare(
      `SELECT s.* FROM change_specs s
       JOIN iteration_specs x ON x.spec_id = s.id
       WHERE x.iteration_id = ?
       ORDER BY s.id ASC`
    )
    .all(iterationId) as SpecRow[];
}

/** Link approved specs to one iteration (idempotent per pair). */
export function linkSpecsToIteration(iterationId: number, specIds: number[]): void {
  if (specIds.length === 0) return;
  runMigrations();
  const db = getDb();
  const link = db.prepare(
    "INSERT OR IGNORE INTO iteration_specs (iteration_id, spec_id) VALUES (?, ?)"
  );
  db.transaction(() => {
    for (const specId of specIds) link.run(iterationId, specId);
  })();
}

/**
 * Drop all spec links from one iteration. Used when an iteration stops on
 * open clarifications before any work happens: the specs stay approved and
 * re-bridge once the customer answers.
 */
export function unlinkSpecsFromIteration(iterationId: number): void {
  runMigrations();
  getDb().prepare("DELETE FROM iteration_specs WHERE iteration_id = ?").run(iterationId);
}
