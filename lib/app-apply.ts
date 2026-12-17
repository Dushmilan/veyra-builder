import type { AppSpec } from "./app-spec";
import { seedUuid } from "./seed";
import {
  evaluateSeedRowsForCreate,
  projectSeedRowsForSpec,
  type SeedValidationIssue,
} from "./app-seed";

/**
 * Candidate runtime app-spec application (App Spec v1).
 *
 * The pipeline calls the staged candidate's own internal API
 * (`POST /api/v1/internal/app/apply`) so the running app applies the
 * validated spec and idempotent seed rows before screenshots are taken.
 * Fail closed: non-2xx, transport failures, and malformed responses all
 * throw; the pipeline pauses instead of capturing an unapplied candidate.
 */

export const INTERNAL_TOKEN_HEADER = "X-VEYRA-Internal-Token";
export const DEFAULT_INTERNAL_TOKEN = "local-dev-internal-token";

/** Token shared with preview procs (same value wired by previewEnvFor). */
export function previewInternalToken(env: Record<string, string | undefined> = process.env): string {
  const raw = env.VEYRA_INTERNAL_TOKEN;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : DEFAULT_INTERNAL_TOKEN;
}

export type AppApplyMode = "apply" | "sync";

export interface AppSeedRow {
  entity: string;
  key: string;
  data: Record<string, unknown>;
}

export interface ApplyAppSpecInput {
  apiBaseUrl: string;
  internalToken: string;
  organizationId: string;
  spec: AppSpec | unknown;
  seedRows: AppSeedRow[];
  mode: AppApplyMode;
  /**
   * Org slug used to derive deterministic seed UUIDs from lib/seed.ts
   * (`seedUuid(slug, "app-seed", entity, key)`). Falls back to
   * `organizationId` when omitted so callers/tests can still be
   * deterministic without a slug.
   */
  slug?: string;
  /** Injectable fetch for unit tests; defaults to global fetch. */
  fetch?: typeof fetch;
}

export interface ApplyAppSpecResult {
  specVersion: string | number;
  specHash: string;
  specChanged: boolean;
  seedCreated: number;
  seedUpdated: number;
  seedSkipped: number;
}

