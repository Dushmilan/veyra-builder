import { randomUUID } from "node:crypto";
import { getDb, runMigrations } from "../db";
import { canonicalJson, sha256Hex } from "./util";
import { redactValue } from "./redact";

/**
 * Three-scope knowledge repository.
 *
 * - `agent`: role/agent-specific lessons.
 * - `shared_engineering`: abstracted, customer-independent engineering knowledge.
 * - `business`: customer-specific knowledge; requires organization_id and is
 *   never returned outside that organization.
 *
 * Statuses: candidate -> under_evaluation -> validated -> promoted,
 * plus rejected and superseded (historical rows are never deleted).
 */

export const KNOWLEDGE_SCOPES = ["agent", "shared_engineering", "business"] as const;
export type KnowledgeScope = (typeof KNOWLEDGE_SCOPES)[number];

export const KNOWLEDGE_STATUSES = [
  "candidate",
  "under_evaluation",
  "validated",
  "promoted",
  "rejected",
  "superseded",
] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

export const STATUS_TRANSITIONS: Record<KnowledgeStatus, KnowledgeStatus[]> = {
  candidate: ["under_evaluation", "rejected", "superseded"],
  under_evaluation: ["validated", "rejected", "superseded"],
  validated: ["promoted", "rejected", "superseded"],
  promoted: ["superseded", "rejected"],
  rejected: ["superseded"],
  superseded: [],
};

