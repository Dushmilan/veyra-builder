import { createHash } from "node:crypto";

/**
 * Shared primitives for the three-layer domain-driven architecture artifacts
 * (Layer 1 baseline capabilities, Layer 2 domain architecture, Layer 3
 * domain-driven application experience).
 *
 * Every pipeline-owned sidecar carries an explicit owner, schema version,
 * source revision (when materialized by the pipeline) and a detached content
 * seal (`integrity.contentHash`). The seal is computed over the artifact
 * without its `integrity` field, so tampering or stale sidecars are detected
 * deterministically.
 */

export const DOMAIN_ARCHITECTURE_OWNER_PIPELINE = "pipeline" as const;
export const DOMAIN_ARCHITECTURE_OWNER_PLATFORM = "platform" as const;
export const DOMAIN_ARCHITECTURE_ARTIFACT_SCHEMA = "veyra-artifact-owner-1" as const;
export const DOMAIN_ARCHITECTURE_VERSION = "1.0.0" as const;
export const DOMAIN_ARCHITECTURE_INTEGRITY_ALGO = "sha256" as const;

export interface DomainArchitectureIssue {
  path: string;
  message: string;
}

export interface ArtifactIntegrity {
  algorithm: typeof DOMAIN_ARCHITECTURE_INTEGRITY_ALGO;
  contentHash: string;
}

export interface ArtifactOwnershipMeta {
  owner: "pipeline" | "platform";
  schema: string;
  sourceRevision?: string;
  integrity?: ArtifactIntegrity;
}

export const SLUG_RE = /^[a-z][a-z0-9_-]{0,79}$/;
export const SNAKE_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const SHA_RE = /^[0-9a-f]{40}$/;
export const SHA256_REF_RE = /^sha256:[0-9a-f]{64}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function readString(
  value: unknown,
  path: string,
  issues: DomainArchitectureIssue[],
  opts: { required?: boolean; max?: number; allowEmpty?: boolean } = {}
): string {
  const required = opts.required !== false;
  const max = opts.max ?? 2000;
  if (value === undefined || value === null) {
    if (required) issues.push({ path, message: `${path}: must be a non-empty string` });
    return "";
  }
  if (typeof value !== "string") {
    issues.push({ path, message: `${path}: must be a string` });
    return "";
  }
  const trimmed = value.trim();
  if (!opts.allowEmpty && trimmed.length === 0) {
    if (required) issues.push({ path, message: `${path}: must be a non-empty string` });
    return "";
  }
  if (trimmed.length > max) {
    issues.push({ path, message: `${path}: must be at most ${max} characters` });
    return trimmed.slice(0, max);
  }
  return trimmed;
}

export function readSlug(
  value: unknown,
  path: string,
  issues: DomainArchitectureIssue[],
  opts: { pattern?: RegExp; patternLabel?: string } = {}
): string {
  const pattern = opts.pattern ?? SLUG_RE;
  const label = opts.patternLabel ?? "a lowercase slug (letters, digits, - or _)";
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push({ path, message: `${path}: must be a non-empty string` });
    return "";
  }
  const trimmed = value.trim();
  if (!pattern.test(trimmed)) {
    issues.push({ path, message: `${path}: must be ${label}` });
    return trimmed;
  }
  return trimmed;
}

export function readStringArray(
  value: unknown,
  path: string,
  issues: DomainArchitectureIssue[],
  opts: { required?: boolean; maxItems?: number; itemMax?: number; nonEmptyItems?: boolean } = {}
): string[] {
  const required = opts.required === true;
  const maxItems = opts.maxItems ?? 100;
  const itemMax = opts.itemMax ?? 500;
  if (value === undefined || value === null) {
    if (required) issues.push({ path, message: `${path}: must be an array of strings` });
    return [];
  }
  if (!Array.isArray(value)) {
    issues.push({ path, message: `${path}: must be an array of strings` });
    return [];
  }
  if (value.length > maxItems) {
    issues.push({ path, message: `${path}: must contain at most ${maxItems} entries` });
  }
  const out: string[] = [];
  value.slice(0, maxItems).forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (typeof item !== "string" || (opts.nonEmptyItems !== false && item.trim().length === 0)) {
      issues.push({ path: itemPath, message: `${itemPath}: must be a non-empty string` });
      return;
    }
    const trimmed = item.trim();
    if (trimmed.length > itemMax) {
      issues.push({ path: itemPath, message: `${itemPath}: must be at most ${itemMax} characters` });
      return;
    }
    out.push(trimmed);
  });
  return out;
}

export function readBoolean(
  value: unknown,
  path: string,
  issues: DomainArchitectureIssue[],
  opts: { required?: boolean } = {}
): boolean | undefined {
  if (value === undefined || value === null) {
    if (opts.required) issues.push({ path, message: `${path}: must be a boolean` });
    return undefined;
  }
  if (typeof value !== "boolean") {
    issues.push({ path, message: `${path}: must be a boolean` });
    return undefined;
  }
  return value;
}

