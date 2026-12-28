import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { dataDir } from "../git";
import { canonicalJson, sha256Hex } from "../learning/util";
import { redactValue } from "../learning/redact";
import {
  EVIDENCE_MANIFEST_SCHEMA,
  type EvidenceRequirement,
  type VerificationBinding,
} from "./contracts";

export interface EvidenceArtifactRef {
  id: string;
  kind: string;
  sha256: string;
  bytes: number;
  path: string;
  redacted: boolean;
  createdAt: string;
}

export interface EvidenceSeal {
  algorithm: "sha256";
  digest: string;
  sealedAt: string;
}

export interface EvidenceManifest {
  schema: typeof EVIDENCE_MANIFEST_SCHEMA;
  runId: string;
  binding: VerificationBinding;
  scenario: { id: string; version: string; digest: string };
  environment: { provider: string; environmentId: string; datasetIdentity: string };
  startedAt: string;
  finishedAt: string | null;
  artifacts: EvidenceArtifactRef[];
  gaps: string[];
  sealed: boolean;
  seal?: EvidenceSeal;
}

export interface EvidenceVerification {
  valid: boolean;
  sealed: boolean;
  complete: boolean;
  digest: string | null;
  issues: string[];
  manifest: EvidenceManifest | null;
}

export class EvidenceIncompleteError extends Error {
  constructor(public readonly gaps: string[]) {
    super(`cannot seal evidence with gaps: ${gaps.join("; ")}`);
    this.name = "EvidenceIncompleteError";
  }
}

export class EvidenceSealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvidenceSealError";
  }
}

export function defaultEvidenceRoot(): string {
  return join(dataDir(), "application-verification", "runs");
}

function manifestBody(manifest: EvidenceManifest): Omit<EvidenceManifest, "seal" | "sealed"> {
  const { seal: _seal, sealed: _sealed, ...body } = manifest;
  return body;
}

export function evidenceManifestDigest(manifest: EvidenceManifest): string {
  return sha256Hex(canonicalJson(manifestBody(manifest)));
}

export function requiredEvidenceKinds(requirements: EvidenceRequirement[]): string[] {
  return requirements.filter((requirement) => requirement.required).map((requirement) => requirement.kind);
}

export function missingRequiredEvidence(manifest: EvidenceManifest, requirements: EvidenceRequirement[]): string[] {
  const present = new Set(manifest.artifacts.map((artifact) => artifact.kind));
  return [...new Set(requiredEvidenceKinds(requirements).filter((kind) => !present.has(kind)))].sort();
}

export class EvidenceStore {
  readonly root: string;

  constructor(root: string = defaultEvidenceRoot()) {
    this.root = resolve(root);
  }

