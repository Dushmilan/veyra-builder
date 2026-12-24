# R-006 Final Independent Conformance Re-Review (Residual R-01–R-03 Remediation)

**Date:** 2026-12-25  
**Status:** final re-review completed; R-01–R-03 remediation verified; no open findings; M0–M6 independently validated  
**Reviewer:** OpenCode final re-review pass (separate from remediation implementation; same agent, not a third-party certifier)  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Frozen policy pins:** PD-01–PD-06 `1.0.0` (unchanged)  
**Model / API calls:** none (DeepSeek selected by user for this deterministic test run; typecheck, unit/integration suite, and local probes only)

## Verdict

The residual findings R-01–R-03 from `docs/experiments/R-006-independent-conformance-re-review.md` are fixed and verified:

- All three fixes now fail closed in production paths with the expected reason classes and diagnostic codes.
- Positive controls continue to admit, including explicit non-empty discovery exclusions and a coherent conflict-group event with a strict group digest.
- The R-006 suite passes **76/76** (9 files), `npx tsc --noEmit` is clean, and R-005 fixture conformance remains **45/45**.
- A fresh independent probe with **25/25 checks passed** confirms the fixes independently of the remediation probe.
- Manifest evidence verified **91 entries, 0 mismatches** before adding this report.

No open conformance findings remain from the independent conformance review or re-review cycle. **M0–M6 are independently validated.**

## Verification of R-01–R-03

| Finding | Verified behavior |
|---|---|
| R-01 (Medium) | Production verification requires `inputManifest.discoveryInputProjectionDigest` to be strict `sha256:<64 lowercase hex>` and equal to the recomputed discovery input projection under the manifest's explicit policy. Opaque, wrong-sha256, missing, uppercase, truncated, and policy-mismatched projection digests all refuse with `R005_LEDGER_INTEGRITY` / `INPUT_MANIFEST_DISCOVERY_PROJECTION_INVALID` even when `inputManifest.digest` is recomputed. Positive controls with default and explicit excluded-field policies admit. |
| R-02 (Low) | Production authorization events require a non-null `groupResolutionDigest` to be strict `sha256:<64 lowercase hex>` and reject any non-null group digest when `conflictGroupId` is absent. Opaque and uppercase digests refuse `EVENT_GROUP_DIGEST_FORMAT_INVALID`; strict digests with a null group refuse `EVENT_GROUP_DIGEST_WITHOUT_CONFLICT_GROUP` under `R005_AUTHORIZATION_INVALID`. A coherent conflict group with matching group id/digest admits. |
| R-03 (Low-Medium) | Production verification and `saveDecisionLedger` require an explicit supported `inputManifest.excludedFieldPolicy.policyVersion` (`1.0.0`) with no code-constant fallback. Missing policy, missing/null/numeric version, unknown version, and malformed `excludedFields` fail closed with `R005_SCHEMA_UNSUPPORTED`; ledger saves throw `R005_SCHEMA_UNSUPPORTED` with the expected field-specific message. Positive ledger save with explicit pin succeeds. |

## Method and evidence

Inspected the remediated code, tests, and evidence:

- `docs/experiments/R-006-independent-conformance-re-review.md`, `R-006-residual-remediation-report.md`, `R-006-manifest.json`
- `lib/decision-state-verifier.ts` (`5dfc33e071291fa1a245110e716d1c7822c11ed99f047103a091a635ec4881a1`, 57,542 bytes)
- `lib/decision-ledger-store.ts` (`5f7832ec3dbe728bf3b7059c949096d82161113664dd45564402ed48352d23d5`, 48,815 bytes)
- `lib/decision-state-clauses.test.ts` (`186b32c646f2f86cf3dfe6b2c9a321c1182bf21f324e2dbecb11499c1526bc7a`, 23,620 bytes)
- `lib/decision-ledger-store.test.ts` (`eb23f8b0cf927f55bd81a6063b87de7df852153a982cff319a3a1300423d680a`, 24,568 bytes)
- `lib/decision-state-model.ts` (canonical manifest digest and projection helpers)

Commands and probes run (DeepSeek selected by user for this run; no model calls):

- `npx tsc --noEmit` — clean.
- `npx vitest run lib/decision-state-primitives.test.ts lib/decision-state-model.test.ts lib/decision-state-verifier.test.ts lib/decision-state-clauses.test.ts lib/decision-ledger-store.test.ts lib/operator-auth.test.ts lib/admission-checkpoint.test.ts lib/admission-entry-points.test.ts lib/decision-m6.test.ts` — **9 files, 76 passed / 0 failed** (Node `v22.24.0` PATH for better-sqlite3); R-005 fixtures **45/45**.
- Fresh independent probe `C:/Users/dushm/AppData/Local/Temp/opencode/r006-final-review-probe.ts` (temp only; not a repo artifact), SHA-256 `88b366466c8de7e6be079b7f3bead42b85d5460a7a1449399d838d0f06237cf1`, 23,011 bytes — **25/25 checks passed, exit 0**:
  - Positive controls: production baseline with explicit PD-02 `1.0.0` pin admitted; explicit `excludedFields` policy recomputed and admitted; coherent conflict-group event with strict group digest admitted; ledger save with explicit policy pin succeeded.
  - R-01: opaque, wrong-sha256, missing, uppercase, truncated, and default-policy projection digest under an exclusion-pinning manifest all refused `R005_LEDGER_INTEGRITY` / `INPUT_MANIFEST_DISCOVERY_PROJECTION_INVALID`.
  - R-02: opaque, strict orphan, uppercase, and missing-group-resolution variants all refused with the expected `R005_AUTHORIZATION_INVALID` codes.
  - R-03: missing policy, missing/null/numeric/unknown version, and malformed exclusions refused in the verifier; missing policy, missing version, unknown version, malformed exclusions, and wrong projection digest refused in `saveDecisionLedger`.
- Prior probes remain unchanged: residual remediation probe `c4eb625be41229778f728ff4110a6fa08c5fd31127c1213ebeaccc30d808b861` (15,615 bytes) and post-remediation re-review probe `f26974da47fc583d919ab1ecb797dc35ba2e087a9fa10aaa1e4882927df2c1cb` (39,994 bytes).
- Graphify was not updated because this review made no source edits (graph remains **4134 nodes / 12102 edges**).

## Milestone validation

| Milestone | Independent conformance status |
|---|---|
| M0 | Validated |
| M1 | Validated |
| M2 | Validated |
| M3 | Validated |
| M4 | Validated |
| M5 | Validated |
| M6 | Validated |

The independent conformance review findings F-01–F-11 were remediated and verified in the prior re-review; the residual findings R-01–R-03 are verified closed here. R-005 remains normative and unchanged.

## Boundaries preserved

- No production code, schema, migration, fixture, contract, or frozen policy versions were changed by this final re-review.
- Default enforcement scopes remain `inactive`; legacy data remains untouched; production carry-forward remains `not_evaluated`; production census remains NOT APPLICABLE — NO PRODUCTION DATASET.
- No deployment, enforcement activation, existing-data migration/backfill, shadow-to-enforce promotion, commits, pushes, or model calls were performed.
- Probe script remains in `C:\Users\dushm\AppData\Local\Temp\opencode\` only; not added to the repo.
- The architecture review package and target architecture document retain their review-time status text; `docs/experiments/R-006-manifest.json` is the current validation-state record.
