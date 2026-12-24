# R-006 Independent Conformance Re-Review (Post-Remediation F-01–F-11)

**Date:** 2026-12-25  
**Status:** re-review completed; F-01–F-11 remediation behavior verified; residual findings R-01–R-03 open; M0–M6 not independently validated  
**Reviewer:** OpenCode re-review pass (separate from remediation implementation; same agent, not a third-party certifier)  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Frozen policy pins:** PD-01–PD-06 `1.0.0` (unchanged)  
**Model / API calls:** none (DeepSeek selected by user for this test run; deterministic tests and local probes only)

## Verdict

Remediation for the eleven findings in `docs/experiments/R-006-independent-conformance-review.md` is substantively implemented:

- All F-01–F-11 attack probes now refuse or reject as required.
- The R-006 suite passes **76/76** (9 files), typecheck is clean, and R-005 fixture conformance remains **45/45**.
- Manifest evidence verified: **89 entries, 0 mismatches** before adding this report.

However, fresh probes found **three residual production-verifier / manifest-pin gaps** in the same conformance family (strict digest formats, canonical manifest recomputation, explicit version pinning):

| ID | Severity | Residual gap | Contract / policy |
|---|---|---|---|
| R-01 | Medium | Production verifier accepts an `inputManifest.discoveryInputProjectionDigest` that is opaque or wrong (not `sha256:<64 hex>` and not equal to the recomputed discovery projection digest) when `inputManifest.digest` is recomputed over it. | CANON-2, CANON-3, TRUST-3, TRUST-4, GATE-2/GATE-4; F-04/F-05 family |
| R-02 | Low | Production verifier accepts an opaque non-`sha256` `authorization.events[].groupResolutionDigest` when `conflictGroupId` is null (field is not format-checked on that path). | CANON-2, INT-1; F-04 family |
| R-03 | Low-Medium | Production verifier and `saveDecisionLedger` accept a manifest that omits `excludedFieldPolicy` / `policyVersion`, silently defaulting to the code constant instead of requiring the version pinned in the admission manifest. | FRESH-6, PD-02 `manifestBinding.policyVersionPinnedInAdmissionManifest` |

Because these allow production documents that the contract/policy require to be refused (or leave version pins implicit), **M0–M6 remain not independently validated** pending owner decision on R-01–R-03. No milestone is marked validated.

## Method and evidence

Inspected the remediated code and evidence:

- `docs/experiments/R-006-independent-conformance-review.md`, `R-006-remediation-report.md`, `R-006-manifest.json`
- `lib/decision-state-model.ts`, `decision-state-verifier.ts`, `decision-ledger-store.ts`, `decision-remediation.ts`, `admission-state-loader.ts`
- `lib/operator-auth.ts`, `decision-authorization.ts`, `decision-activation.ts`, `decision-activation-readiness.ts`, `decision-shadow.ts`
- `lib/admission-checkpoint.ts`, `admission-barrier.ts`, `db-transactions.ts`
- R-006 test files (`decision-state-clauses.test.ts`, `decision-ledger-store.test.ts`, `operator-auth.test.ts`, `admission-checkpoint.test.ts`, `admission-entry-points.test.ts`, `decision-m6.test.ts`)
- R-006 policy pins PD-02 and PD-06

Commands and probes run (DeepSeek selected by user for this run; no model calls):

