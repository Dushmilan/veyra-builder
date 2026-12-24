# R-006 M6 — Implementation Report (Legacy Remediation, Shadow/Activation Readiness, Carry-Forward Harness)

**Date:** 2026-12-25  
**Status:** implemented under Option C authorization; pending consolidated independent conformance review  
**Components:** C3–C6 remediation/compatibility/activation surfaces  
**Frozen policy pins:** PD-05 `1.0.0` (Strategy C), PD-06 `1.0.0` (staged + shadow first)  
**Model / API calls:** none

## Implemented surface

- `migrations/000025_shadow_diagnostics_and_remediation.sql`
  - Append-only `decision_shadow_diagnostics` telemetry (verdict/reason classes/affected paths/diagnostic JSON only; no verified-state writes).
  - Append-only `decision_activation_iteration_audit` for activation transition visibility.
- `lib/decision-remediation.ts`
  - Read-only legacy classification per PD-05 Strategy C categories: `unrecorded_latest_revision`, `json_present_zero_rows`, `rows_missing_stable_decision_id`, `legacy_operator_confirmed`, `missing_actor_or_timestamp_or_evidence`, `stored_vs_origin_blocking_disagreement`.
  - Canonical revisions evaluated via production verifier; legacy rows remain historical evidence (never silently upgraded); returns stable reason classes, primary reason, required actions/next action, affected decision classes/paths, and safe operator summary without brief prose or credentials.
  - `listDecisionBacklog` exposes blocked/unremediated backlog; `getOperatorRevisionDiagnostic` provides per-revision operator diagnostics.
- `lib/decision-shadow.ts`
  - `runShadowDiagnostic` evaluates real stored state and appends diagnostic telemetry only; explicitly returns `wouldWriteVerifiedComplete: false`, `mutatedDecisionState: false`, `startedGeneration: false`. No mutation to ledgers, decisions, authorization events, or checkpoints.
  - `listShadowDiagnostics`.
- `lib/decision-activation-readiness.ts`
  - Required entry-point coverage inventory (`REQUIRED_ENTRY_POINT_COVERAGE`), implemented coverage map.
  - `assessActivationReadiness`: reports inactive default, explicit activation events, shadow observation, entry-point coverage, legacy backlog count, and whether contract boundary is satisfied; pre-activation boundary is not claimed satisfied.
  - `activateStagedEnforcement`: requires explicit known entry points and observed shadow diagnostics/scope before promotion to `enforce`; records per-entry activation events with policy/rule versions.
  - `prepareActivationTransition`: pauses running in-flight iterations and records audit visibility for paused/escalated/queued iterations; no iteration grandfathered, no checkpoint reuse; resume requires fresh verification/new checkpoint.
  - `getOperatorBacklogVisibility`: structured blocked-revision/backlog/rollback visibility without prose/credentials.
- `lib/production-carry-forward-harness.ts` + `scripts/r006-production-carry-forward-harness.ts`
  - Invokes the real production setup actions (`saveBlueprintAction` / `saveSetupAction`) with no production-path mocking; supports an approved `invokeWithRequestContext` path.
  - Without a conformant Next request/cache context the real action fails with the static generation store invariant; harness faithfully reports `evidenceStatus: "not_evaluated"`, classification `next_request_context_missing`, `productionCarryForwardBehavior: "not_evaluated"` and never fabricates production evidence. Snapshots before/after revision/ledger/legacy counts/digests.
- `lib/decision-m6.test.ts` — 6 tests.

## Verification

- `npx vitest run lib/decision-m6.test.ts` — **6 passed, 0 failed**.
- Legacy revisions remain unverified/blocked; categories/reason classes/next actions visible; output excludes secret prose/credentials.
- Shadow diagnostics leave ledger/decision/auth/checkpoint snapshots unchanged; diagnostic row contains no `verified_complete`; append-only mutation aborts.
- Activation without shadow fails; staged activation of explicit entry points records events; partial coverage does not claim contract boundary satisfied; rollback sets `rolled_back` and never marks legacy verified; backlog/rollback operator visibility includes structured reasons.
- Activation transition pauses running iteration and audits paused/escalated iterations with no grandfathering or checkpoint reuse.
- Harness invokes real production action and accurately records `not_evaluated` without Next request context.

## Exit-criteria mapping

| M6 criterion | Evidence |
| --- | --- |
| Existing revisions handled per PD-05 with no implicit trust upgrade | Remediation classification tests; legacy rows remain read-only evidence |
| Operators see why unrecorded/invalid and what re-recording/re-authorization requires | Structured diagnostics/backlog tests with required actions and safe summaries |
| Activation follows PD-06 with no silent contract boundary satisfaction pre-activation | Readiness pre-check, shadow-first requirement, explicit staged activation, rollback tests |
| Faithful production carry-forward harness exists for later evaluation | Real-action harness module/script + not-evaluated fidelity test |

## Boundaries and limits

- Production census remains **NOT APPLICABLE — NO PRODUCTION DATASET**; no production migration readiness or backlog estimate is claimed.
- No legacy backfill, data migration, enforcement activation, deployment, commits/pushes, or model calls.
- Production carry-forward behavior remains `not_evaluated` until evaluated under a real Next request/cache invocation path; harness existence resolves the prerequisite only, not production behavior.

## Review follow-up (2026-12-25)

- Consolidated author-side review fixed carry-forward harness classification so an action failure with no new revision returns `not_evaluated` (`action_failed_no_state_change`) instead of `observed_conformant`. M6 suite is now 7 passing. See `docs/experiments/R-006-consolidated-implementation-review.md`.