export function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  issues: DomainArchitectureIssue[]
): T | undefined {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    issues.push({ path, message: `${path}: must be one of ${allowed.join("|")}` });
    return undefined;
  }
  return value as T;
}

export function checkAllowedKeys(
  obj: Record<string, unknown>,
  path: string,
  allowed: readonly string[],
  issues: DomainArchitectureIssue[]
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) {
      const child = path ? `${path}.${key}` : key;
      issues.push({
        path: child,
        message: `${child}: unknown property "${key}" (allowed keys: ${allowed.join(", ")})`,
      });
    }
  }
}

export function duplicateIds(
  ids: string[],
  collection: string,
  issues: DomainArchitectureIssue[]
): void {
  const seen = new Set<string>();
  ids.forEach((id, index) => {
    if (!id) return;
    if (seen.has(id)) {
      issues.push({
        path: `${collection}[${index}].id`,
        message: `${collection}[${index}].id: duplicate id ${JSON.stringify(id)}`,
      });
    }
    seen.add(id);
  });
}

/** Deterministic canonical JSON (sorted keys, undefined dropped). */
export function stableDomainJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableDomainJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableDomainJson(obj[key])}`)
    .join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function sha256Ref(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

export function stripIntegrity<T extends Record<string, unknown>>(
  artifact: T
): Omit<T, "integrity"> {
  const { integrity: _integrity, ...rest } = artifact;
  return rest;
}

export function computeArtifactIntegrityHash(artifact: Record<string, unknown>): string {
  return sha256Ref(stableDomainJson(stripIntegrity(artifact)));
}

/** Return a copy of the artifact with a detached content seal. */
export function sealArtifact<T extends Record<string, unknown>>(
  artifact: T,
  opts: { sourceRevision?: string } = {}
): T & { integrity: ArtifactIntegrity } {
  const body: Record<string, unknown> = { ...stripIntegrity(artifact) };
  if (opts.sourceRevision !== undefined) body.sourceRevision = opts.sourceRevision;
  return {
    ...(body as T),
    integrity: {
      algorithm: DOMAIN_ARCHITECTURE_INTEGRITY_ALGO,
      contentHash: computeArtifactIntegrityHash(body),
    },
  };
}

/**
 * Validate owner/schema/sourceRevision/integrity envelope fields shared by all
 * new sidecars. `requireSeal` is used for committed pipeline artifacts; planner
 * output before materialization may be unsealed.
 */
export function validateArtifactEnvelope(
  input: Record<string, unknown>,
  args: {
    path: string;
    schema: string;
    owner: "pipeline" | "platform";
    requireSeal?: boolean;
  },
  issues: DomainArchitectureIssue[]
): void {
  if (input.owner !== args.owner) {
    issues.push({
      path: `${args.path}.owner`,
      message: `${args.path}.owner: must be "${args.owner}"`,
    });
  }
  if (input.schema !== args.schema) {
    issues.push({
      path: `${args.path}.schema`,
      message: `${args.path}.schema: must be "${args.schema}"`,
    });
  }
  if (input.sourceRevision !== undefined && typeof input.sourceRevision !== "string") {
    issues.push({
      path: `${args.path}.sourceRevision`,
      message: `${args.path}.sourceRevision: must be a string when present`,
    });
  }
  const integrity = input.integrity;
  if (integrity === undefined) {
    if (args.requireSeal) {
      issues.push({
        path: `${args.path}.integrity`,
        message: `${args.path}.integrity: missing artifact seal`,
      });
    }
    return;
  }
  if (!isRecord(integrity)) {
    issues.push({
      path: `${args.path}.integrity`,
      message: `${args.path}.integrity: must be an object`,
    });
    return;
  }
  if (integrity.algorithm !== DOMAIN_ARCHITECTURE_INTEGRITY_ALGO) {
    issues.push({
      path: `${args.path}.integrity.algorithm`,
      message: `${args.path}.integrity.algorithm: must be "${DOMAIN_ARCHITECTURE_INTEGRITY_ALGO}"`,
    });
  }
  if (
    typeof integrity.contentHash !== "string" ||
    !SHA256_REF_RE.test(integrity.contentHash)
  ) {
    issues.push({
      path: `${args.path}.integrity.contentHash`,
      message: `${args.path}.integrity.contentHash: must be sha256:<64 hex>`,
    });
    return;
  }
  const expected = computeArtifactIntegrityHash(stripIntegrity(input));
  if (integrity.contentHash !== expected) {
    issues.push({
      path: `${args.path}.integrity.contentHash`,
      message: `${args.path}.integrity.contentHash: does not match artifact contents (expected ${expected})`,
    });
  }
}

export function normalizePath(value: string): string {
  let p = value.trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  return p.replace(/^\/+/, "");
}
