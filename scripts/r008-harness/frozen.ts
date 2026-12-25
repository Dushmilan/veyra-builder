/**
 * R-008 frozen-input verification helpers.
 *
 * Verifies the Phase 2 freeze before any Phase 4 cell starts: manifest artifact
 * hashes/sizes, oracle implementation/dossier hashes, reference freeze hashes,
 * and cross-file source hashes. Fail-closed; never mutates frozen artifacts.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { R008FrozenBusiness } from "./dynamic-discovery";

export const R008_MANIFEST_PATH = "docs/experiments/R-008-manifest.json";
export const R008_BUSINESSES_PATH = "docs/experiments/R-008-businesses.json";
export const R008_BASELINE_PATH = "docs/experiments/R-008/baseline-inventory.json";
export const R008_ORACLE_VERSION_PATH = "docs/experiments/R-008/oracle/oracle-version.json";
export const R008_ORACLE_IMPL_PATH = "scripts/r008-oracle.ts";
export const R008_REFERENCE_FREEZE_PATH = "docs/experiments/R-008/reference-freeze.json";

export interface ManifestArtifact {
  path: string;
  sha256: string;
  bytes: number;
  description?: string;
}

export interface R008Manifest {
  researchId: string;
  status: string;
  artifacts: ManifestArtifact[];
  nextStage?: { phase?: string; requirements?: string[]; gate?: string };
}

export interface R008OracleVersion {
  schemaVersion: string;
  implementation: { path: string; sha256: string; bytes: number };
  dossiers: Array<{ businessId: string; path: string; sha256: string; bytes: number }>;
}

export interface R008ReferenceFreeze {
  schemaVersion: number;
  baseline: {
    repository?: string;
    sourceRef?: string;
    commit: string;
    inventoryPath: string;
    inventorySha256: string;
    inventoryBytes?: number;
  };
  dossiers: Array<{ businessId: string; path: string; sha256: string; bytes: number }>;
  oracle: {
    versionPath: string;
    versionSha256: string;
    versionBytes?: number;
    implementationPath: string;
    implementationSha256: string;
    implementationBytes?: number;
  };
  references: Array<{
    businessId: string;
    path: string;
    sha256: string;
    bytes: number;
    sourceBriefSha256: string;
    sourceDossierSha256: string;
  }>;
}

export interface R008BusinessesFile {
  schemaVersion: number;
  businesses: R008FrozenBusiness[];
}

export interface FrozenR008 {
  root: string;
  manifest: R008Manifest;
  businesses: R008BusinessesFile;
  baseline: Record<string, unknown> & {
    source?: { commit?: string; sourceRef?: string };
    baselineCapabilities?: Array<Record<string, unknown>>;
  };
  oracleVersion: R008OracleVersion;
  referenceFreeze: R008ReferenceFreeze;
  baselineCommit: string;
  baselineInventorySha256: string;
  briefSha256ByBusiness: Record<string, string>;
  dossierSha256ByBusiness: Record<string, string>;
  manifestSha256: string;
}

export interface FrozenVerificationResult {
  ok: boolean;
  errors: string[];
  frozen: FrozenR008 | null;
}

export function sha256FileHex(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function sha256TextHex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function expectedHex(value: string): string {
  return value.startsWith("sha256:") ? value.slice("sha256:".length) : value;
}

export function readFrozenBusinesses(root: string): R008BusinessesFile {
  return readJson<R008BusinessesFile>(resolve(root, R008_BUSINESSES_PATH));
}

/**
 * Verify the frozen Phase 2 artifacts and load the inputs needed by the
 * Phase 4 harness. Returns errors instead of throwing so callers can record
 * failure evidence; callers must refuse to run cells when ok is false.
 */