- `npx tsc --noEmit` — clean.
- `npx vitest run lib/decision-state-primitives.test.ts lib/decision-state-model.test.ts lib/decision-state-verifier.test.ts lib/decision-state-clauses.test.ts lib/decision-ledger-store.test.ts lib/operator-auth.test.ts lib/admission-checkpoint.test.ts lib/admission-entry-points.test.ts lib/decision-m6.test.ts` — **9 files, 76 passed / 0 failed** (Node `v22.24.0` PATH for better-sqlite3); fixture suite **45/45**.
- Fresh independent probe `C:/Users/dushm/AppData/Local/Temp/opencode/r006-rereview-probe.ts` (temp only; not a repo artifact) — 50 recorded checks, exit 0:
  - Positive controls: production baseline admitted; `customer_stated` valid recomputed quote admitted; DB canonical ledger + stored grant admitted; valid generation lineage accepted.
  - F-01: independent literal canonical digest recomputation matched helper; edits to `resolution.selected`, `explanation`, `question`, `options`, `evidencePresented`, `origin`, `assumptionClass`, and `evidenceRef` all refused with `RESOLUTION_CONTENT_DIGEST_MISMATCH` (assumption class also stale).
  - F-02: `saveDecisionLedger` refused mismatched `normalizedInputs` and wrong canonical manifest digest with `R005_LEDGER_INTEGRITY`; loader derives inputs from revision; stored ledger tamper blocked by append-only trigger.
  - F-03: bogus, different-quote, and opaque quote digests refused `CUSTOMER_STATED_EVIDENCE_INVALID`.
  - F-04: opaque resolution, dependency, event-array, and manifest digests refused (`RESOLUTION_DIGEST_FORMAT_INVALID`, `EVENT_DIGEST_FORMAT_INVALID`, `INPUT_MANIFEST_DIGEST_INVALID`); residuals R-01/R-02 observed.
  - F-05: missing `equivalencePolicyVersion`, unknown `excludedFieldPolicy.policyVersion`, and wrong canonical manifest digest refused (`EQUIVALENCE_POLICY_VERSION_REQUIRED`, `EXCLUSION_POLICY_VERSION_UNSUPPORTED`, `INPUT_MANIFEST_DIGEST_INVALID`); residual R-03 observed.
  - F-06: spread-forged owner context refused (`unverified principal context`); genuine viewer denied (`not a permitted organization-owner authorizer`); old verified context refused after session revocation (`session revoked`).
  - F-07: missing/forged session enforce refused; enforce without recorded shadow diagnostics refused with phase still `inactive`; shadow-label-only readiness reported `shadowPhaseObserved: false`, `activated: false`; recorded diagnostic enabled readiness observation and owner-authenticated enforce with recorded owner actor; rollback auth enforced.
  - F-08: partial scope (`generateInitialVersion` only) activated the per-turn guard; before claim refused `NO_ACTIVE_ITERATION_CHECKPOINT`; after claim allowed with the initial-generation checkpoint fallback; after consume refused again.
  - F-09: forged transition refused with checkpoint `claimed` and iteration `running` unchanged; owner transition paused running iteration, revoked claimed checkpoint (`activeCheckpointsRetained: 0`), guard returned `CHECKPOINT_REVOKED`; `activateStagedEnforcement` invoked the transition (revoked second claimed checkpoint, paused running iteration, phase `enforce`).
  - F-10: non-generation lineage refused (`MISSING_LINEAGE_CHECKPOINT`); ledger digest mismatch refused (`LINEAGE_LEDGER_DIGEST_MISMATCH`, `R005_LEDGER_INTEGRITY`); merged refusal carried both `R005_LEDGER_INTEGRITY` and `R005_AUTHORIZATION_REQUIRED` with primary `R005_LEDGER_INTEGRITY`; valid generation lineage admitted.
  - F-11: `isConsequentialPath("spec.dashboards[0].title")` true; dashboard path class `dashboard_semantics`; workflow path class `status_transitions`.

## Residual findings detail

### R-01 (Medium) Production manifest discovery projection digest not verified

`verifyDecisionState` checks `inputManifest.digest` equals `canonicalInputManifestDigest(inputManifest, normalized)`, but never checks `inputManifest.discoveryInputProjectionDigest` format or equality with the recomputed `computeDiscoveryInputProjection(normalized, discoveryPolicy).digest`. `saveDecisionLedger` already enforces equality, but the production verifier (the normative recomputation boundary used by independent probes and documents) accepts documents with:

- `discoveryInputProjectionDigest: "opaque-discovery-projection"` and recomputed `inputManifest.digest` → admitted (`verified_complete`);
- `discoveryInputProjectionDigest: <wrong sha256>` and recomputed `inputManifest.digest` → admitted (`verified_complete`).

Recommended direction (not applied): in production verification require `isSha256Digest(inputManifest.discoveryInputProjectionDigest)` and equality with the recomputed discovery projection digest (and consistency with the pinned discovery projection token when present); fail `R005_SCHEMA_UNSUPPORTED`/`R005_LEDGER_INTEGRITY` accordingly.

