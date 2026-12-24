import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  DECISION_STATE_VERSIONS,
  DecisionStatePrimitiveError,
  EQUIVALENCE_POLICY_VERSION,
  R005_REASON_SCHEMA_UNSUPPORTED,
  assertSha256Digest,
  assertSupportedDecisionStateVersions,
  assertSupportedEquivalencePolicyVersion,
  canonicalJson,
  digestCanonicalJson,
  formatSha256Digest,
  isSha256Digest,
  normalizeNfcText,
  sha256HexUtf8,
  type DecisionStatePrimitiveErrorCode,
} from "./decision-state-primitives";

function captureError(fn: () => unknown): DecisionStatePrimitiveError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DecisionStatePrimitiveError);
    return error as DecisionStatePrimitiveError;
  }
  throw new Error("expected function to throw");
}

function expectErrorCode(fn: () => unknown, code: DecisionStatePrimitiveErrorCode): void {
  const error = captureError(fn);
  expect(error.code).toBe(code);
  expect(error.reasonClass).toBe(R005_REASON_SCHEMA_UNSUPPORTED);
}

describe("NFC and UTF-8 text normalization", () => {
  test("normalizes decomposed text to NFC", () => {
    expect(normalizeNfcText("e\u0301")).toBe("\u00e9");
    expect(normalizeNfcText("A\u030a")).toBe("\u00c5");
  });

  test("canonical JSON normalizes string values and object keys", () => {
    expect(canonicalJson({ name: "e\u0301" })).toBe('{"name":"\u00e9"}');
    expect(canonicalJson({ "e\u0301": 1 })).toBe('{"\u00e9":1}');
  });

  test("rejects keys that collide after NFC normalization", () => {
    expectErrorCode(
      () => canonicalJson({ "e\u0301": 1, "\u00e9": 2 }),
      "DUPLICATE_KEY",
    );
  });

  test("rejects lone surrogates in values, keys, and raw text", () => {
    expectErrorCode(() => canonicalJson("\ud800"), "INVALID_STRING");
    expectErrorCode(() => canonicalJson("a\udc00b"), "INVALID_STRING");
    expectErrorCode(() => canonicalJson({ "\ud800": 1 }), "INVALID_STRING");
    expectErrorCode(() => normalizeNfcText("\udc00"), "INVALID_STRING");
    expectErrorCode(() => sha256HexUtf8("x\ud800"), "INVALID_STRING");
    expectErrorCode(
      () => normalizeNfcText(42 as unknown as string),
      "INVALID_STRING",
    );
  });

  test("accepts well-formed surrogate pairs", () => {
    expect(canonicalJson("😀")).toBe('"😀"');
    expect(normalizeNfcText("\ud83d\ude00")).toBe("😀");
  });
});

