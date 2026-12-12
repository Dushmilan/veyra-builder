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
