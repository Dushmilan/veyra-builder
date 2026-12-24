# R-006 Residual Conformance Remediation Report (R-01–R-03)

**Date:** 2026-12-25  
**Status:** R-01–R-03 fixes implemented and verified with the R-006 suite, typecheck, and independent residual probe; final independent re-review pending; milestones not independently validated  
**Authorization:** Owner go-ahead in response to the re-review next step (fix R-01–R-03, rerun suite/typecheck/probe)  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Frozen policy pins:** PD-01–PD-06 `1.0.0` (unchanged)  
**Model selection:** DeepSeek selected by user for this deterministic test run; no model/API calls executed

## Scope

Resolved the three residual findings from `docs/experiments/R-006-independent-conformance-re-review.md`:

| Finding | Fix | Result |
|---|---|---|
| R-01 (Medium) | Production verifier now requires `inputManifest.discoveryInputProjectionDigest` to be strict `sha256:<64 lowercase hex>` and equal to the recomputed discovery input projection digest. | Opaque and wrong-sha256 projection digests refused with `R005_LEDGER_INTEGRITY` / `INPUT_MANIFEST_DISCOVERY_PROJECTION_INVALID`, even when `inputManifest.digest` is recomputed. |
| R-02 (Low) | Production event validation now enforces strict digest format for `groupResolutionDigest` and rejects a group digest without a `conflictGroupId`. | Opaque null-group digest refused with `R005_AUTHORIZATION_INVALID` / `EVENT_GROUP_DIGEST_FORMAT_INVALID`; strict digest without group id refused with `EVENT_GROUP_DIGEST_WITHOUT_CONFLICT_GROUP`. |
| R-03 (Low-Medium) | Production verifier and `saveDecisionLedger` now require an explicit `inputManifest.excludedFieldPolicy.policyVersion` matching the supported PD-02 policy version; no code-constant fallback. | Missing `excludedFieldPolicy` refused `EXCLUSION_POLICY_REQUIRED`; missing `policyVersion` refused `EXCLUSION_POLICY_VERSION_REQUIRED`; unknown version refused `EXCLUSION_POLICY_VERSION_UNSUPPORTED`; ledger saves throw `R005_SCHEMA_UNSUPPORTED`. |

## Files changed

| Path | SHA-256 | Bytes |
|---|---|---|
| `lib/decision-state-verifier.ts` | `5dfc33e071291fa1a245110e716d1c7822c11ed99f047103a091a635ec4881a1` | 57,542 |
| `lib/decision-ledger-store.ts` | `5f7832ec3dbe728bf3b7059c949096d82161113664dd45564402ed48352d23d5` | 48,815 |
| `lib/decision-state-clauses.test.ts` | `186b32c646f2f86cf3dfe6b2c9a321c1182bf21f324e2dbecb11499c1526bc7a` | 23,620 |
| `lib/decision-ledger-store.test.ts` | `eb23f8b0cf927f55bd81a6063b87de7df852153a982cff319a3a1300423d680a` | 24,568 |

Regression assertions were added to the existing clause and ledger-store tests (no test-file count change).

## Verification

- `npx tsc --noEmit` — clean.
- R-006 suite: `npx vitest run lib/decision-state-primitives.test.ts lib/decision-state-model.test.ts lib/decision-state-verifier.test.ts lib/decision-state-clauses.test.ts lib/decision-ledger-store.test.ts lib/operator-auth.test.ts lib/admission-checkpoint.test.ts lib/admission-entry-points.test.ts lib/decision-m6.test.ts` — **9 files, 76 passed / 0 failed** (Node `v22.24.0` PATH for better-sqlite3); R-005 fixtures **45/45**.
- Fresh independent residual probe: `C:/Users/dushm/AppData/Local/Temp/opencode/r006-residual-remediation-probe.ts` (temp only; not a repo artifact), SHA-256 `c4eb625be41229778f728ff4110a6fa08c5fd31127c1213ebeaccc30d808b861`, 15,615 bytes — **11/11 checks passed, exit 0**:
  - Positive controls: production baseline admitted (`verified_complete`); ledger save with explicit policy pin succeeded.
  - R-01: opaque and wrong-sha256 manifest discovery projection digests (with recomputed manifest digest) both refused `R005_LEDGER_INTEGRITY` / `INPUT_MANIFEST_DISCOVERY_PROJECTION_INVALID`.
  - R-02: opaque null-group digest refused `R005_AUTHORIZATION_INVALID` / `EVENT_GROUP_DIGEST_FORMAT_INVALID`; strict digest without conflict group refused `EVENT_GROUP_DIGEST_WITHOUT_CONFLICT_GROUP`.
  - R-03: missing `excludedFieldPolicy`, missing `policyVersion`, and unknown `policyVersion` refused with the expected `R005_SCHEMA_UNSUPPORTED` codes; `saveDecisionLedger` refused missing policy and missing version with `R005_SCHEMA_UNSUPPORTED`.
- Prior re-review probe `r006-rereview-probe.ts` was restored byte-identical to its recorded SHA-256 `f26974da47fc583d919ab1ecb797dc35ba2e087a9fa10aaa1e4882927df2c1cb` (39,994 bytes) after verification.
- `graphify update .` — graph remains **4134 nodes / 12102 edges** (no new symbols).

## Boundaries preserved

- No schema, migration, fixture, R-005 contract, or frozen policy changes.
- Default enforcement scopes remain `inactive`; legacy data untouched; production carry-forward remains `not_evaluated`; production census remains NOT APPLICABLE — NO PRODUCTION DATASET.
- No deployment, enforcement activation, migration/backfill, shadow-to-enforce promotion, commits, pushes, or model calls.
- Milestones remain not independently validated pending a final independent conformance re-review.
