# R-006 Deployment and Activation Runbook

**Date:** 2026-12-25  
**Status:** operational readiness procedure; does not authorize production deployment, enforcement activation, migration/backfill, shadow-to-enforce promotion, pushes, or model calls  
**Authorization:** Option B — R-006 operational readiness work only (owner Dushmilan, 2026-12-25)  
**Validated baseline:** R-006 M0–M6 independently validated (`docs/experiments/R-006-final-independent-conformance-re-review.md`)  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Frozen policy versions:** PD-01–PD-06 `1.0.0` (unchanged)

## 1. Preconditions

Before touching any target environment:

1. Confirm the owner separately authorized that exact environment, organization, and entry-point scope, if any deployment or activation is intended. Option B alone authorizes only tooling readiness.
2. Confirm `BUILDER_DB_PATH` points at the intended SQLite database. Never treat `data/builder.db`, benchmark copies, or research bundles as a production dataset.
3. Take a verified backup of the target database before first boot; migrations are forward-only and `runMigrations()` applies new files on first database access.
4. Record the existing `schema_migrations` list and confirm migrations `000014` and `000018`–`000025` are present after migration.
5. Do not backfill or silently upgrade legacy rows. Production carry-forward remains `not_evaluated`; legacy revisions remain visible and blocked under PD-05/PD-06.

## 2. Operator bootstrap and sessions

Passwords and session tokens are read from environment variables only; do not place them in command lines or logs. Default session lifetime is 8 hours.

Set the basic target values (PowerShell):

```powershell
$env:BUILDER_DB_PATH = 'C:\path\to\target\builder.db'
$env:BUILDER_ORG_ID = '1' # organization id
$env:BUILDER_OPERATOR_EMAIL = 'owner@example.com'
$env:BUILDER_OPERATOR_PASSWORD = '<read from secure storage>'
```

Register the single organization owner for the target organization:

```powershell
npx tsx scripts/r006-operator-bootstrap.ts register-owner
```

The command prints `userId`, `organizationId`, `email`, and `role` (`owner`). It never prints the password or hash.

Create an owner session after registration:

```powershell
npx tsx scripts/r006-operator-bootstrap.ts login
```

Store the printed `sessionToken` in `BUILDER_OPERATOR_SESSION_TOKEN`; treat it as a secret. Verify it with:

```powershell
npx tsx scripts/r006-operator-bootstrap.ts verify-session
```

Revoke it when finished:

```powershell
npx tsx scripts/r006-operator-bootstrap.ts revoke-session
Remove-Item Env:BUILDER_OPERATOR_SESSION_TOKEN
```

## 3. Shadow diagnostics

Run shadow diagnostics before any enforcement activation. The runner writes append-only verdict and reason-class rows to `decision_shadow_diagnostics`; it does not write verified state, mutate decisions/authorizations/checkpoints, or start generation.

All required entry points:

```powershell
$env:BUILDER_ORG_ID = '1'
$env:BUILDER_ALL_ENTRY_POINTS = '1'
npx tsx scripts/r006-shadow-diagnostics.ts
```

Selected entry points:

```powershell
$env:BUILDER_ENTRY_POINTS = 'generateInitialVersion,startIteration'
# Optional: pin a specific revision id; otherwise the latest revision is used.
$env:BUILDER_REVISION_ID = '12'
npx tsx scripts/r006-shadow-diagnostics.ts
```

Operational note: the current validated barrier shadow branch evaluates read-only and refuses the operation without persisting a diagnostic row. Use `r006-shadow-diagnostics.ts` to record telemetry; setting an enforcement scope to `shadow` by itself does not generate shadow diagnostic rows.

## 4. Status, readiness, and backlog

Read-only operator overview (no session token required):

```powershell
$env:BUILDER_ORG_ID = '1'
npx tsx scripts/r006-enforcement-ops.ts status
```

Check in the output:

- `readiness.phases`: phases for all 11 required entry points (default `inactive`).
- `readiness.shadowPhaseObserved` and `shadowDiagnosticCount`: recorded telemetry exists per entry point.
- `readiness.missingEntryPoints`: entry points not yet in `enforce`/`rolled_back`.
- `backlog.blockedRevisions`: legacy/unremediated revisions remain visible and blocked.
- `activationEvents`: append-only activation audit history.
- Never proceed on a ready-looking label alone; confirm actual activation authorization first.

## 5. Activation (separate authorization required)

Only after the owner separately authorizes a named organization and entry-point scope.

Required environment for phase-changing commands:

```powershell
$env:BUILDER_ORG_ID = '1'
$env:BUILDER_OPERATOR_SESSION_TOKEN = '<owner session token>'
$env:BUILDER_CONFIRM_MUTATION = 'yes'
$env:BUILDER_ENTRY_POINTS = 'generateInitialVersion'
$env:BUILDER_NOTE = 'staged activation after shadow observation'
```

Staged activation of named entry points (code enforces recorded shadow diagnostics per entry point):

```powershell
npx tsx scripts/r006-enforcement-ops.ts activate-staged
```

Staged activation invokes `prepareActivationTransition`, which pauses running in-flight iterations and revokes claimed checkpoints; inspect the result and the audit record. Existing iterations are not grandfathered.

Single phase change when explicitly needed:

```powershell
$env:BUILDER_ENTRY_POINT = 'generateInitialVersion'
$env:BUILDER_PHASE = 'enforce' # inactive | shadow | enforce | rolled_back
npx tsx scripts/r006-enforcement-ops.ts set-phase
```

Setting `enforce` without recorded shadow diagnostics fails closed. `set-phase` and `activate-staged` both use the authenticated owner session path.

## 6. Rollback

```powershell
$env:BUILDER_ORG_ID = '1'
$env:BUILDER_OPERATOR_SESSION_TOKEN = '<owner session token>'
$env:BUILDER_CONFIRM_MUTATION = 'yes'
$env:BUILDER_ENTRY_POINT = 'generateInitialVersion'
$env:BUILDER_NOTE = 'rollback: incident response'
npx tsx scripts/r006-enforcement-ops.ts rollback
```

Rollback sets the entry point to `rolled_back`: new admissions stop, already-admitted operations remain bound to their checkpoints, authorization and lineage evidence are retained, and no legacy or blocked revision is converted to verified. It does not reverse forward-only schema migrations; restore from backup only under a separately authorized recovery procedure.

## 7. Post-operation checks

1. Re-run `r006-enforcement-ops.ts status` and confirm the intended phases, scopes, and activation events.
2. Confirm blocked legacy revisions remain blocked and no legacy row changed to verified.
3. Revoke the owner session if no longer needed.
4. Record the environment, organization id, entry points, commands run, backup path, and operator in the session log.
5. Keep production deployment, migration/backfill, promotion, pushes, and model calls behind their separate authorizations.
