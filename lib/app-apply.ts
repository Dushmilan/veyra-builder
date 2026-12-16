import type { AppSpec } from "./app-spec";
import { seedUuid } from "./seed";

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
  const payload = {
    organizationId: input.organizationId,
    spec: input.spec,
    seed: input.seedRows.map((row) => ({
      entity: row.entity,
      id: appSeedId(seedNamespace, row.entity, row.key),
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