export function verifyFrozenR008(rootInput = process.cwd()): FrozenVerificationResult {
  const root = resolve(rootInput);
  const errors: string[] = [];
  const requireFile = (rel: string): string | null => {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) {
      errors.push(`missing frozen file ${rel}`);
      return null;
    }
    return abs;
  };

  const manifestAbs = requireFile(R008_MANIFEST_PATH);
  if (!manifestAbs) return { ok: false, errors, frozen: null };
  let manifest: R008Manifest;
  try {
    manifest = readJson<R008Manifest>(manifestAbs);
  } catch (error) {
    errors.push(`manifest JSON invalid: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, errors, frozen: null };
  }
  if (manifest.researchId !== "R-008") errors.push(`manifest researchId is ${String(manifest.researchId)}, not R-008`);
  if (!Array.isArray(manifest.artifacts)) {
    errors.push("manifest artifacts must be an array");
    return { ok: false, errors, frozen: null };
  }
  for (const artifact of manifest.artifacts) {
    const abs = resolve(root, artifact.path);
    if (!existsSync(abs)) {
      errors.push(`manifest artifact missing: ${artifact.path}`);
      continue;
    }
    const bytes = readFileSync(abs);
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== artifact.sha256) {
      errors.push(`manifest hash mismatch for ${artifact.path}: ${sha} != ${artifact.sha256}`);
    }
    if (typeof artifact.bytes === "number" && bytes.length !== artifact.bytes) {
      errors.push(`manifest byte size mismatch for ${artifact.path}: ${bytes.length} != ${artifact.bytes}`);
    }
  }

  const businessesAbs = requireFile(R008_BUSINESSES_PATH);
  const baselineAbs = requireFile(R008_BASELINE_PATH);
  const oracleVersionAbs = requireFile(R008_ORACLE_VERSION_PATH);
  const oracleImplAbs = requireFile(R008_ORACLE_IMPL_PATH);
  const referenceFreezeAbs = requireFile(R008_REFERENCE_FREEZE_PATH);
  if (!businessesAbs || !baselineAbs || !oracleVersionAbs || !oracleImplAbs || !referenceFreezeAbs) {
    return { ok: false, errors, frozen: null };
  }

  const businesses = readJson<R008BusinessesFile>(businessesAbs);
  const baseline = readJson<FrozenR008["baseline"]>(baselineAbs);
  const oracleVersion = readJson<R008OracleVersion>(oracleVersionAbs);
  const referenceFreeze = readJson<R008ReferenceFreeze>(referenceFreezeAbs);

  if (!Array.isArray(businesses.businesses) || businesses.businesses.length !== 3) {
    errors.push("frozen businesses file must contain exactly 3 businesses");
  }
  const briefSha256ByBusiness: Record<string, string> = {};
  for (const business of businesses.businesses) {
    briefSha256ByBusiness[business.id] = sha256TextHex(business.businessDescription);
  }

  const baselineCommit = baseline.source?.commit ?? "";
  if (baselineCommit !== referenceFreeze.baseline.commit) {
    errors.push(
      `baseline commit mismatch: inventory ${baselineCommit || "(missing)"} vs freeze ${referenceFreeze.baseline.commit}`
    );
  }
  const baselineInventorySha256 = sha256FileHex(baselineAbs);
  if (baselineInventorySha256 !== referenceFreeze.baseline.inventorySha256) {
    errors.push("baseline inventory sha256 does not match reference-freeze");
  }

  const oracleImplSha = sha256FileHex(oracleImplAbs);
  if (oracleImplSha !== oracleVersion.implementation.sha256) {
    errors.push("oracle implementation sha256 does not match oracle-version");
  }
  if (oracleImplSha !== referenceFreeze.oracle.implementationSha256) {
    errors.push("oracle implementation sha256 does not match reference-freeze");
  }
  const oracleVersionSha = sha256FileHex(oracleVersionAbs);
  if (oracleVersionSha !== referenceFreeze.oracle.versionSha256) {
    errors.push("oracle-version sha256 does not match reference-freeze");
  }
  const dossierSha256ByBusiness: Record<string, string> = {};
  for (const dossier of oracleVersion.dossiers) {
    const abs = resolve(root, dossier.path);
    if (!existsSync(abs)) {
      errors.push(`missing dossier ${dossier.path}`);
      continue;
    }
    const sha = sha256FileHex(abs);
    dossierSha256ByBusiness[dossier.businessId] = sha;
    if (sha !== dossier.sha256) {
      errors.push(`dossier hash mismatch for ${dossier.businessId}`);
    }
    const freezeDossier = referenceFreeze.dossiers.find((d) => d.businessId === dossier.businessId);
    if (!freezeDossier || freezeDossier.sha256 !== sha) {
      errors.push(`dossier ${dossier.businessId} missing or mismatched in reference-freeze`);
    }
  }
  for (const business of businesses.businesses) {
    if (!dossierSha256ByBusiness[business.id]) {
      errors.push(`no pinned dossier for ${business.id}`);
    }
  }

  for (const ref of referenceFreeze.references) {
    const abs = resolve(root, ref.path);
    if (!existsSync(abs)) {
      errors.push(`missing reference ${ref.path}`);
      continue;
    }
    const bytes = readFileSync(abs);
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== ref.sha256) errors.push(`reference hash mismatch for ${ref.businessId}`);
    if (typeof ref.bytes === "number" && bytes.length !== ref.bytes) {
      errors.push(`reference byte size mismatch for ${ref.businessId}`);
    }
    try {
      const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
      if (
        parsed.sourceBriefSha256 !== `sha256:${briefSha256ByBusiness[ref.businessId] ?? ""}` ||
        parsed.sourceDossierSha256 !== `sha256:${dossierSha256ByBusiness[ref.businessId] ?? ""}`
      ) {
        errors.push(`reference ${ref.businessId} embedded source hashes do not match frozen inputs`);
      }
    } catch {
      errors.push(`reference ${ref.businessId} is not valid JSON`);
    }
  }

  if (errors.length > 0) return { ok: false, errors, frozen: null };
  return {
    ok: true,
    errors: [],
    frozen: {
      root,
      manifest,
      businesses,
      baseline,
      oracleVersion,
      referenceFreeze,
      baselineCommit,
      baselineInventorySha256,
      briefSha256ByBusiness,
      dossierSha256ByBusiness,
      manifestSha256: sha256FileHex(manifestAbs),
    },
  };
}

export function findBusiness(
  frozen: FrozenR008,
  businessId: string
): R008FrozenBusiness {
  const business = frozen.businesses.businesses.find((b) => b.id === businessId);
  if (!business) throw new Error(`unknown R-008 business ${JSON.stringify(businessId)}`);
  return business;
}

export function expectedDossierSha256(frozen: FrozenR008, businessId: string): string {
  const sha = frozen.dossierSha256ByBusiness[businessId];
  if (!sha) throw new Error(`no frozen dossier sha256 for ${businessId}`);
  return sha;
}

export function dossierPathFor(businessId: string): string {
  return `docs/experiments/R-008/dossiers/${businessId}.dossier.json`;
}

export function referencePathFor(businessId: string): string {
  return `docs/experiments/R-008/reference/${businessId}.reference.json`;
}

/** Assert a manifest artifact entry exists and matches its recorded hash. */
export function artifactEntryMatches(frozen: FrozenR008, path: string): boolean {
  const entry = frozen.manifest.artifacts.find((a) => a.path === path);
  if (!entry) return false;
  const abs = resolve(frozen.root, path);
  if (!existsSync(abs)) return false;
  const bytes = readFileSync(abs);
  return (
    createHash("sha256").update(bytes).digest("hex") === entry.sha256 &&
    (entry.bytes === undefined || bytes.length === entry.bytes)
  );
}

export function normalizedDossierDigest(frozen: FrozenR008, businessId: string): string {
  const sha = expectedDossierSha256(frozen, businessId);
  return `sha256:${sha}`;
}

export function normalizedBriefDigest(frozen: FrozenR008, businessId: string): string {
  const sha = frozen.briefSha256ByBusiness[businessId];
  if (!sha) throw new Error(`no brief sha256 for ${businessId}`);
  return `sha256:${sha}`;
}

export function normalizedReadPathSha(frozen: FrozenR008, path: string): string {
  return `sha256:${sha256FileHex(resolve(frozen.root, path))}`;
}