/** Deterministic seed row UUID for one org + entity + key. */
export function appSeedId(slugOrOrgId: string, entity: string, key: string): string {
  return seedUuid(slugOrOrgId, "app-seed", entity, key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface SeedRelationField {
  key: string;
  targetEntity: string;
}

interface SeedEntityMeta {
  titleField: string | null;
  relations: SeedRelationField[];
}

function seedEntityMeta(spec: unknown): Map<string, SeedEntityMeta> {
  const meta = new Map<string, SeedEntityMeta>();
  if (!isRecord(spec) || !Array.isArray(spec.entities)) return meta;
  for (const rawEntity of spec.entities) {
    if (!isRecord(rawEntity) || typeof rawEntity.key !== "string") continue;
    const relations: SeedRelationField[] = [];
    if (Array.isArray(rawEntity.fields)) {
      for (const rawField of rawEntity.fields) {
        if (
          isRecord(rawField) &&
          rawField.type === "relation" &&
          typeof rawField.key === "string" &&
          isRecord(rawField.relation) &&
          typeof rawField.relation.entity === "string"
        ) {
          relations.push({ key: rawField.key, targetEntity: rawField.relation.entity });
        }
      }
    }
    meta.set(rawEntity.key, {
      titleField: typeof rawEntity.titleField === "string" ? rawEntity.titleField : null,
      relations,
    });
  }
  return meta;
}

function normalizeRefName(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Setup form rows reference related records by their display title (e.g.
 * `pet: "Bella"`, `doctor: "Dr. Maya Chen"`), while the runtime seed
 * contract expects relation fields to hold the target records' UUIDs. Map
 * those names onto the deterministic seed-row ids so forward references
 * between seed rows resolve atomically; UUID values pass through, and
 * unknown/ambiguous names fail closed before anything is posted.
 */
export function resolveSeedRelations(
  spec: unknown,
  rows: AppSeedRow[],
  seedNamespace: string,
  organizationId: string,
  errorPrefix = `apply app spec failed for organization ${organizationId}`
): { entity: string; key: string; id: string; data: Record<string, unknown> }[] {
  const meta = seedEntityMeta(spec);
  const withIds = rows.map((row) => ({
    entity: row.entity,
    key: row.key,
    id: appSeedId(seedNamespace, row.entity, row.key),
    data: row.data,
  }));
  const byEntity = new Map<string, { entity: string; key: string; id: string; data: Record<string, unknown> }[]>();
  for (const row of withIds) {
    const list = byEntity.get(row.entity) ?? [];
    list.push(row);
    byEntity.set(row.entity, list);
  }
  const targetIndexes = new Map<string, Map<string, Set<string>>>();
  const indexFor = (entity: string): Map<string, Set<string>> => {
    let index = targetIndexes.get(entity);
    if (index) return index;
    index = new Map<string, Set<string>>();
    const entityMeta = meta.get(entity);
    const titleField = entityMeta?.titleField;
    for (const row of byEntity.get(entity) ?? []) {
      const refs: string[] = [row.key];
      if (titleField) {
        const title = row.data[titleField];
        if (typeof title === "string" && title.trim().length > 0) refs.push(title);
      }
      for (const raw of refs) {
        const name = normalizeRefName(raw);
        if (name.length === 0) continue;
        const ids = index.get(name) ?? new Set<string>();
        ids.add(row.id);
        index.set(name, ids);
      }
    }
    targetIndexes.set(entity, index);
    return index;
  };

  const resolveValue = (
    row: (typeof withIds)[number],
    fieldKey: string,
    targetEntity: string,
    value: unknown
  ): unknown => {
    const resolveOne = (item: unknown): unknown => {
      if (typeof item !== "string") return item;
      const trimmed = item.trim();
      if (trimmed.length === 0) return item;
      if (UUID_PATTERN.test(trimmed)) return trimmed;
      const ids = indexFor(targetEntity).get(normalizeRefName(trimmed));
      if (!ids || ids.size === 0) {
        throw new Error(
          `${errorPrefix}: seed ${row.entity}/${row.key} field ${fieldKey} references unknown ${targetEntity} "${item}"`
        );
      }
      if (ids.size > 1) {
        throw new Error(
          `${errorPrefix}: seed ${row.entity}/${row.key} field ${fieldKey} has ambiguous ${targetEntity} "${item}"`
        );
      }
      return [...ids][0];
    };
    if (Array.isArray(value)) return value.map(resolveOne);
    return resolveOne(value);
  };

  return withIds.map((row) => {
    const relations = meta.get(row.entity)?.relations ?? [];
    if (relations.length === 0) return row;
    let data = row.data;
    for (const relation of relations) {
      if (!(relation.key in data)) continue;
      const current = data[relation.key];
      if (current === null || current === undefined) continue;
      if (Array.isArray(current) && current.length === 0) continue;
      if (typeof current === "string" && current.trim().length === 0) continue;
      if (data === row.data) data = { ...row.data };
      data[relation.key] = resolveValue(row, relation.key, relation.targetEntity, current);
    }
    return { ...row, data };
  });
}

export interface PreparedSeedRow {
  entity: string;
  key: string;
  id: string;
  data: Record<string, unknown>;
}

export function formatSeedValidationIssues(issues: SeedValidationIssue[]): string {
  return issues
    .slice(0, 20)
    .map((issue) => `${issue.path}: ${issue.message}`)
    .join("; ");
}

/**
 * Single source of truth for the seed rows sent to the runtime apply endpoint
 * (and represented in `app-spec/seed.json`): project brief rows onto the
 * effective spec, resolve relation names to deterministic seed ids, then
 * evaluate create rules/defaults so derived fields match the runtime create
 * path. Fails closed with actionable diagnostics on invalid rows/rejections.
 */
export function prepareSeedRowsForSpec(input: {
  spec: AppSpec | unknown;
  seedRows: AppSeedRow[];
  /** Slug (or organization id fallback) used for deterministic seed UUIDs. */
  namespace: string;
  organizationId?: string;
  /** Project raw brief rows onto the spec first (drop removed entities/fields). */
  project?: boolean;
  errorPrefix?: string;
}): PreparedSeedRow[] {
  const orgId = input.organizationId ?? input.namespace;
  const errorPrefix =
    input.errorPrefix ?? `apply app spec failed for organization ${orgId}`;
  const specRows = input.project
    ? projectSeedRowsForSpec(input.seedRows, input.spec as AppSpec)
    : input.seedRows;
  const resolved = resolveSeedRelations(
    input.spec,
    specRows,
    input.namespace,
    orgId,
    errorPrefix
  );
  const evaluated = evaluateSeedRowsForCreate(input.spec as AppSpec, resolved);
  if (evaluated.issues.length > 0) {
    throw new Error(
      `${errorPrefix}: seed validation failed: ${formatSeedValidationIssues(evaluated.issues)}`
    );
  }
  return evaluated.rows.map((row) => ({
    entity: row.entity,
    key: row.key,
    id: row.id,
    data: row.data,
  }));
}

function formatErrorEnvelope(body: unknown, fallback: string): string {
  if (isRecord(body)) {
    const err = body.error;
    if (isRecord(err)) {
      const code = typeof err.code === "string" ? err.code : "";
      const message = typeof err.message === "string" ? err.message : "";
      const details = err.details !== undefined ? ` details=${safeJson(err.details)}` : "";
      const parts = [code, message].filter((p) => p.length > 0);
      if (parts.length > 0) return `${parts.join(": ")}${details}`;
    }
    if (typeof err === "string" && err.length > 0) {
      const msg = typeof body.message === "string" && body.message.length > 0 ? `: ${body.message}` : "";
      const details = body.details !== undefined ? ` details=${safeJson(body.details)}` : "";
      return `${err}${msg}${details}`;
    }
    if (typeof body.message === "string" && body.message.length > 0) {
      const code = typeof body.code === "string" && body.code.length > 0 ? `${body.code}: ` : "";
      const details = body.details !== undefined ? ` details=${safeJson(body.details)}` : "";
      return `${code}${body.message}${details}`;
    }
  }
  return fallback;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value).slice(0, 500);
  } catch {
    return String(value).slice(0, 500);
  }
}

function parseResponseResult(value: unknown): ApplyAppSpecResult | null {
  if (!isRecord(value)) return null;
  const payload = isRecord(value.data) ? value.data : value;
  const { specVersion, specHash, specChanged, seedCreated, seedUpdated, seedSkipped } = payload;
  if (!(typeof specVersion === "string" && specVersion.length > 0) && !(typeof specVersion === "number" && Number.isFinite(specVersion))) {
    return null;
  }
  if (typeof specHash !== "string" || specHash.length === 0) return null;
  if (typeof specChanged !== "boolean") return null;
  for (const n of [seedCreated, seedUpdated, seedSkipped]) {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return null;
  }
  return {
    specVersion,
    specHash,
    specChanged,
    seedCreated: seedCreated as number,
    seedUpdated: seedUpdated as number,
    seedSkipped: seedSkipped as number,
  };
}

/**
 * POST the spec + deterministic seed rows to a live candidate's internal
 * apply endpoint. Each seed row gets a stable UUID derived from the slug
 * (or organizationId fallback), so repeated applies/iterations are
 * idempotent and never wipe existing preview data.
 */
export async function applyAppSpecToCandidate(
  input: ApplyAppSpecInput
): Promise<ApplyAppSpecResult> {
  if (!input.apiBaseUrl || input.apiBaseUrl.trim().length === 0) {
    throw new Error("apply app spec failed: apiBaseUrl must not be empty");
  }
  if (!input.internalToken || input.internalToken.trim().length === 0) {
    throw new Error("apply app spec failed: internalToken must not be empty");
  }
  if (!input.organizationId || input.organizationId.trim().length === 0) {
    throw new Error("apply app spec failed: organizationId must not be empty");
  }
  if (input.mode !== "apply" && input.mode !== "sync") {
    throw new Error(`apply app spec failed: invalid mode ${JSON.stringify(input.mode)}`);
  }
  const seedNamespace =
    typeof input.slug === "string" && input.slug.trim().length > 0
      ? input.slug.trim()
      : input.organizationId.trim();
  const resolvedSeed = prepareSeedRowsForSpec({
    spec: input.spec,
    seedRows: input.seedRows,
    namespace: seedNamespace,
    organizationId: input.organizationId.trim(),
  });
  const payload = {
    organizationId: input.organizationId,
    spec: input.spec,
    seed: resolvedSeed.map((row) => ({
      entity: row.entity,
      id: row.id,
      data: row.data,
    })),
    mode: input.mode,
  };
  const base = input.apiBaseUrl.trim().replace(/\/+$/, "");
  const url = `${base}/api/v1/internal/app/apply`;
  const fetchFn = input.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [INTERNAL_TOKEN_HEADER]: input.internalToken.trim(),
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw new Error(
      `apply app spec request failed (${url}): ${(err as Error).message ?? String(err)}`
    );
  }
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  let body: unknown = null;
  if (text.trim().length > 0) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    const detail = formatErrorEnvelope(
      body,
      text.trim().length > 0 ? text.trim().slice(0, 500) : response.statusText || "request failed"
    );
    throw new Error(
      `apply app spec failed for organization ${input.organizationId} (HTTP ${response.status}): ${detail}`
    );
  }
  const result = parseResponseResult(body);
  if (!result) {
    throw new Error(
      `apply app spec failed for organization ${input.organizationId}: candidate returned malformed apply response`
    );
  }
  return result;
}
