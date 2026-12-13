# Task report — Release Safety (size L)

BASE: 62207e9. Branch: master (modular monolith, SQLite via lib/db.ts, localhost-only; no new infra).

## Gates added (exact error codes)

All in `worker/release.ts` (`releaseToProduction`), plus `worker/validate.ts` + `worker/publish.ts`:

- `approval_required` — `releaseToProduction` refuses when there is no
  LIVE approval row in `approved` state for the version. `validApprovalFor`
  now filters `status = 'approved' AND valid = 1` in SQL (was `valid = 1`
  only), and the refusal message keeps the word "invalidated" so the
  existing post-commit-drift tests still match.
- `approval_sha_mismatch` — the live approval must reference the EXACT
  version id AND the EXACT commit SHA (`approval.frozenSha ===
  ctx.commitSha`). A stale approval frozen at a different SHA, or a
  hand-inserted row with NULL/wrong `frozen_commit_sha`, can never ship —
  there is no manual-DB-edit path around the release-time compare. The
  pre-existing HEAD-drift compare is retained after the exact-match check.
- `validation_not_ok` — closes the ledger-deferred Phase 4.2 item
  ("publishVersion not verifying validation ok"). New
  `assertVersionValidated(versionId)` in `worker/validate.ts` reads the
  version's STORED `validation_result` (never a caller flag) and is
  enforced at the top of BOTH `publishVersion` and `releaseToProduction`.
- `ports_not_free` — chosen prod port pair must probe free before anything
  spawns (default `checkProdPortsFree` via `isPortFree`; injectable
  `deps.checkPortsFree` for hermetic tests).
- `snapshot_missing` — empty snapshot path refuses instead of flipping
  without a rollback safety net. Spawn/readyz failures tear the attempt
  down (procs stopped) with the prior release still active — no
  half-flipped state.

## Rollback semantics

`rollbackProduction`: restores the pre-flip snapshot, re-publishes the
prior release from a pristine checkout of ITS frozen SHA with its retained
frozen ports (gated on readyz), flips active back, marks the bad release
`superseded` (was `rolled-back`, per spec). History is a stack walk via
`prior_release_id` — rolling back again walks to the next-older release,
never a single undo slot (proven by the 3-release / 2-rollback test).
`app/` wiring already exists: `rollbackAction` in `app/orgs/actions.ts`,
bound to the rollback button in `app/orgs/[slug]/page.tsx` alongside
approve/release — no app change needed.

## Grandfather rule

Rows with NULL/empty/unparseable `validation_result` (predate the
validation gate) fail OPEN with a `console.warn` naming the version and
the grandfather reason — documented in a code comment on
`readRecordedValidation` in `worker/validate.ts`. New rows always carry
`{ ok, checks }`, so only genuinely legacy rows take this path.

## Frozen rebuild

Production builds MUST come from `ensureReleaseCheckout(frozenSha)` — a
pristine detached `git worktree add` of the frozen SHA under
`data/prod-checkouts/<sha>` (reused only if HEAD matches and tree is
clean, else deleted and re-added). The live org worktree is never a build
input; preview artifacts are never byte-promoted (per-env API_URL bake).
Injectable as `deps.cleanCheckout`. Verified by a failing-first test:
`worker/release-safety.test.ts` "clean checkout" test FAILS on pre-fix
`worker/release.ts` (build got the live worktree, no checkout call) and
PASSES after.

## Tests

- New: `worker/release-safety.test.ts` — 13 tests: approval-missing
  refusal, SHA-mismatch refusal, NULL-frozen hand-insert refusal,
  non-approved-status invisibility, unvalidated release refusal,
  unvalidated publish refusal, legacy grandfather warning (release +
  publish), frozen-SHA-not-preview-artifact, ports-taken refusal,
  snapshot-missing refusal, failed-readyz leaves prior active,
  rollback-marks-superseded, rollback-of-rollback stack walk.
- Extended helpers only (no behavior change): `okReleaseDeps` in
  `worker/release.test.ts`, `tests/acceptance.test.ts`,
  `fakeReleaseDeps` in `tests/generation.test.ts` now inject
  `cleanCheckout` + `checkPortsFree` so suites stay hermetic (no real git
  worktrees/sockets).
