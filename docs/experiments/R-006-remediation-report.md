# R-006 Conformance Remediation Report (F-01–F-11)

**Date:** 2026-12-25  
**Status:** remediation implemented and verified locally; independent conformance re-review not yet performed; M0–M6 not independently validated  
**Scope:** fixes for open findings F-01–F-11 in `docs/experiments/R-006-independent-conformance-review.md`  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Frozen policy pins:** PD-01–PD-06 `1.0.0` (unchanged)  
**Model / API calls:** none (DeepSeek selected by user for test runs; deterministic tests only)

## Finding remediation

| Finding | Change | Regression evidence |
|---|---|---|
| F-01 resolution content/origin binding | Production verifier recomputes canonical `resolutionContentDigest`, `questionPresentationDigest`, and `evidencePresentedDigest` from decision identity/path/class/conflict group, origin, evidence reference, selected value, explanation, question/options shown, and evidence-presented content via `computeResolutionBindingDigests`; mismatches fail closed (`RESOLUTION_CONTENT_DIGEST_MISMATCH`). | `lib/decision-state-clauses.test.ts` F-01 edits (`selected` USD→EUR, origin inferred→baseline_derived); regression probe refuses both edits. |
| F-02 revision content to ledger binding | `lib/decision-ledger-store.ts` derives normalized inputs from persisted brief revision content (`deriveNormalizedDecisionInputsFromRevision`), rejects caller `normalizedInputs` that differ (`R005_LEDGER_INTEGRITY`), validates canonical `inputManifest.digest`, stores/version-binds `equivalencePolicyVersion`, and derives normalized inputs server-side in atomic helpers. Admission loader and remediation classification evaluate against revision-derived inputs. | `lib/decision-ledger-store.test.ts` F-02/F-05 mismatch and manifest tests; regression probe saves EUR inputs against a USD revision and gets refused. |
| F-03 `customer_stated` quote digest | Production verifier recomputes the exact quote digest with `quoteContentDigestFor` and requires `sha256:` format and equality with stored `quoteContentDigest` (`CUSTOMER_STATED_EVIDENCE_INVALID` on mismatch). Fixture mode keeps symbolic bindings. | `lib/decision-state-clauses.test.ts` valid vs bogus quote digests; regression probe admits recomputed quote and refuses `sha256:000…`. |
| F-04 strict sha256 digest formats | Production verifier enforces strict `sha256:<64 lowercase hex>` on resolution/conflict-group digests, event digest arrays, and the frozen input manifest digest (`RESOLUTION_DIGEST_FORMAT_INVALID`, `EVENT_DIGEST_FORMAT_INVALID`, `CONFLICT_GROUP_DIGEST_FORMAT_INVALID`, `INPUT_MANIFEST_DIGEST_INVALID`). | `lib/decision-state-clauses.test.ts` opaque-digest case; regression probe refuses opaque resolution/event/manifest digests. |
| F-05 version pins and canonical manifest digest | Production requires explicit supported `versions.equivalencePolicyVersion` (`EQUIVALENCE_POLICY_VERSION_REQUIRED`), supported `excludedFieldPolicy.policyVersion` (`EXCLUSION_POLICY_VERSION_UNSUPPORTED`), and `inputManifest.digest === canonicalInputManifestDigest(manifest, normalizedInputs)`. Ledger save enforces the same manifest digest binding. | `lib/decision-state-clauses.test.ts` and `lib/decision-ledger-store.test.ts` F-05 cases; regression probe refuses missing equivalence version, unknown excluded policy, and wrong manifest digest. |
| F-06 forged verified principal context | `VerifiedPrincipalContext` is branded through a module-private `WeakSet` instead of a JS symbol; permissions/context are frozen; `assertCurrentVerifiedPrincipalContext` re-verifies session and current organization membership at event record time before the role/permission check. | `lib/operator-auth.test.ts` spread-forged owner context refused as `unverified principal context`; genuine viewer context re-verified then denied as `not a permitted organization-owner`. Regression probe repeats both attacks. |
| F-07 activation auth/shadow gating | `setEnforcementPhase` and `rollbackEnforcement` require an authenticated owner session (`sessionToken`) with `decision:authorize`; `enforce` requires recorded shadow diagnostic telemetry for that entry point (`hasShadowDiagnosticsForEntryPoint`). Activation readiness computes `shadowPhaseObserved` only from shadow diagnostic rows, never from a `shadow` scope label. | `lib/decision-m6.test.ts` asserts no-shadow enforce refusal, forged-token refusal, missing-token refusal, shadow-label-only readiness false; regression probe confirms all. |
| F-08 partial-scope per-turn guard | `guardIterationModelTurn` activates when any generation-affecting scope is `enforce` or `rolled_back` and falls back to the claimed `generateInitialVersion` checkpoint when no iteration-specific checkpoint exists. | `lib/admission-entry-points.test.ts` enables only `generateInitialVersion`, observes refusal before claim and allowed turn bound to the claimed initial-generation checkpoint after claim; regression probe confirms. |
| F-09 activation transition checkpoints | `prepareActivationTransition` requires authenticated owner session, revokes all claimed checkpoints transactionally while preserving consumed/lineage records, and is invoked by `activateStagedEnforcement`. Forged transitions leave state unchanged; staged activation re-checks authorization. | `lib/decision-m6.test.ts` forged-transition refusal; `lib/admission-checkpoint.test.ts` F-09 test verifies running iteration paused, claimed checkpoint revoked, guard refuses `CHECKPOINT_REVOKED`; regression probe confirms. |
| F-10 promotion refusal reasons and lineage binding | `admitPromotionOrRelease` merges verification reason classes in `R005_REASON_ORDER` on refusal, requires a claimed/consumed generation-entry-point lineage checkpoint, and checks lineage `ledgerDigest`/`inputManifestDigest` against the current ledger (`LINEAGE_LEDGER_DIGEST_MISMATCH`). | `lib/admission-checkpoint.test.ts` F-10 test verifies missing/non-generation lineage rejection, digest mismatch, and merged `R005_LEDGER_INTEGRITY` + `R005_AUTHORIZATION_REQUIRED` reasons; regression probe confirms. |
| F-11 M1 path/rule-class parity | `isConsequentialPath` covers `spec.dashboards[` bracket paths; `assumptionClassForDecisionPath` maps `.workflow` paths to `status_transitions` and dashboard bracket paths to `dashboard_semantics`. | `lib/decision-state-clauses.test.ts` F-11 parity test; regression probe confirms both helpers. |

