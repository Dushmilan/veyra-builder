import { createHash } from "node:crypto";

/**
 * R-006 M0 canonical representation, digest, and explicit version primitives.
 *
 * Normative basis: R-005 verification contract CANON-1, CANON-2, CANON-3,
 * and target architecture component C1. This module is pure: no schema,
 * persistence, gate, or enforcement behavior is changed here.
 */

export const R005_REASON_SCHEMA_UNSUPPORTED = "R005_SCHEMA_UNSUPPORTED" as const;

export type DecisionStatePrimitiveErrorCode =
  | "INVALID_STRING"
  | "UNSUPPORTED_TYPE"
  | "NON_FINITE_NUMBER"
  | "NEGATIVE_ZERO"
  | "SPARSE_ARRAY"
  | "CYCLIC_VALUE"
  | "DUPLICATE_KEY"
  | "INVALID_DIGEST"
  | "UNSUPPORTED_VERSION"
  | "INVALID_VERSION_RECORD";

export class DecisionStatePrimitiveError extends Error {
  readonly reasonClass = R005_REASON_SCHEMA_UNSUPPORTED;
  readonly code: DecisionStatePrimitiveErrorCode;

  constructor(code: DecisionStatePrimitiveErrorCode, message: string) {
    super(message);
    this.name = "DecisionStatePrimitiveError";
    this.code = code;
  }
}

function fail(code: DecisionStatePrimitiveErrorCode, message: string): never {
  throw new DecisionStatePrimitiveError(code, message);
}

/**
 * Explicit supported versions. Values mirror the frozen R-005 fixture
 * baseline (`docs/experiments/R-005-fixtures/base.json`) and the pinned
 * PD-04 policy version. Unknown required versions fail closed.
 */
export const DECISION_STATE_VERSIONS = Object.freeze({
  contract: "r005-contract-1",
  schema: 1,
  canonicalization: "rfc8785-nfc-sha256",
  normalization: "r005-norm-1",
  derivationRuleSet: "r005-rules-1",
  projection: "r005-projection-1",
} as const);

export const EQUIVALENCE_POLICY_VERSION = "1.0.0" as const;

export interface DecisionStateVersions {
  contract: string;
  schema: number;
  canonicalization: string;
  normalization: string;
  derivationRuleSet: string;
  projection: string;
  equivalencePolicyVersion?: string;
}

const REQUIRED_VERSION_FIELDS = [
  "contract",
  "schema",
  "canonicalization",
  "normalization",
  "derivationRuleSet",
  "projection",
] as const;

const ALLOWED_VERSION_FIELDS = new Set<string>([
  ...REQUIRED_VERSION_FIELDS,
  "equivalencePolicyVersion",
]);

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const HEX_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const SIMPLE_KEY_PATTERN = /^[A-Za-z0-9_$-]+$/;

function isWellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Normalize text to Unicode NFC after rejecting ill-formed UTF-16 (which
 * cannot represent well-formed UTF-8).
 */
export function normalizeNfcText(value: string): string {
  if (typeof value !== "string") {
    fail("INVALID_STRING", "expected string text for NFC normalization");
  }
  if (!isWellFormedUtf16(value)) {
    fail("INVALID_STRING", "text contains a lone UTF-16 surrogate");
  }
  return value.normalize("NFC");
}

function childPath(path: string, key: string): string {
  return SIMPLE_KEY_PATTERN.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function canonicalValue(value: unknown, path: string, stack: Set<object>): string {
  if (value === null) return "null";

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        fail("NON_FINITE_NUMBER", `non-finite number at ${path}`);
      }
      if (Object.is(value, -0)) {
        fail("NEGATIVE_ZERO", `ambiguous negative zero at ${path}`);
      }
      return JSON.stringify(value);
    case "string":
      try {
        return JSON.stringify(normalizeNfcText(value));
      } catch (error) {
        if (error instanceof DecisionStatePrimitiveError) {
          fail(error.code, `invalid string at ${path}: ${error.message}`);
        }
        throw error;
      }
    case "object": {
      const objectValue = value as object;
      if (stack.has(objectValue)) {
        fail("CYCLIC_VALUE", `cyclic value at ${path}`);
      }
      if (Array.isArray(objectValue)) {
        stack.add(objectValue);
        try {
          const parts: string[] = [];
          for (let i = 0; i < objectValue.length; i++) {
            if (!Object.prototype.hasOwnProperty.call(objectValue, i)) {
              fail("SPARSE_ARRAY", `sparse array hole at ${path}[${i}]`);
            }
            parts.push(canonicalValue(objectValue[i], `${path}[${i}]`, stack));
          }
          return `[${parts.join(",")}]`;
        } finally {
          stack.delete(objectValue);
        }
      }

      const proto = Object.getPrototypeOf(objectValue);
      if (proto !== Object.prototype && proto !== null) {
        fail("UNSUPPORTED_TYPE", `non-plain object at ${path}`);
      }
      if (Object.getOwnPropertySymbols(objectValue).length > 0) {
        fail("UNSUPPORTED_TYPE", `symbol-keyed object at ${path}`);
      }

      const descriptors = Object.getOwnPropertyDescriptors(objectValue) as Record<
        string,
        PropertyDescriptor
      >;
      const entries: Array<{ key: string; value: unknown }> = [];
      const normalizedKeys = new Map<string, string>();
      for (const key of Object.keys(objectValue)) {
        const descriptor = descriptors[key];
        if (!descriptor || !("value" in descriptor)) {
          fail("UNSUPPORTED_TYPE", `accessor property at ${childPath(path, key)}`);
        }
        let normalizedKey: string;
        try {
          normalizedKey = normalizeNfcText(key);
        } catch (error) {
          if (error instanceof DecisionStatePrimitiveError) {
            fail(error.code, `invalid object key at ${path}: ${error.message}`);
          }
          throw error;
        }
        if (normalizedKeys.has(normalizedKey)) {
          fail(
            "DUPLICATE_KEY",
            `object keys normalize to the same NFC key at ${childPath(path, normalizedKey)}`,
          );
        }
        normalizedKeys.set(normalizedKey, key);
        entries.push({ key: normalizedKey, value: descriptor.value });
      }

      entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

      stack.add(objectValue);
      try {
        const parts = entries.map(
          (entry) =>
            `${JSON.stringify(entry.key)}:${canonicalValue(
              entry.value,
              childPath(path, entry.key),
              stack,
            )}`,
        );
        return `{${parts.join(",")}}`;
      } finally {
        stack.delete(objectValue);
      }
    }
    default:
      return fail("UNSUPPORTED_TYPE", `unsupported ${typeof value} value at ${path}`);
  }
}