describe("RFC 8785 canonical JSON", () => {
  test("sorts NFC-normalized keys by UTF-16 code units", () => {
    const input = {
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis",
    };
    // U+FB33 is NFC-normalized to U+05D3 U+05BC before sorting.
    const expected =
      '{"\\r":"Carriage Return","1":"One",' +
      '"\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis",' +
      '"\u05d3\u05bc":"Hebrew Letter Dalet With Dagesh",' +
      '"\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face"}';
    expect(canonicalJson(input)).toBe(expected);
  });

  test("compares UTF-16 code units, not Unicode code points", () => {
    // U+1F600 encodes as D83D DE00, so it sorts before U+E000 in UTF-16.
    expect(canonicalJson({ "\ue000": 1, "\ud83d\ude00": 2 })).toBe(
      '{"\ud83d\ude00":2,"\ue000":1}',
    );
  });

  test("does not sort numeric-looking keys numerically", () => {
    expect(canonicalJson({ b: 1, a: 2, "10": 3, "2": 4 })).toBe(
      '{"10":3,"2":4,"a":2,"b":1}',
    );
  });

  test("escapes strings per JCS", () => {
    expect(canonicalJson('\u0000\b\t\n\u000b\f\r\u001f"\\/\u2028\u2029')).toBe(
      '"\\u0000\\b\\t\\n\\u000b\\f\\r\\u001f\\"\\\\/\u2028\u2029"',
    );
    expect(canonicalJson("€$")).toBe('"€$"');
  });

  test("serializes finite numbers with ECMAScript formatting (RFC 8785 numbers example)", () => {
    expect(canonicalJson([333333333.33333329, 1e30, 4.5, 2e-3, 1e-27])).toBe(
      "[333333333.3333333,1e+30,4.5,0.002,1e-27]",
    );
    expect(canonicalJson({ zero: 0, negative: -1, exponent: 1e21 })).toBe(
      '{"exponent":1e+21,"negative":-1,"zero":0}',
    );
  });

  test("rejects non-finite and negative-zero numbers", () => {
    expectErrorCode(() => canonicalJson(NaN), "NON_FINITE_NUMBER");
    expectErrorCode(() => canonicalJson(Infinity), "NON_FINITE_NUMBER");
    expectErrorCode(() => canonicalJson(-Infinity), "NON_FINITE_NUMBER");
    expectErrorCode(() => canonicalJson({ n: [1, NaN] }), "NON_FINITE_NUMBER");
    expectErrorCode(() => canonicalJson(-0), "NEGATIVE_ZERO");
    expectErrorCode(() => canonicalJson({ n: -0 }), "NEGATIVE_ZERO");
  });

  test("keeps missing fields distinct from null and rejects undefined", () => {
    expect(canonicalJson({})).toBe("{}");
    expect(canonicalJson({ a: null })).toBe('{"a":null}');
    expect(canonicalJson(null)).toBe("null");
    expectErrorCode(() => canonicalJson(undefined), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson({ a: undefined }), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson([undefined]), "UNSUPPORTED_TYPE");
  });

  test("rejects sparse arrays", () => {
    const sparse: unknown[] = [];
    sparse[2] = "x";
    expectErrorCode(() => canonicalJson(sparse), "SPARSE_ARRAY");
  });

  test("rejects non-JSON and non-plain values", () => {
    expectErrorCode(() => canonicalJson(1n), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson(() => 1), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson(Symbol("x")), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson(new Date()), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson(new Map()), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson(new Set()), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson(/x/), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson(new Uint8Array([1])), "UNSUPPORTED_TYPE");
    expectErrorCode(() => canonicalJson(Buffer.from("x")), "UNSUPPORTED_TYPE");
    expectErrorCode(
      () => canonicalJson(new (class Sample { value = 1 })()),
      "UNSUPPORTED_TYPE",
    );
    expectErrorCode(
      () => canonicalJson({ [Symbol("hidden")]: 1 }),
      "UNSUPPORTED_TYPE",
    );
    const accessor = {};
    Object.defineProperty(accessor, "a", {
      enumerable: true,
      get: () => 1,
    });
    expectErrorCode(() => canonicalJson(accessor), "UNSUPPORTED_TYPE");
  });

  test("accepts null-prototype objects and acyclic shared references", () => {
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      b: 2,
      a: 1,
    });
    expect(canonicalJson(nullProto)).toBe('{"a":1,"b":2}');
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe(
      '{"a":{"x":1},"b":{"x":1}}',
    );
  });

  test("rejects cyclic values", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expectErrorCode(() => canonicalJson(cyclic), "CYCLIC_VALUE");

    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = { a };
    a.b = b;
    expectErrorCode(() => canonicalJson(a), "CYCLIC_VALUE");
  });
});