## Files changed by remediation

- `lib/decision-state-model.ts`, `lib/decision-state-verifier.ts`, `lib/decision-state-clauses.test.ts`
- `lib/decision-ledger-store.ts`, `lib/decision-ledger-store.test.ts`, `lib/admission-state-loader.ts`, `lib/decision-remediation.ts`
- `lib/operator-auth.ts`, `lib/operator-auth.test.ts`, `lib/decision-authorization.ts`
- `lib/decision-activation.ts`, `lib/decision-activation-readiness.ts`, `lib/admission-barrier.ts`
- `lib/admission-checkpoint.ts`, `lib/admission-checkpoint.test.ts`, `lib/admission-entry-points.test.ts`, `lib/decision-m6.test.ts`

No R-005 contract, fixture, PD-01–PD-06 policy artifact, migration, or worker wiring file changed during remediation. Default enforcement scopes remain `inactive`; legacy data and production carry-forward behavior are untouched (`not_evaluated`).

## Verification

- `npx tsc --noEmit` — clean.
- R-006 suite (9 files): **76 passed / 0 failed** (Node `v22.24.0` PATH for better-sqlite3):
  `npx vitest run lib/decision-state-primitives.test.ts lib/decision-state-model.test.ts lib/decision-state-verifier.test.ts lib/decision-state-clauses.test.ts lib/decision-ledger-store.test.ts lib/operator-auth.test.ts lib/admission-checkpoint.test.ts lib/admission-entry-points.test.ts lib/decision-m6.test.ts`
  - M0 24, M1 9, M3 5, M2 8, M4 fixture conformance 1 (45/45 cases) + clauses 9, M5 13, M6 7 (counts total 76 including shared files).
- R-005 fixture conformance remains **45/45**; fixture mode is unchanged and still skips production recomputation/version rules for `digestRef` fixtures.
- Independent remediation probe (`r006-remediation-probe.ts`, kept in temp only) ran under Node `v22.24.0`:
  - Positive controls admitted: canonical production baseline, `customer_stated` with recomputed quote digest.
  - All finding attacks refused/rejected: F-01 selected/origin edits, F-02 EUR inputs against USD revision, F-03 bogus quote digest, F-04 opaque digests, F-05 missing equivalence/unknown excluded policy/wrong manifest digest, F-06 spread-forged principal context (+ genuine viewer denied), F-07 direct enforce without shadow/forged session/shadow-label-only readiness, F-08 partial-scope guard + initial-checkpoint fallback, F-09 forged transition + revoked claimed checkpoint + paused iteration, F-10 non-generation lineage/digest mismatch/merged reasons, F-11 parity helpers.
- `graphify update .` — 4134 nodes / 12102 edges (gitignored).
- Tracked diff unchanged (`7a5f604f72263594fb9a34d07a6a8eb94bb3a2e3b0b3d9ca994f1677934dde0f`); `git status --porcelain` 141 lines = existing 140 baseline/R-006 paths + this report. No commits, pushes, deployment, enforcement activation, existing-data migration/backfill, shadow-to-enforce promotion, or model calls.

## Remaining gate

Remediation and local verification are complete, but **no milestone is independently validated**. An independent conformance re-review of the remediated behavior and evidence is still required before claiming milestone validation; deployment, activation, migration/backfill, commits, pushes, and model calls remain separate authorizations.
