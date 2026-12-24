# R-006 Consolidated Implementation Review (M0–M6)

**Date:** 2026-12-25  
**Status:** author-side consolidated conformance review completed; findings fixed; independent conformance review still pending  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Frozen policy pins:** PD-01–PD-06 `1.0.0` (unchanged)  
**Model / API calls:** none

## Scope reviewed

- M0 `lib/decision-state-primitives.ts` + tests
- M1 `lib/decision-state-model.ts` + tests
- M2 `migrations/000022_decision_ledger.sql`, `lib/db-transactions.ts`, `lib/decision-ledger-store.ts` + tests
- M3 `migrations/000023_operator_auth_and_authorization.sql`, `lib/operator-auth.ts`, `lib/decision-authorization.ts` + tests
- M4 `lib/decision-state-verifier.ts`, `lib/r005-fixture-runner.ts`, clause tests
- M5 `migrations/000024_admission_checkpoint.sql`, `lib/admission-checkpoint.ts`, `lib/admission-state-loader.ts`, `lib/admission-barrier.ts`, `lib/decision-activation.ts`, entry-point wiring in `worker/generate.ts`, `worker/iterations.ts`, `worker/pipeline.ts`, `worker/release.ts`, `worker/publish.ts`, `worker/agent.ts`
- M6 `migrations/000025_shadow_diagnostics_and_remediation.sql`, `lib/decision-remediation.ts`, `lib/decision-shadow.ts`, `lib/decision-activation-readiness.ts`, `lib/production-carry-forward-harness.ts`, `scripts/r006-production-carry-forward-harness.ts`
- Milestone reports, manifest hashes/evidence, and frozen boundary claims

## Findings fixed during review

1. **PD-01 authorizer role scope (M3/M4).** Production verifier default and pure effective-grant evaluator admitted role `operator` as an authorizer. Default permitted roles are now owner-only; the synthetic `operator` role remains accepted only for synthetic fixture-mode documents. Added production-role refusal test in `lib/decision-state-clauses.test.ts`.
2. **Wired promotion/release lineage binding (M5).** `approveVersion`, `promoteCandidate`, and `releaseToProduction` used generic admission without the policy-required original lineage checkpoint binding. They now call `enforcePromotionOrReleaseAdmission` with `latestAdmittedLineageCheckpoint` and a deterministic version manifest digest; revoked/non-admitted lineage is inadmissible. `lib/admission-checkpoint.test.ts` covers missing lineage refusal, admitted lineage binding, and revoked lineage refusal. Schema has no version→lineage foreign key, so the resolver binds the latest claimed/consumed generation checkpoint for the organization (disclosed limitation; missing lineage is never grandfathered).
3. **Per-turn guard after rollback (M5).** `guardIterationModelTurn` only ran for `enforce` scopes, so rolling an active scope back silently disabled per-turn revocation checks for already-admitted work. The guard now also remains active for `rolled_back` scopes; `lib/admission-entry-points.test.ts` asserts the guard stays checked after rollback and still refuses after revocation.
4. **Promotion barrier callback discard (M5).** `enforcePromotionOrReleaseAdmission` replaced caller `onClaim` with a no-op. It now forwards the callback; covered by the admission checkpoint test counter.
5. **Carry-forward harness false conformant (M6).** An action failure that created no revision returned `observed_conformant`. It now returns `evidenceStatus: "not_evaluated"`, classification `action_failed_no_state_change`, behavior `not_evaluated`. Covered in `lib/decision-m6.test.ts`.

## Verification after fixes

- `npx tsc --noEmit` — clean.
- R-006 suite (9 files): **71 passed / 0 failed** (Node `v22.24.0` for better-sqlite3):
  `npx vitest run lib/decision-state-primitives.test.ts lib/decision-state-model.test.ts lib/decision-state-verifier.test.ts lib/decision-state-clauses.test.ts lib/decision-ledger-store.test.ts lib/operator-auth.test.ts lib/admission-checkpoint.test.ts lib/admission-entry-points.test.ts lib/decision-m6.test.ts`
  - M0 24, M1 9, M3 5, M2 7, M4 fixture conformance 1 (45/45 cases) + clauses 7, M5 11, M6 7.
- R-005 fixture conformance remains **45/45** with fixture roles/digests unchanged.
- `worker/release.test.ts` 11/11 passed. `worker/publish.test.ts` and `worker/release-safety.test.ts` have pre-existing Windows environment failures (`cp`/`pg_dump`/`docker` unavailable, orphan PID process semantics) unrelated to the changed files.
- `graphify update .` — 4110 nodes / 11975 edges (gitignored).

## Residual boundaries and observations

- Default enforcement scopes remain `inactive`; no deployment, activation, existing-data migration/backfill, shadow-to-enforce promotion, commits, pushes, or model calls.
- `setEnforcementPhase` is an internal API and does not itself require authenticated owner action or observe the shadow phase; staged activation via `activateStagedEnforcement` and transition via `prepareActivationTransition` are the intended readiness paths. No HTTP/UI route exposes it, and activation remains separately unauthorized.
- `runIterationAsync` refusal after an already-admitted `startIteration` leaves the created iteration row visible without failing it; refusal makes no additional state/model changes. This is recorded as a residual lifecycle observation for activation-phase hardening.
- Production carry-forward behavior remains `not_evaluated`; harness existence is not a production claim.
- No milestone is independently validated; independent conformance review of M0–M6 evidence remains pending.
