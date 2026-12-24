# R-006 Deployment Readiness and Activation Authorization Proposal

**Date:** 2026-12-25  
**Status:** AUTHORIZED — Option B (operational readiness work only) recorded by owner Dushmilan 2026-12-25; production deployment, enforcement activation, migration/backfill, promotion, pushes, and model calls remain separate authorization  
**Decision owner:** Dushmilan  
**Baseline:** R-006 M0–M6 implemented and independently validated 2026-12-25 (`docs/experiments/R-006-final-independent-conformance-re-review.md`; manifest status `implementation_complete_m0_m6_independently_validated`)  
**Implementation commit:** `5b38728` — Add R-006 conformance, research runs, and worker pipeline updates  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Frozen policy versions:** PD-01–PD-06 `1.0.0` (unchanged)

## 1. Current state

- Decision-state conformance work is committed and independently validated; no open conformance findings remain.
- Default enforcement scopes remain `inactive`; legacy data is untouched; production carry-forward remains `not_evaluated`; production census is not applicable because there is no production dataset.
- R-005 fixtures remain `45/45`; R-006 suite is 9 files / 76 passing tests; typecheck clean.
- No production deployment, enforcement activation, existing-data migration/backfill, shadow-to-enforce promotion, push, or model call was performed.

## 2. Operational readiness observations

These are deployment-readiness items, not open conformance findings:

1. **Migrations run automatically.** `runMigrations()` applies forward-only SQL files on first database access. R-006 adds migrations `000022`–`000025`; any target database needs a backup and an explicit migration decision before first boot.
2. **No production dataset exists.** Local/benchmark databases must not be treated as a production dataset or silently backfilled. Any pre-production database chosen for deployment must be handled as legacy evidence under PD-05 and PD-06.
3. **Enforcement is per organization and per entry point.** `decision_enforcement_scopes` defaults to `inactive`; phase changes are recorded in append-only `decision_activation_events`. Activation requires an authenticated organization-owner session with `decision:authorize`.
4. **Enforcement requires recorded shadow telemetry.** `setEnforcementPhase(..., "enforce")` refuses unless `decision_shadow_diagnostics` has at least one recorded diagnostic for that organization and entry point. `activateStagedEnforcement` additionally requires recorded diagnostics for every requested entry point.
5. **Shadow telemetry has no operational wiring yet.** `runShadowDiagnostic` persists append-only diagnostics, but the shadow branch of the intake barrier evaluates read-only and refuses without writing a diagnostic row. Current repository evidence shows library/test use only for `runShadowDiagnostic`; no route, UI, or CLI was added in M0–M6.
6. **Operator auth has no operational bootstrap surface yet.** Credential registration, session authentication/verification, and membership roles exist in `lib/operator-auth.ts`, but no application route/UI/CLI was found for bootstrapping the first organization owner or logging in. Activation cannot be performed operationally without a trusted session path.
7. **Required entry-point coverage is 11 entry points.** `REQUIRED_ENTRY_POINT_COVERAGE` lists generateInitialVersion, startIteration, runIterationAsync, runPipeline, retryEscalated, resumeIteration, overrideEscalation, approveVersion, promoteCandidate, releaseToProduction, and rollbackProduction. Staged activation can enable a subset, but `isContractBoundarySatisfiedForOrg` requires all listed entry points in `enforce`.
8. **Activation transition handling exists.** Staged activation runs `prepareActivationTransition`, which pauses running iterations, revokes claimed checkpoints, and writes an audit. Rollback sets `rolled_back`, which stops new admissions without marking legacy states verified.
9. **Operator visibility exists as library functions.** `assessActivationReadiness` and `getOperatorBacklogVisibility` report scope phases, shadow counts, legacy backlog, and refusal reasons, but no operator UI/API surface was found.

## 3. Authorization options

| Option | Scope | Not included |
|---|---|---|
| A — Defer | Keep all enforcement scopes `inactive`; no deployment or activation. | Any production or staging effect. |
| B — Operational readiness work (recommended first) | Authorize code/docs for operator bootstrap (CLI/script or protected route), shadow-diagnostic recording path, activation/readiness/backlog operator surface, and deployment runbook. | Production deployment, enforcement activation, production DB migration/backfill, promotion, pushes, model calls. |
| C — Staging/shadow-only rollout | Authorize a named non-production environment and organization: backup, apply migrations, bootstrap owner, record shadow diagnostics for chosen entry points, review readiness report. Keep `enforce` off. | Production enforcement, existing-data backfill, shadow-to-enforce promotion. |
| D — Staged production enforcement | After B prerequisites and an explicit shadow observation window, authorize named production organization/entry points, migration handling, staged activation events, and rollback plan. Legacy backlog remains visible and blocked. | Full immediate enforcement across all entry points without observed shadow telemetry. |
| E — Full enforcement immediately | Not recommended; activation would still fail closed without recorded shadow diagnostics and without an operator session path. | N/A |

## 4. Recommended next step

Start with **Option B — operational readiness work** unless a specific staging/production target is named now. The immediate blockers to any safe activation are:

- a trusted operator owner bootstrap/session path;
- a shadow-diagnostic recording path (automatic on shadow evaluation or an explicit operational runner);
- an operator-visible readiness/backlog view;
- a backup/migration/rollback runbook for the named environment;
- a defined shadow observation window before the first per-entry-point `enforce` activation.

No production deployment or enforcement activation should occur until those items are delivered and the owner separately authorizes a named environment and entry-point scope.

## 5. Decision record

Owner response to record (example wording):

- **Option B:** "Authorize R-006 operational readiness work only."
- **Option C:** "Authorize R-006 staging/shadow rollout for environment `<name>`, organization `<id/slug>`, entry points `<list>`."
- **Option D:** "Authorize R-006 staged production enforcement for environment `<name>`, organization `<id/slug>`, entry points `<list>`, after shadow observation."
- **Defer:** "Keep R-006 enforcement inactive for now."

Until a decision is recorded, no deployment, activation, migration/backfill, promotion, push, or model call is authorized.

## 6. Recorded decision (2026-12-25)

Owner Dushmilan responded `do` to the recommended next step; recorded as **Option B — Authorize R-006 operational readiness work only**.

- **Authorized:** operator bootstrap/session CLI, shadow-diagnostic runner, enforcement status/readiness/backlog operator CLI, deployment/activation runbook, and supporting tests/docs.
- **Not authorized:** production deployment, enforcement activation, production database migration/backfill, shadow-to-enforce promotion, pushes, and model calls.
- **Default state:** all enforcement scopes remain `inactive`; production carry-forward remains `not_evaluated`.
- **Evidence:** `docs/experiments/R-006-operational-readiness-report.md` and `docs/experiments/R-006-deployment-and-activation-runbook.md`.