describe("SHA-256 and strict digest format", () => {
  test("hashes UTF-8 text after NFC normalization", () => {
    expect(sha256HexUtf8("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const composed = createHash("sha256").update("\u00e9", "utf8").digest("hex");
    expect(sha256HexUtf8("e\u0301")).toBe(composed);
  });

  test("formats and validates strict sha256:<lowercase hex> digests", () => {
    const hex =
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const digest = formatSha256Digest(hex);
    expect(digest).toBe(`sha256:${hex}`);
    expect(isSha256Digest(digest)).toBe(true);
    expect(assertSha256Digest(digest)).toBe(digest);

    for (const invalid of [
      hex,
      `sha256:${hex.toUpperCase()}`,
      `sha256:${hex.slice(0, 63)}`,
      `sha256:${hex}0`,
      `sha256:${hex.slice(0, 63)}g`,
      ` sha256:${hex}`,
      `sha256:${hex} `,
      `SHA256:${hex}`,
      "sha256:",
      "",
      null,
      123,
    ]) {
      expect(isSha256Digest(invalid)).toBe(false);
      expectErrorCode(() => assertSha256Digest(invalid), "INVALID_DIGEST");
    }

    for (const invalidHex of [hex.toUpperCase(), hex.slice(1), "not-hex", null]) {
      expectErrorCode(
        () => formatSha256Digest(invalidHex as unknown as string),
        "INVALID_DIGEST",
      );
    }
  });

  test("digestCanonicalJson hashes canonical NFC JSON and is layout-order invariant", () => {
    const expectedCanonical = '{"a":1,"b":"\u00e9"}';
    const expected =
      "sha256:" +
      createHash("sha256").update(expectedCanonical, "utf8").digest("hex");

    expect(digestCanonicalJson({ b: "e\u0301", a: 1 })).toBe(expected);
    expect(digestCanonicalJson({ a: 1, b: "\u00e9" })).toBe(expected);
    expect(isSha256Digest(digestCanonicalJson({}))).toBe(true);
  });
});

describe("explicit decision-state versions", () => {
  const fixturePath = join(
    process.cwd(),
    "docs/experiments/R-005-fixtures/base.json",
  );
  const policyPath = join(
    process.cwd(),
    "docs/experiments/R-006-policy-versions/PD-04-rename-equivalence-v1.json",
  );

  test("catalog matches the frozen R-005 fixture versions and PD-04 policy version", () => {
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      versions: Record<string, unknown>;
    };
    expect(fixture.versions).toEqual(DECISION_STATE_VERSIONS);
    expect(assertSupportedDecisionStateVersions(fixture.versions)).toEqual(
      DECISION_STATE_VERSIONS,
    );

    const policy = JSON.parse(readFileSync(policyPath, "utf8")) as {
      equivalencePolicy: { equivalencePolicyVersion: string };
      manifestBinding: { version: string; equivalencePolicyVersionPinnedInAdmissionManifest: boolean };
    };
    expect(EQUIVALENCE_POLICY_VERSION).toBe("1.0.0");
    expect(policy.equivalencePolicy.equivalencePolicyVersion).toBe(
      EQUIVALENCE_POLICY_VERSION,
    );
    expect(policy.manifestBinding.version).toBe(EQUIVALENCE_POLICY_VERSION);
    expect(
      policy.manifestBinding.equivalencePolicyVersionPinnedInAdmissionManifest,
    ).toBe(true);
    expect(assertSupportedEquivalencePolicyVersion("1.0.0")).toBe("1.0.0");
  });

  test("accepts the supported record and optional equivalence policy version", () => {
    const validated = assertSupportedDecisionStateVersions({
      ...DECISION_STATE_VERSIONS,
    });
    expect(validated).toEqual(DECISION_STATE_VERSIONS);
    expect(Object.isFrozen(validated)).toBe(true);

    const withEquivalence = assertSupportedDecisionStateVersions({
      ...DECISION_STATE_VERSIONS,
      equivalencePolicyVersion: EQUIVALENCE_POLICY_VERSION,
    });
    expect(withEquivalence.equivalencePolicyVersion).toBe("1.0.0");
  });

  test("rejects missing required version fields", () => {
    for (const field of Object.keys(DECISION_STATE_VERSIONS)) {
      const record: Record<string, unknown> = { ...DECISION_STATE_VERSIONS };
      delete record[field];
      expectErrorCode(
        () => assertSupportedDecisionStateVersions(record),
        "UNSUPPORTED_VERSION",
      );
    }
  });

  test("rejects unknown or malformed version values and wrong types", () => {
    const overrides: Array<Record<string, unknown>> = [
      { contract: "r005-contract-2" },
      { schema: 2 },
      { canonicalization: "rfc8785-sha256" },
      { normalization: "r005-norm-2" },
      { derivationRuleSet: "r005-rules-2" },
      { projection: "r005-projection-2" },
      { schema: "1" },
      { contract: null },
      { normalization: 1 },
      { futureVersion: "1" },
      { equivalencePolicyVersion: "2.0.0" },
      { equivalencePolicyVersion: 1 },
    ];
    for (const override of overrides) {
      expectErrorCode(
        () => assertSupportedDecisionStateVersions({ ...DECISION_STATE_VERSIONS, ...override }),
        "UNSUPPORTED_VERSION",
      );
    }
  });

  test("rejects non-plain version records and unsupported equivalence versions", () => {
    for (const invalid of [null, undefined, [], "r005", 1, new Map()]) {
      expectErrorCode(
        () => assertSupportedDecisionStateVersions(invalid),
        "INVALID_VERSION_RECORD",
      );
    }
    for (const invalid of ["1.0.1", "2.0.0", 1, null, undefined]) {
      expectErrorCode(
        () => assertSupportedEquivalencePolicyVersion(invalid),
        "UNSUPPORTED_VERSION",
      );
    }
  });
});