### R-02 (Low) Event group-resolution digest format unvalidated when group id is null

For authorization events with `conflictGroupId: null`, `verifyDecisionState` only checks `groupResolutionDigest` is a string. A production document with `groupResolutionDigest: "opaque-event-group-digest"` was admitted (`verified_complete`). When `conflictGroupId` is non-null the field is transitively compared with the group's strict `groupResolutionDigest`, but the null-group path leaves a non-`sha256` digest string accepted.

Recommended direction (not applied): enforce `groupResolutionDigest` is null/absent or strict `sha256:<64 lowercase hex>` on all production events (and reject a non-null group digest when `conflictGroupId` is null, or document it as ignorable null-group metadata).

### R-03 (Low-Medium) Excluded-field policy version not required to be pinned in manifest

PD-02 `1.0.0` `manifestBinding.policyVersionPinnedInAdmissionManifest` is `true`, and R-005 FRESH-6 requires explicit versions. Production verification currently falls back to `PD02_DEFAULT_POLICY.policyVersion` when `inputManifest.excludedFieldPolicy` or its `policyVersion` is omitted; `saveDecisionLedger` `policyFromManifest` does the same. A production document with `excludedFieldPolicy` deleted and `inputManifest.digest` recomputed was admitted (`verified_complete`).

Recommended direction (not applied): require an explicit supported `inputManifest.excludedFieldPolicy.policyVersion` in production manifests and ledger saves; reject omission as `R005_SCHEMA_UNSUPPORTED` (or record an explicit, versioned compatibility mapping if omission is intentionally accepted).

## Verified remediation summary (F-01–F-11)

| Finding | Re-review result |
|---|---|
| F-01 resolution content/origin binding | Verified: independent digest equality and all content/identity edits refused with `RESOLUTION_CONTENT_DIGEST_MISMATCH`. |
| F-02 revision-to-ledger binding | Verified: store refuses mismatched normalized inputs/manifests; loader derives revision inputs; canonical ledger tamper blocked/unusable. |
| F-03 `customer_stated` quote digest | Verified: valid recomputed quote admits; bogus/different/opaque digests refused `CUSTOMER_STATED_EVIDENCE_INVALID`. |
| F-04 strict digest formats | Verified for enumerated resolution/event-array/conflict-group/manifest-digest fields; residual unenumerated manifest projection digest (R-01) and null-group event group digest (R-02) remain. |
| F-05 version pins/canonical manifest | Verified for explicit equivalence version, unknown excluded policy version, canonical manifest digest; residual omitted excluded-field policy pin (R-03). |
| F-06 forged verified principal context | Verified: spread clone refused; genuine viewer denied; revoked session context refused at record time. |
| F-07 activation auth/shadow gating | Verified: session owner required, shadow telemetry required, label-only readiness false, owner actor recorded, rollback auth enforced. |
| F-08 partial-scope per-turn guard | Verified: partial scope activates guard and initial-generation checkpoint fallback; consumed checkpoint no longer allows turns. |
| F-09 activation transition | Verified: owner auth required, claimed checkpoints revoked, running iterations paused, staged activation invokes transition, guard sees `CHECKPOINT_REVOKED`. |
| F-10 promotion reasons and lineage | Verified: generation-entry-point lineage and digest binding enforced; refusal merges precedence-ordered reason classes. |
| F-11 M1 rule-class parity | Verified: dashboard bracket consequential path/class and `.workflow` → `status_transitions`. |

## Residual boundaries preserved by this re-review

- No production code, schema, migration, fixture, contract, or frozen policy versions were changed by this re-review.
- Default enforcement scopes remain `inactive`; production carry-forward remains `not_evaluated`; production census remains NOT APPLICABLE — NO PRODUCTION DATASET.
- No deployment, enforcement activation, existing-data migration/backfill, shadow-to-enforce promotion, commits, pushes, or model calls were performed.
- Probe script remains in `C:\Users\dushm\AppData\Local\Temp\opencode\` only; not added to the repo.
- Graphify was not updated because no source files changed (prior graph remains 4134 nodes / 12102 edges).

## Recommended next step

Owner decision on R-01–R-03 fixes (separate go-ahead required). After fixes, re-run the R-006 suite, typecheck, and independent probes before claiming milestone validation.