- Exact command + result: `npm test` → 36/37 files green, 315 passed,
  4 failed — all 4 in `lib/seed.test.ts`
  (`organization_members_role_fk`, baseline role drift), reproduced
  identically on clean BASE 62207e9 via `git stash -u` — pre-existing,
  seed/provision code untouched. `npx tsc --noEmit` clean.

## Files changed

- `worker/validate.ts` — `readRecordedValidation` + `assertVersionValidated`.
- `worker/publish.ts` — validation gate at top of `publishVersion`.
- `worker/release.ts` — approval gate (exact id+SHA, approved-state
  filter, codes), validation gate, `cleanCheckout` frozen rebuild,
  ports/snapshot/readyz guards, rollback stack-walk + `superseded`.
- `worker/release-safety.test.ts` — new (13 tests).
- `worker/release.test.ts`, `tests/acceptance.test.ts`,
  `tests/generation.test.ts` — test-helper seam injection only.

## Concerns / deferred items

- Rollback is NOT validation-gated: the prior release passed all gates
  when it shipped; re-gating could strand a hot rollback behind a stale
  check. Deliberate; revisit only if versions can be invalidated
  retroactively.
- `worktreeFor` dep is now unused by the implementation (kept for caller
  compat); could be removed in a cleanup pass with the test helpers.
- Legacy grandfather warnings deserve alerting (currently console.warn
  only) if legacy versions ever ship to real prod.
- No concerns about the pre-existing seed failures (BASE-identical).

---

# Fix round 1 (review findings — commit on top of b657844)

Finding 1 — TOCTOU gate→flip (`worker/release.ts`, release path):
up-front gates + long build + flip tx with no re-check. Fixed by
extracting the full gate set into `checkReleaseGates()` (budget +
recorded validation + live `approved` approval for the exact version/SHA
+ live HEAD compare) and calling it twice: once up front (cheap refusal
before side effects) and AGAIN immediately before the flip transaction.
A mid-build revocation/move tears the attempt down (attempt procs
stopped, pointer untouched). New test: "approval revoked mid-build fails
the release at the flip" (revokes via `UPDATE customer_approvals` inside
the `buildRelease` stub, expects `approval_required`, 3 procs reaped,
prior release still the sole active row).

Finding 2 — Grandfather too wide (`worker/validate.ts`):
`readRecordedValidation` returned `present:false` for NULL/empty AND
corrupt payloads. Fixed: new `RecordedValidation` union —
`{kind:"absent"}` ONLY for NULL/empty (true legacy absence → warn +
allow), `{kind:"recorded", ok}` for parseable boolean results,
`{kind:"corrupt"}` for present-but-unreadable (bad JSON, wrong shape,
non-boolean `ok`) → fail closed with `validation_not_ok`. New tests:
empty-string allows with warning; corrupt JSON refuses on release and
non-boolean `ok` refuses on publish.

Finding 3 — Rollback restore-before-readyz: chose DOCUMENT + RETRY-TEST
(option b), not reorder. Rationale (code comment at the restore call):
rebuilding first would run OLD code against the NEW (bad-release) schema
for readyz — a backward-incompatible migration would fail readyz
spuriously even though the rollback would succeed. Restore-first
guarantees readyz runs against the exact snapshot state the prior
release serves. Documented skew on failure (DB restored, pointer still
names bad release) + why it is safe (restore idempotent, no flip, retry
re-reads the same row/snapshot). New test: first rollback attempt fails
readyz (restore ran once, pointer still on bad release), retry succeeds
(restore ran twice, stack lands v1 active / v2 superseded). Release-path
`runMigrationsForward`-pre-flip documented in a code comment as safe:
forward-only additive (migration-safety gate), snapshot taken after them
so rollback restores that exact schema, failed attempts flip nothing so
the next attempt re-runs the same forward set (existing
failed-readyz-leaves-prior-active test covers the no-flip half).

Minors untouched per scope (dead-check comment, approvalStatus
head-null, console.warn alerting — ledger-deferred).