export interface KnowledgeEntryInput {
  scope: KnowledgeScope;
  organizationId?: number | null;
  agent?: string | null;
  roles?: string[];
  category: string;
  title: string;
  description: string;
  conditions?: string[];
  limitations?: string[];
  evidenceRefs?: string[];
  originatingExecutionIds?: string[];
  confidence?: number;
  evidenceStrength?: "weak" | "moderate" | "strong";
  status?: KnowledgeStatus;
  supersedesId?: string | null;
  expiresAt?: string | null;
  reviewAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface KnowledgeEntry {
  id: string;
  scope: KnowledgeScope;
  organization_id: number | null;
  agent: string | null;
  roles_json: string;
  category: string;
  title: string;
  description: string;
  conditions_json: string;
  limitations_json: string;
  evidence_refs_json: string;
  originating_execution_ids_json: string;
  confidence: number;
  evidence_strength: string;
  status: KnowledgeStatus;
  version: number;
  supersedes_id: string | null;
  expires_at: string | null;
  review_at: string | null;
  content_hash: string;
  metadata_json: string;
  created_at: string;
  updated_at: string;
  validated_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const clean = item.replace(/\s+/g, " ").trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

export function knowledgeContentHash(entry: {
  scope: KnowledgeScope;
  organizationId: number | null;
  agent: string | null;
  roles: string[];
  category: string;
  title: string;
  description: string;
  conditions: string[];
}): string {
  return sha256Hex(
    canonicalJson({
      scope: entry.scope,
      organizationId: entry.organizationId,
      agent: entry.agent,
      roles: [...entry.roles].sort(),
      category: entry.category,
      title: entry.title,
      description: entry.description,
      conditions: [...entry.conditions].sort(),
    })
  );
}

export function createKnowledgeEntry(input: KnowledgeEntryInput): KnowledgeEntry {
  runMigrations();
  if (!KNOWLEDGE_SCOPES.includes(input.scope)) {
    throw new Error(`invalid knowledge scope ${JSON.stringify(input.scope)}`);
  }
  const orgId = input.organizationId ?? null;
  if (input.scope === "business" && (orgId === null || !Number.isInteger(orgId) || orgId <= 0)) {
    throw new Error("business knowledge requires an organizationId");
  }
  if (input.scope !== "business" && orgId !== null) {
    throw new Error(`${input.scope} knowledge must not carry an organizationId`);
  }
  const title = input.title.trim();
  const description = input.description.trim();
  const category = input.category.trim();
  if (!title || !description || !category) {
    throw new Error("knowledge entry requires category, title and description");
  }
  const roles = normalizeStringList(input.roles ?? []);
  const conditions = normalizeStringList(input.conditions ?? []);
  const cleanDescription = redactValue(description) as string;
  const cleanTitle = redactValue(title) as string;
  const scope = input.scope;
  const contentHash = knowledgeContentHash({
    scope,
    organizationId: orgId,
    agent: input.agent ?? null,
    roles,
    category,
    title: cleanTitle,
    description: cleanDescription,
    conditions,
  });
  const id = `kn_${randomUUID().replace(/-/g, "")}`;
  const ts = nowIso();
  const cleanMetadata = input.metadata ? (redactValue(input.metadata) as Record<string, unknown>) : {};
  const evidenceRefs = normalizeStringList(input.evidenceRefs ?? []);
  const originIds = normalizeStringList(input.originatingExecutionIds ?? []);
  getDb()
    .prepare(
      `INSERT INTO knowledge_entries
        (id, scope, organization_id, agent, roles_json, category, title, description,
         conditions_json, limitations_json, evidence_refs_json, originating_execution_ids_json,
         confidence, evidence_strength, status, version, supersedes_id, expires_at, review_at,
         content_hash, metadata_json, created_at, updated_at, validated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      scope,
      orgId,
      input.agent ?? null,
      canonicalJson(roles),
      category,
      cleanTitle,
      cleanDescription,
      canonicalJson(conditions),
      canonicalJson(normalizeStringList(input.limitations ?? [])),
      canonicalJson(evidenceRefs),
      canonicalJson(originIds),
      Math.max(0, Math.min(1, input.confidence ?? 0.5)),
      input.evidenceStrength ?? "weak",
      input.status ?? "candidate",
      input.supersedesId ?? null,
      input.expiresAt ?? null,
      input.reviewAt ?? null,
      contentHash,
      canonicalJson(cleanMetadata),
      ts,
      ts,
      input.status === "validated" || input.status === "promoted" ? ts : null
    );
  for (const ref of evidenceRefs) {
    const [type, ...rest] = ref.includes(":") ? ref.split(":") : ["reference", ref];
    addKnowledgeEvidence(id, type!, rest.join(":") || ref);
  }
  return getKnowledgeEntry(id)!;
}

export function addKnowledgeEvidence(knowledgeId: string, evidenceType: string, ref: string, sha256?: string): void {
  runMigrations();
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO knowledge_evidence (knowledge_id, evidence_type, ref, sha256, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(knowledgeId, evidenceType, ref, sha256 ?? null, nowIso());
}

export function getKnowledgeEntry(id: string): KnowledgeEntry | null {
  runMigrations();
  const row = getDb().prepare("SELECT * FROM knowledge_entries WHERE id = ?").get(id) as KnowledgeEntry | undefined;
  return row ?? null;
}

export function setKnowledgeStatus(
  id: string,
  status: KnowledgeStatus,
  opts: { actor?: string; reason?: string } = {}
): KnowledgeEntry {
  runMigrations();
  const current = getKnowledgeEntry(id);
  if (!current) throw new Error(`unknown knowledge entry ${id}`);
  if (!KNOWLEDGE_STATUSES.includes(status)) throw new Error(`invalid knowledge status ${status}`);
  if (!STATUS_TRANSITIONS[current.status].includes(status)) {
    throw new Error(`invalid knowledge status transition ${current.status} -> ${status}`);
  }
  const ts = nowIso();
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE knowledge_entries
         SET status = ?, updated_at = ?,
             validated_at = CASE WHEN ? IN ('validated','promoted') AND validated_at IS NULL THEN ? ELSE validated_at END
       WHERE id = ?`
    ).run(status, ts, status, ts, id);
    db.prepare(
      `INSERT INTO knowledge_status_history (knowledge_id, from_status, to_status, actor, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, current.status, status, opts.actor ?? "system", opts.reason ?? null, ts);
  });
  tx();
  return getKnowledgeEntry(id)!;
}

export function supersedeKnowledgeEntry(oldId: string, newId: string, opts: { actor?: string; reason?: string } = {}): KnowledgeEntry {
  runMigrations();
  const next = getKnowledgeEntry(newId);
  if (!next) throw new Error(`unknown replacement knowledge entry ${newId}`);
  if (oldId === newId) throw new Error("a knowledge entry cannot supersede itself");
  const updated = setKnowledgeStatus(oldId, "superseded", opts);
  getDb().prepare("UPDATE knowledge_entries SET supersedes_id = ? WHERE id = ?").run(oldId, newId);
  return updated;
}

export interface KnowledgeQuery {
  scope?: KnowledgeScope;
  organizationId?: number | null;
  agent?: string;
  role?: string;
  category?: string;
  status?: KnowledgeStatus | KnowledgeStatus[];
  includeExpired?: boolean;
  limit?: number;
}

export function listKnowledgeEntries(query: KnowledgeQuery = {}): KnowledgeEntry[] {
  runMigrations();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (query.scope) {
    clauses.push("scope = ?");
    params.push(query.scope);
  }
  if (query.scope === "business") {
    if (query.organizationId === undefined || query.organizationId === null) {
      // Fail closed: never enumerate business knowledge without a tenant.
      return [];
    }
    clauses.push("organization_id = ?");
    params.push(query.organizationId);
  } else if (query.organizationId !== undefined) {
    clauses.push("(organization_id = ? OR organization_id IS NULL)");
    params.push(query.organizationId);
  }
  if (query.agent) {
    clauses.push("agent = ?");
    params.push(query.agent);
  }
  if (query.category) {
    clauses.push("category = ?");
    params.push(query.category);
  }
  if (query.status) {
    const statuses = Array.isArray(query.status) ? query.status : [query.status];
    clauses.push(`status IN (${statuses.map(() => "?").join(",")})`);
    params.push(...statuses);
  }
  if (!query.includeExpired) {
    clauses.push("(expires_at IS NULL OR expires_at > ?)");
    params.push(nowIso());
  }
  const limit = Math.max(1, Math.min(query.limit ?? 200, 2000));
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = getDb()
    .prepare(`SELECT * FROM knowledge_entries ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...params, limit) as KnowledgeEntry[];
  if (query.role) {
    return rows.filter((row) => {
      const roles = JSON.parse(row.roles_json) as string[];
      return roles.length === 0 || roles.includes(query.role!);
    });
  }
  return rows;
}

export interface KnowledgeConflict {
  entryA: string;
  entryB: string;
  reason: string;
}

/**
 * Detect potentially contradictory entries: same scope/tenant/agent/category,
 * overlapping roles and conditions, identical title, different content, both
 * live and neither superseding the other.
 */
export function detectKnowledgeConflicts(query: { organizationId?: number | null } = {}): KnowledgeConflict[] {
  runMigrations();
  const entries = listKnowledgeEntries({ organizationId: query.organizationId }).filter(
    (entry) =>
      entry.status !== "rejected" &&
      entry.status !== "superseded" &&
      (entry.scope !== "business" || (query.organizationId !== undefined && entry.organization_id === query.organizationId))
  );
  const conflicts: KnowledgeConflict[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i]!;
      const b = entries[j]!;
      if (a.scope !== b.scope) continue;
      if (a.organization_id !== b.organization_id) continue;
      if (a.agent !== b.agent) continue;
      if (a.category !== b.category) continue;
      if (a.supersedes_id === b.id || b.supersedes_id === a.id) continue;
      if (a.content_hash === b.content_hash) continue;
      const rolesA = JSON.parse(a.roles_json) as string[];
      const rolesB = JSON.parse(b.roles_json) as string[];
      const roleOverlap =
        rolesA.length === 0 || rolesB.length === 0 || rolesA.some((role) => rolesB.includes(role));
      if (!roleOverlap) continue;
      const condA = JSON.parse(a.conditions_json) as string[];
      const condB = JSON.parse(b.conditions_json) as string[];
      const conditionOverlap =
        condA.length === 0 || condB.length === 0 || condA.some((cond) => condB.includes(cond));
      if (!conditionOverlap) continue;
      if (a.title.trim().toLowerCase() === b.title.trim().toLowerCase()) {
        conflicts.push({ entryA: a.id, entryB: b.id, reason: "same title/category/scope but different content" });
      }
    }
  }
  return conflicts;
}
