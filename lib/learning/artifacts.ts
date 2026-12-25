import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { dataDir } from "../git";
import { redactSecrets } from "./redact";
import { sha256Hex } from "./util";

/**
 * Content-addressed artifact storage for learning evidence.
 *
 * Bytes live at data/learning/artifacts/<sha256> and are deduplicated by hash.
 * References (experience_artifacts rows) are tenant-scoped; readers must go
 * through the store rather than browsing the directory.
 */

export function artifactsRoot(): string {
  return join(dataDir(), "learning", "artifacts");
}

export interface StoredArtifact {
  sha256: string;
  bytes: number;
  /** Relative to dataDir(); resolve with resolveArtifactPath(). */
  path: string;
  redacted: boolean;
}

export function artifactRelativePath(sha256: string): string {
  return join("learning", "artifacts", sha256);
}

export function resolveArtifactPath(relativePath: string): string {
  return resolve(dataDir(), relativePath);
}

export function putArtifact(
  content: string | Buffer,
  opts: { redact?: boolean; mime?: string } = {}
): StoredArtifact {
  const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  let bytes = raw;
  let redacted = false;
  if (opts.redact !== false) {
    const text = raw.toString("utf8");
    const result = redactSecrets(text);
    if (result.redacted) {
      bytes = Buffer.from(result.text, "utf8");
      redacted = true;
    }
  }
  const sha256 = sha256Hex(bytes);
  const target = join(artifactsRoot(), sha256);
  if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: "wx" });
  }
  return {
    sha256,
    bytes: bytes.byteLength,
    path: artifactRelativePath(sha256),
    redacted,
  };
}

export function readArtifact(relativePath: string, expectedSha256?: string): Buffer {
  const full = resolveArtifactPath(relativePath);
  if (!existsSync(full)) throw new Error(`artifact missing: ${relativePath}`);
  const bytes = readFileSync(full);
  if (expectedSha256) {
    const actual = sha256Hex(bytes);
    if (actual !== expectedSha256) {
      throw new Error(`artifact checksum mismatch for ${relativePath}: ${actual} != ${expectedSha256}`);
    }
  }
  return bytes;
}

export function verifyArtifact(relativePath: string, expectedSha256: string, expectedBytes?: number): boolean {
  try {
    const bytes = readArtifact(relativePath, expectedSha256);
    if (expectedBytes !== undefined && bytes.byteLength !== expectedBytes) return false;
    return true;
  } catch {
    return false;
  }
}