/**
 * RFC 8785 JSON Canonicalization Scheme serialization after NFC normalization
 * of text fields and keys. Missing and explicit null stay distinct; explicit
 * undefined values, sparse arrays, non-finite and negative-zero numbers, and
 * non-JSON values are rejected rather than coerced.
 */
export function canonicalJson(value: unknown): string {
  return canonicalValue(value, "$", new Set<object>());
}

/**
 * SHA-256 over UTF-8 text after NFC normalization. Returns raw lowercase hex.
 */
export function sha256HexUtf8(text: string): string {
  const normalized = normalizeNfcText(text);
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/**
 * Format a lowercase SHA-256 hex digest as `sha256:<hex>`.
 */
export function formatSha256Digest(hex: string): string {
  if (typeof hex !== "string" || !HEX_DIGEST_PATTERN.test(hex)) {
    fail("INVALID_DIGEST", "expected 64 lowercase hex characters for sha256 digest");
  }
  return `sha256:${hex}`;
}

export function isSha256Digest(value: unknown): value is string {
  return typeof value === "string" && DIGEST_PATTERN.test(value);
}

export function assertSha256Digest(value: unknown): string {
  if (!isSha256Digest(value)) {
    fail("INVALID_DIGEST", "expected digest in strict sha256:<64 lowercase hex> form");
  }
  return value;
}

/**
 * Canonical decision-state digest: `sha256:` over the UTF-8 RFC 8785/NFC
 * canonical JSON representation of the value.
 */
export function digestCanonicalJson(value: unknown): string {
  return formatSha256Digest(sha256HexUtf8(canonicalJson(value)));
}

export function assertSupportedEquivalencePolicyVersion(
  version: unknown,
): typeof EQUIVALENCE_POLICY_VERSION {
  if (version !== EQUIVALENCE_POLICY_VERSION) {
    fail(
      "UNSUPPORTED_VERSION",
      `expected equivalencePolicyVersion ${JSON.stringify(EQUIVALENCE_POLICY_VERSION)}`,
    );
  }
  return EQUIVALENCE_POLICY_VERSION;
}

/**
 * Validate explicit decision-state versions. Unknown, missing, malformed, or
 * unlisted version fields fail closed with `R005_SCHEMA_UNSUPPORTED`.
 */
export function assertSupportedDecisionStateVersions(input: unknown): DecisionStateVersions {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("INVALID_VERSION_RECORD", "expected plain object of decision-state versions");
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    fail("INVALID_VERSION_RECORD", "expected plain object of decision-state versions");
  }

  const record = input as Record<string, unknown>;
  const ownKeys = Object.keys(record);
  for (const key of ownKeys) {
    if (!ALLOWED_VERSION_FIELDS.has(key)) {
      fail("UNSUPPORTED_VERSION", `unknown version field ${JSON.stringify(key)}`);
    }
  }

  for (const field of REQUIRED_VERSION_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(record, field)) {
      fail("UNSUPPORTED_VERSION", `missing required version field ${JSON.stringify(field)}`);
    }
    const expected: string | number = DECISION_STATE_VERSIONS[field];
    const actual = record[field];
    if (typeof actual !== typeof expected || actual !== expected) {
      fail("UNSUPPORTED_VERSION", `unsupported ${field} version`);
    }
  }

  const result: DecisionStateVersions = {
    contract: DECISION_STATE_VERSIONS.contract,
    schema: DECISION_STATE_VERSIONS.schema,
    canonicalization: DECISION_STATE_VERSIONS.canonicalization,
    normalization: DECISION_STATE_VERSIONS.normalization,
    derivationRuleSet: DECISION_STATE_VERSIONS.derivationRuleSet,
    projection: DECISION_STATE_VERSIONS.projection,
  };

  if (Object.prototype.hasOwnProperty.call(record, "equivalencePolicyVersion")) {
    result.equivalencePolicyVersion = assertSupportedEquivalencePolicyVersion(
      record.equivalencePolicyVersion,
    );
  }

  return Object.freeze(result);
}
