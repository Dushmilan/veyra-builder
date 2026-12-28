import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalJson, sha256Hex } from "../learning/util";
import { validateDomainModel, type DomainModel } from "../domain-architecture/domain-model";

export const BUSINESS_DOSSIER_SCHEMA = "veyra-business-dossier-1" as const;
export const BUSINESS_DOSSIER_VERSION = 1;

export interface BusinessDossierSource {
  kind: string;
  ref: string;
  sha256?: string;
  note?: string;
}

export interface BusinessDossier {
  schema: typeof BUSINESS_DOSSIER_SCHEMA;
  schemaVersion: number;
  id: string;
  version: string;
  title: string;
  business: {
    name: string;
    description: string;
    domain: string;
  };
  sources: BusinessDossierSource[];
  scope?: {
    included?: string[];
    excluded?: string[];
  };
  assumptions?: Array<{
    id: string;
    statement: string;
    basis: string;
    sourceRef?: string;
  }>;
  domain: DomainModel;
  review?: {
    status: string;
    reviewer: string | null;
    reviewedAt: string | null;
    notes?: string;
  };
}

export interface LoadedBusinessDossier {
  path: string;
  dossier: BusinessDossier;
  domain: DomainModel;
  /** Digest of the whole dossier artifact (excluding nothing). */
  dossierDigest: string;
  /** Digest of the canonical domain model used for verification bindings. */
  domainBundleDigest: string;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function businessDossierDigest(dossier: BusinessDossier): string {
  return sha256Hex(canonicalJson(dossier));
}

export function businessDomainDigest(domain: DomainModel): string {
  return sha256Hex(canonicalJson(domain));
}

export function parseBusinessDossier(input: unknown): { ok: boolean; issues: string[]; dossier: BusinessDossier | null } {
  const issues: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, issues: ["dossier must be a JSON object"], dossier: null };
  }
  const raw = input as Record<string, unknown>;
  if (raw.schema !== BUSINESS_DOSSIER_SCHEMA) {
    issues.push(`$.schema must be ${BUSINESS_DOSSIER_SCHEMA}`);
  }
  if (raw.schemaVersion !== BUSINESS_DOSSIER_VERSION) {
    issues.push(`$.schemaVersion must be ${BUSINESS_DOSSIER_VERSION}`);
  }
  if (!nonEmpty(raw.id)) issues.push("$.id is required");
  if (!nonEmpty(raw.version)) issues.push("$.version is required");
  if (!nonEmpty(raw.title)) issues.push("$.title is required");
  if (!raw.business || typeof raw.business !== "object" || Array.isArray(raw.business)) {
    issues.push("$.business must be an object");
  } else {
    const business = raw.business as Record<string, unknown>;
    if (!nonEmpty(business.name)) issues.push("$.business.name is required");
    if (!nonEmpty(business.description)) issues.push("$.business.description is required");
    if (!nonEmpty(business.domain)) issues.push("$.business.domain is required");
  }
  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    issues.push("$.sources must contain at least one source reference");
  } else {
    raw.sources.forEach((source, index) => {
      if (!source || typeof source !== "object" || Array.isArray(source)) {
        issues.push(`$.sources[${index}] must be an object`);
        return;
      }
      const item = source as Record<string, unknown>;
      if (!nonEmpty(item.kind)) issues.push(`$.sources[${index}].kind is required`);
      if (!nonEmpty(item.ref)) issues.push(`$.sources[${index}].ref is required`);
      if (item.sha256 !== undefined && (typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256))) {
        issues.push(`$.sources[${index}].sha256 must be a lowercase sha256 hex digest`);
      }
    });
  }
  const domainResult = validateDomainModel(raw.domain);
  if (!domainResult.ok || !domainResult.domain) {
    for (const issue of domainResult.issues) issues.push(`$.domain.${issue.path}: ${issue.message}`);
  }
  if (issues.length > 0 || !domainResult.domain) {
    return { ok: false, issues, dossier: null };
  }
  return { ok: true, issues: [], dossier: raw as unknown as BusinessDossier };
}

export function loadBusinessDossier(path: string): LoadedBusinessDossier {
  const resolved = resolve(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`failed to read business dossier ${resolved}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const result = parseBusinessDossier(parsed);
  if (!result.ok || !result.dossier) {
    throw new Error(`invalid business dossier ${resolved}: ${result.issues.join("; ")}`);
  }
  const dossier = result.dossier;
  return {
    path: resolved,
    dossier,
    domain: dossier.domain,
    dossierDigest: businessDossierDigest(dossier),
    domainBundleDigest: businessDomainDigest(dossier.domain),
  };
}
