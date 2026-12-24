# R-006 M5 — Implementation Report (Admission Checkpoint, Input Freeze, and Entry-Point Barriers)

**Date:** 2026-12-25  
**Status:** implemented under Option C authorization; pending consolidated independent conformance review  
**Component:** C6 (admission checkpoint and entry-point barrier), consuming C5  
**Frozen policy pin:** PD-06 `1.0.0` (staged + shadow first; default scopes remain inactive pre-activation)  
**Model / API calls:** none

## Implemented surface

- `migrations/000024_admission_checkpoint.sql`
  - `decision_admission_checkpoints` (immutable frozen manifest JSON/digest, input/ledger/expected-set/authorization digests, versions/policy manifest, setup materialization digest/commit SHA, lineage checkpoint/version manifest digest, status/nonce/timestamps), partial unique index preventing double-active claim for the same operation key.
  - `decision_admission_transitions` append-only claim/setup-commit/consume/revoke audit.
  - `decision_enforcement_scopes` per-org/per-entry-point phase (`inactive` default, `shadow`, `enforce`, `rolled_back`) and append-only `decision_activation_events`.
- `lib/admission-checkpoint.ts`
  - `deriveFrozenManifest`: freezes exact revision/input/blueprint/discovery/version/policy/setup/lineage/version-manifest binding.
  - `admitAndClaimOperation`: recomputes verification inside one `BEGIN IMMEDIATE` transaction, writes checkpoint + claim transition and invokes `onClaim` in the same transaction; refusal writes nothing and never invokes `onClaim`.
  - `guardCheckpoint`: checks status/binding, setup materialization digest + recorded commit SHA, recomputes current manifest/ledger/expected-set/authorization state; drift refuses with `R005_INPUT_CHANGED` or corresponding precedence reason without writes.
  - `withGuardedTurn`: per-turn guard wrapper; refusal never invokes the turn callback.
  - `recordSetupCommit`: binds parallel-mode setup-commit SHA only when it matches frozen materialization digest; changed/extra setup content refuses.
  - `consumeCheckpoint`, `revokeCheckpoint`, transition listing.
  - `admitPromotionOrRelease`: fresh verification + new checkpoint binding both original lineage checkpoint/manifest digest and version-specific manifest; missing lineage/version manifest refused (`R005_LEDGER_INTEGRITY`).
- `lib/admission-state-loader.ts` — exact document assembly for a revision/org; missing/legacy/no-ledger revisions are explicitly unrecorded.
- `lib/admission-barrier.ts`
  - `enforceEntryPointAdmission` / `enforcePromotionOrReleaseAdmission`: inactive scope preserves legacy behavior (activation not authorized); `enforce` requires admission; `shadow` runs read-only diagnostics and never admits; `rolled_back` stops new admissions.
  - `guardIterationModelTurn`: per-turn guard requiring an active claimed iteration checkpoint when enforcement is active for pipeline entry points; drift/revocation refuses before model turns.
- `lib/decision-activation.ts` — scope get/set/list and `rollbackEnforcement` (`rolled_back`) with append-only activation events.
- Entry-point wiring (all default inactive, non-bypassable when enabled):
  - `worker/generate.ts` `generateInitialVersion`
  - `worker/iterations.ts` `startIteration` (inside iteration claim transaction) and `runIterationAsync`
  - `worker/pipeline.ts` `runPipeline`, `resumeIteration`, `retryEscalated`, `overrideEscalation`
  - `worker/release.ts` `approveVersion`, `releaseToProduction`, `rollbackProduction`
  - `worker/publish.ts` `promoteCandidate`
  - `worker/agent.ts` `runAgent` per-turn model guard.
- `lib/admission-checkpoint.test.ts` — 5 tests.
- `lib/admission-entry-points.test.ts` — 5 tests.

## Verification

- `npx vitest run lib/admission-checkpoint.test.ts lib/admission-entry-points.test.ts` — **10 passed, 0 failed**.
- Checkpoint claim/refusal/conflict/shadow/rollback; failure refusal writes no checkpoint/transition and calls no onClaim.
- TOCTOU: manifest drift → `R005_INPUT_CHANGED`; authorization revocation between turns → next guarded turn refuses `R005_AUTHORIZATION_REQUIRED`; model call counter unchanged.
- Setup materialization/commit binding: missing commit, wrong commit, changed materialization digest all refused.
- Promotion/release lineage: missing/unknown lineage and missing version manifest refused; valid lineage binds original manifest digest + version manifest digest.
- Entry-point integration tests confirm refusal leaves jobs/iterations/feedback/stages/versions/approvals/token reservation/checkpoints unchanged with zero model calls, for generate/start/run/resume/retry/override/approve/promote/release/rollback barriers; per-turn model guard requires active checkpoint and stops after revocation.

## Exit-criteria mapping

| M5 criterion | Evidence |
| --- | --- |
| Verification and operation start share one frozen manifest; drift refuses or re-verifies atomically | Immediate claim transaction, manifest comparison, guard tests |
| Every listed entry point, resume, retry, override, promotion, release, future path guarded by shared barrier | Wired entry points + entry-point refusal tests + coverage inventory M6 |
| Provisioning/seeding/enrichment/capture/jobs after admission or rollback without clear-looking state | Barrier placement before side effects; refusal-zero-state tests |
| Entry-point tests show zero model calls/state changes on refusal | `lib/admission-entry-points.test.ts` |

## Boundaries and limits

- Enforcement activation remains a separate authorization; default scopes are `inactive`, preserving legacy behavior and avoiding production activation.
- No production deployment, live traffic, commits/pushes, or model calls.
- Per-turn agent guard checks active scopes for `runAgent`/`runPipeline`/`runIterationAsync`/`startIteration`; no production evidence of full pipeline execution under enforcement is claimed.

## Review follow-up (2026-12-25)

- Consolidated author-side review wired `approveVersion`, `promoteCandidate`, and `releaseToProduction` through `enforcePromotionOrReleaseAdmission` with `latestAdmittedLineageCheckpoint` + version manifest digest; revoked/non-admitted lineage is inadmissible. `enforcePromotionOrReleaseAdmission` now forwards `onClaim`; per-turn guard remains active for `rolled_back` scopes so revocation propagates. Test evidence: admission checkpoint 6 + entry points 5 = 11 passing. See `docs/experiments/R-006-consolidated-implementation-review.md`.
