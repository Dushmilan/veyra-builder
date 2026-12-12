# Task 4.2 report — validation gates for agent commits

## Scope
Strengthened the gate layer every agent commit passes before publish:
(a) protected-path `checkDiff` kept as-is; (b) NEW secret-leakage gate over
added lines (fail closed); (c) NEW migration-safety gate (additive-only for
new migrations, explicit `-- veyra-allow-destructive: <reason>` override);
(d) build + tests gates reused unchanged.

## Changes
- `lib/diffguard.ts` (extended, not rewritten):
  - `destructiveOverrideReason()` — detects the explicit override marker
    (reason required; string-literal markers stripped so smuggling the token
    into a data literal does not waive the scan).
  - `scanMigrationSql()` honors the marker for destructive-* rules only;
    `missing-organization-id` tenancy is never waived. No-override behavior
    identical (all existing diffguard tests pass unmodified).
  - NEW `checkMigrationSafety()` — additive-only allowlist for new files:
    CREATE TABLE / CREATE [UNIQUE] INDEX / ALTER TABLE … ADD COLUMN|CONSTRAINT
    / INSERT INTO. RENAME, ALTER COLUMN, UPDATE/DELETE, GRANT, DO, etc. fail
    closed. Stricter than the diff SQL scan by design (layered defense).
  - NEW `scanPatchForSecrets()` — parses a unified patch, scans only `+`
    lines (hunk-aware line numbers, `/dev/null` safe); patterns: PEM private
    keys, AKIA, gh*/github_pat, xox*, AIza, sk-ant, sk- (non-ant), oc_sk_,
    generic secret assignments. Zero placeholder carve-outs (fail closed);
    output redacts the secret (first-8-chars excerpt + marker).
- `worker/validate.ts`:
  - NEW pure gates `checkSecrets(patch)` and `checkMigrations(files)` →
    `{ ok, name, output }` (`secret-scan`, `migration-safety`).
  - `validateCommit` runs diff-guard → secret-scan → migration-safety with
    sequential fail-fast (patch/files read from the clean checkout `cwd`
    via `readCommitPatch` / `readNewMigrationFiles`, honoring `baseRef`),
    then the unchanged toolchain. Fail-closed when the patch/file list is
    unreadable. Static gates never run the toolchain (existing length-1
    early-return test still passes).
- Tests: NEW `worker/validate-gates.test.ts` (15 tests: secretDenied incl.
  AWS/private-key/assignment, redaction, context-line exclusion;
  dropTableDenied + DROP COLUMN, override-with-reason pass + audit echo,
  bare/string-literal marker rejected, additiveMigrationPasses, RENAME
  rejected, tenancy-despite-override, 3 validateCommit integration tests
  proving the gates run in the checkout with fail-fast). Updated one
  expectation in `worker/validate.test.ts` (gate name list).

## Verification
- `npx tsc --noEmit`: clean.
- Full suite `npm test`: **28 files, 246 tests, all pass**.

## Concerns / follow-ups
- Secret patterns are regex-shaped; a high-entropy generic token with no
  keyword (`= "dGhpcyBpcyBhIHRlc3Q…"`) is missed — an entropy gate is the
  natural next step, kept out to avoid false-positive churn.
- Stripe-style `sk_test_` keys are flagged (no carve-outs by design); agents
  must source test credentials from env/fixtures, not diffs.
- The override marker is agent-writable; safety rests on the marker + reason
  being visible in the diff and echoed into `validation_runs.build_log`.
  Consider a second-human or owner approval step for override commits (2.3
  recovery already records the log row to review).
- No sandbox changes: validation gates run via the existing `runCheck` /
  `execFileSync`-in-`cwd` convention, same as before — nothing to bypass.

## Fix round 1/5 — destructive-override enforcement (publish gate)
Finding: the override marker was audit-echo only; nothing blocked
auto-publish. Fix threads the override through as data and enforces it:

- `worker/validate.ts`: `CheckResult` gains optional `destructiveOverride`
  (the reason); `checkMigrations` sets it when the gate passes via override
  and adds a machine-readable `requires-human-approval:
  destructive-override (<reason>)` output line. NEW `destructiveOverrideOf`
  reads the flag back from a recorded `{ ok, checks }` result (null for
  legacy/unparseable rows, which predate the flag).
- `worker/publish.ts`: `PublishDeps` gains `allowDestructiveOverride?`
  (default false). `publishVersion` calls NEW
  `assertNoPendingDestructiveOverride` (via `destructiveOverrideForVersion`,
  which reads the version's `validation_result`) before taking the env
  lock — refusal costs nothing and can't wedge concurrent publishes. Error
  names the recorded reason and the human step (re-run with opt-in).
- Tests in `worker/publish.test.ts` (isolated task-6 tmp DB, stubbed deps):
  override-blocks-autopublish (refuses without opt-in, reason + human step
  in message, zero builds run), override-publishes-with-opt-in (publishes,
  route flipped), plain versions unaffected. Existing 15 gate tests green.
- Verify: `tsc` clean; covering files
  (publish + validate-gates + validate) 44/44 pass; full `npm test` 28
  files / 249 tests pass.
