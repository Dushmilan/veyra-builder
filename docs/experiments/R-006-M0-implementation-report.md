# R-006 M0 Implementation Report — Canonical Primitives and Explicit Contract Versions

**Status:** M0 implemented 2026-12-25 with unit test evidence; independent conformance review pending  
**Authorization:** owner Dushmilan, Option C — M0–M6 implementation authorized 2026-12-25 (`docs/experiments/R-006-implementation-authorization-proposal.md` §5; review package §4.6)  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Component:** C1  
**Milestone:** M0

## Scope

M0 adds pure canonical representation, digest, and explicit version primitives only. No existing production file, database schema, migration, gate, fixture, route, worker path, or enforcement behavior was changed.

Files added:

- `lib/decision-state-primitives.ts` — C1 pure primitives.
- `lib/decision-state-primitives.test.ts` — unit/vector tests.
- `docs/experiments/R-006-M0-implementation-report.md` — this report.

## Implemented primitives

### NFC and UTF-8 text

- `normalizeNfcText(text)` rejects lone UTF-16 surrogates, which cannot be represented as well-formed UTF-8, then applies Unicode NFC.
- Object keys and string values are normalized to NFC before serialization.
- Distinct keys that collapse to the same key after NFC normalization are rejected (`DUPLICATE_KEY`) instead of picking one.

### RFC 8785 canonical JSON

- `canonicalJson(value)` sorts normalized object keys by UTF-16 code units, uses JCS string escaping, and formats finite numbers with ECMAScript number serialization.
- Missing properties remain distinct from explicit `null`.
- Explicit `undefined` properties, sparse arrays, arrays with `undefined`, cyclic values, `NaN`, `Infinity`, `-Infinity`, and `-0` are rejected rather than coerced.
- Non-JSON values and non-plain objects are rejected (`bigint`, functions, symbols, symbol-keyed objects, accessors, `Date`, `Map`, `Set`, `RegExp`, typed arrays, `Buffer`, class instances).
- Null-prototype objects and acyclic shared references are accepted.

### SHA-256 and digest format

- `sha256HexUtf8(text)` hashes UTF-8 text after NFC normalization.
- `formatSha256Digest(hex)` requires exactly 64 lowercase hex characters and returns `sha256:<hex>`.
- `isSha256Digest(value)` and `assertSha256Digest(value)` enforce the strict `sha256:<64 lowercase hex>` representation.
- `digestCanonicalJson(value)` computes `sha256:` over the UTF-8 NFC RFC 8785 canonical JSON representation.

### Explicit versions

`DECISION_STATE_VERSIONS` declares the supported version set, matching the frozen R-005 fixture baseline and frozen PD-04 policy version:

| Field | Value |
| --- | --- |
| `contract` | `r005-contract-1` |
| `schema` | `1` |
| `canonicalization` | `rfc8785-nfc-sha256` |
| `normalization` | `r005-norm-1` |
| `derivationRuleSet` | `r005-rules-1` |
| `projection` | `r005-projection-1` |

- `assertSupportedDecisionStateVersions(input)` validates required fields, exact types/values, optional `equivalencePolicyVersion`, and rejects unknown fields.
- Missing, malformed, wrong-type, unknown, or extra version fields fail closed with `UNSUPPORTED_VERSION` / `INVALID_VERSION_RECORD`; all primitive errors carry stable reason class `R005_SCHEMA_UNSUPPORTED`.
- `EQUIVALENCE_POLICY_VERSION` is `1.0.0`, matching frozen PD-04 `equivalencePolicy.equivalencePolicyVersion` and its manifest binding.
- `assertSupportedEquivalencePolicyVersion(value)` fails closed for any other value.

## Exit criteria evidence

| M0 exit criterion | Evidence |
| --- | --- |
| RFC 8785/NFC/SHA-256 vectors pass | `lib/decision-state-primitives.test.ts` covers NFC text/key normalization, UTF-16 key ordering, JCS escaping, ECMAScript number example, and SHA-256 `abc` vector |
| Unicode | Composed/decomposed NFC equivalence, surrogate pairs, lone-surrogate rejection |
| Key order | UTF-16 sorting including non-BMP emoji vs BMP ordering |
| Escaping | Control characters, quote/backslash, unescaped `/`, U+2028/U+2029 and non-ASCII preservation |
| Missing vs null | `{}` vs `{a:null}`; explicit `undefined`, sparse arrays rejected |
| Non-finite numeric rejection | `NaN`, `Infinity`, `-Infinity`, and `-0` rejected at top level and nested |
| Strict digest format | Known `sha256:ba7816...15ad` vector; invalid prefix, uppercase, length, and whitespace rejected |
| Explicit version identifiers exist | Catalog equals frozen R-005 fixture `versions` object and PD-04 equivalence policy version |
| Unknown required versions fail closed | Missing/unknown/wrong-type/extra fields all raise `R005_SCHEMA_UNSUPPORTED` with `UNSUPPORTED_VERSION` |
| No production enforcement changes | Only new `lib/decision-state-primitives.ts` and test added; no existing production, schema, migration, gate, or fixture file changed |

## Verification run (2026-12-25)

- `npx vitest run lib/decision-state-primitives.test.ts` — **24 passed, 0 failed**
- `npx tsc --noEmit` — **clean**
- `graphify update .` — graph updated to 3710 nodes, 10553 edges (graph output is gitignored)
- Tracked working tree diff hash remained `45694df31f64b9bb22572c73f3e30a9bcaf23f5b1f1b6194aa4ac9ae8363c995` because all additions are new untracked files.

## Boundaries and pending review

- Independent conformance evidence review for M0 has not yet occurred; this report records self-run unit evidence only.
- M1–M6 have not started.
- No production deployment, enforcement activation, migration/backfill, shadow-to-enforce promotion, commits, pushes, or model calls were performed.
- R-005 remains normative and unchanged; PD-01–PD-06 frozen policy versions remain pinned; M0 does not itself implement M1 projection/derivation, M2 persistence, M3 authorization, M4 verifier, M5 barriers, or M6 remediation/activation.