  private runDir(runId: string): string {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(runId)) throw new Error(`invalid evidence run id ${JSON.stringify(runId)}`);
    return join(this.root, runId);
  }

  private artifactPath(sha256: string): string {
    return join(this.root, "_blobs", sha256);
  }

  private putBytes(
    bytes: Buffer,
    meta: { kind: string; id: string; redacted: boolean; createdAt?: string }
  ): EvidenceArtifactRef {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const target = this.artifactPath(sha256);
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes, { flag: "wx" });
    }
    return {
      id: meta.id,
      kind: meta.kind,
      sha256,
      bytes: bytes.byteLength,
      path: relative(this.root, target).replace(/\\/g, "/"),
      redacted: meta.redacted,
      createdAt: meta.createdAt ?? new Date().toISOString(),
    };
  }

  putJson(meta: { kind: string; id: string; createdAt?: string }, value: unknown, opts: { redact?: boolean } = {}): EvidenceArtifactRef {
    const redacted = opts.redact !== false;
    const prepared = redacted ? redactValue(value) : value;
    const bytes = Buffer.from(canonicalJson(prepared), "utf8");
    return this.putBytes(bytes, {
      kind: meta.kind,
      id: meta.id,
      redacted,
      createdAt: meta.createdAt,
    });
  }

  putText(meta: { kind: string; id: string; createdAt?: string }, text: string): EvidenceArtifactRef {
    const safe = redactValue(text) as string;
    return this.putBytes(Buffer.from(safe, "utf8"), {
      kind: meta.kind,
      id: meta.id,
      redacted: safe !== text,
      createdAt: meta.createdAt,
    });
  }

  putBuffer(meta: { kind: string; id: string; createdAt?: string; sensitive?: boolean }, bytes: Buffer): EvidenceArtifactRef {
    if (meta.sensitive) throw new Error(`refusing to persist sensitive binary evidence for ${meta.kind}`);
    return this.putBytes(bytes, {
      kind: meta.kind,
      id: meta.id,
      redacted: false,
      createdAt: meta.createdAt,
    });
  }

  writeManifest(manifest: EvidenceManifest): string {
    const dir = this.runDir(manifest.runId);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, "manifest.json");
    writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return target;
  }

  sealManifest(manifest: EvidenceManifest): EvidenceManifest {
    if (manifest.artifacts.length === 0) throw new EvidenceSealError("cannot seal an evidence bundle with no artifacts");
    if (manifest.gaps.length > 0) throw new EvidenceIncompleteError(manifest.gaps);
    const body = manifestBody(manifest);
    const digest = sha256Hex(canonicalJson(body));
    const sealed: EvidenceManifest = {
      ...manifest,
      sealed: true,
      seal: { algorithm: "sha256", digest, sealedAt: new Date().toISOString() },
    };
    this.writeManifest(sealed);
    return sealed;
  }

  verifyManifest(manifest: EvidenceManifest): EvidenceVerification {
    const issues: string[] = [];
    if (manifest.schema !== EVIDENCE_MANIFEST_SCHEMA) {
      issues.push("unsupported evidence manifest schema");
    }
    if (!manifest.sealed || !manifest.seal) {
      issues.push("evidence manifest is not sealed");
    } else {
      const expected = evidenceManifestDigest(manifest);
      if (manifest.seal.algorithm !== "sha256" || manifest.seal.digest !== expected) {
        issues.push("manifest seal digest mismatch");
      }
    }
    if (manifest.gaps.length > 0) issues.push(`evidence gaps: ${manifest.gaps.join("; ")}`);
    for (const artifact of manifest.artifacts) {
      const target = resolve(this.root, artifact.path);
      const rel = relative(this.root, target);
      if (rel.startsWith("..") || rel.startsWith("/") || rel.startsWith("\\")) {
        issues.push(`artifact path escapes evidence root: ${artifact.path}`);
        continue;
      }
      if (!existsSync(target)) {
        issues.push(`artifact missing: ${artifact.id} (${artifact.kind})`);
        continue;
      }
      const bytes = readFileSync(target);
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== artifact.sha256) issues.push(`artifact hash mismatch: ${artifact.id} (${artifact.kind})`);
      if (bytes.byteLength !== artifact.bytes) issues.push(`artifact byte count mismatch: ${artifact.id} (${artifact.kind})`);
    }
    const valid = issues.length === 0;
    return {
      valid,
      sealed: Boolean(manifest.sealed && manifest.seal),
      complete: valid && manifest.gaps.length === 0,
      digest: manifest.sealed ? (manifest.seal?.digest ?? null) : null,
      issues,
      manifest,
    };
  }

  readManifest(runId: string): EvidenceManifest {
    const target = join(this.runDir(runId), "manifest.json");
    if (!existsSync(target)) throw new Error(`evidence manifest missing for run ${runId}`);
    return JSON.parse(readFileSync(target, "utf8")) as EvidenceManifest;
  }
}

/**
 * Build an evidence bundle incrementally. Required evidence is checked before
 * sealing; missing evidence must remain a visible gap, never an implicit pass.
 */
export class EvidenceBundleBuilder {
  readonly artifacts: EvidenceArtifactRef[] = [];
  readonly gaps: string[] = [];
  private readonly store: EvidenceStore;

  constructor(
    store: EvidenceStore,
    private readonly input: {
      runId: string;
      binding: VerificationBinding;
      scenario: { id: string; version: string; digest: string };
      environment: { provider: string; environmentId: string; datasetIdentity: string };
      startedAt: string;
    }
  ) {
    this.store = store;
  }

  addJson(kind: string, id: string, value: unknown, opts: { redact?: boolean; createdAt?: string } = {}): EvidenceArtifactRef {
    const ref = this.store.putJson({ kind, id, createdAt: opts.createdAt }, value, opts);
    this.artifacts.push(ref);
    return ref;
  }

  addBuffer(kind: string, id: string, buffer: Buffer, opts: { sensitive?: boolean } = {}): EvidenceArtifactRef {
    const ref = this.store.putBuffer({ kind, id, sensitive: opts.sensitive }, buffer);
    this.artifacts.push(ref);
    return ref;
  }

  addGap(message: string): void {
    if (!this.gaps.includes(message)) this.gaps.push(message);
  }

  missing(requirements: EvidenceRequirement[]): string[] {
    const present = new Set(this.artifacts.map((artifact) => artifact.kind));
    return [...new Set(requiredEvidenceKinds(requirements).filter((kind) => !present.has(kind)))].sort();
  }

  manifest(finishedAt: string | null, requirements: EvidenceRequirement[] = []): EvidenceManifest {
    return {
      schema: EVIDENCE_MANIFEST_SCHEMA,
      runId: this.input.runId,
      binding: this.input.binding,
      scenario: this.input.scenario,
      environment: this.input.environment,
      startedAt: this.input.startedAt,
      finishedAt,
      artifacts: [...this.artifacts],
      gaps: [...new Set([...this.gaps, ...this.missing(requirements)])],
      sealed: false,
    };
  }

  seal(finishedAt: string, requirements: EvidenceRequirement[]): EvidenceManifest {
    const gaps = [...new Set([...this.gaps, ...this.missing(requirements)])];
    const manifest = this.manifest(finishedAt, requirements);
    manifest.gaps = gaps;
    if (gaps.length > 0) {
      this.store.writeManifest(manifest);
      throw new EvidenceIncompleteError(gaps);
    }
    return this.store.sealManifest(manifest);
  }
}
