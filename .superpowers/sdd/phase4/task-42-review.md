# Task 4.2 review — validation gates (secret-scan + migration-safety)

Verdict: **SPEC ✅ / QUALITY needs-work** (no Critical; 1 Important, 4 Minor).
Reviewer changed no code. Verified `npx tsc --noEmit` clean and `npm test` **28 files / 246 tests pass**.

## Spec compliance (brief item × evidence)

| Brief item | Status | Evidence |
|---|---|---|
| (a) Keep protected-path `checkDiff` (extend, don't rewrite) | ✅ | `lib/diffguard.ts:98-116` `checkProtectedPaths` and `371-394` `checkDiff` unchanged; `worker/validate.ts:406-412` still runs diff-guard as Gate 1 with identical violation rendering |
| (b) NEW secret-leakage gate over added lines, fail closed | ✅ | `lib/diffguard.ts:294-324` `scanPatchForSecrets` (only `+` lines, hunk-aware, `/dev/null`-safe); `worker/validate.ts:145-159` pure `checkSecrets` → `{ ok, name: "secret-scan", output }`; wired `worker/validate.ts:414-428` with fail-fast and fail-closed on unreadable patch (`418-426` throws → `ok:false`) |
| (c) NEW migration-safety gate, additive-only + explicit override | ✅ | `lib/diffguard.ts:235-254` `checkMigrationSafety`, `145-151` `destructiveOverrideReason` (reason required, string-literal stripped); `worker/validate.ts:173-192` pure `checkMigrations` → `{ ok, name: "migration-safety", output }`; wired `worker/validate.ts:431-444`, tenancy never waived (`250-253`) |
| (d) Reuse build+tests gates | ✅ | `TOOLCHAIN_CHECKS` unchanged (`worker/validate.ts:124-138`); now Gate 4 (`446-461`); clean-commit test proves order `diff-guard → secret-scan → migration-safety → gofumpt … next build` (`worker/validate-gates.test.ts:224-234`) |
| Pure gates + clean checkout + fail-fast | ✅ | Both gates pure (caller supplies patch/files); `readCommitPatch` (`305-315`) / `readNewMigrationFiles` (`323-354`) read from `cwd` (clean checkout, `baseRef` honored); `failFastGate` (`357-369`) persists + returns on first failure; integration tests prove toolchain `calls === 0` on static failure (`validate-gates.test.ts:172-213`) |
| Tests RED→GREEN (secretDenied, dropTableDenied, additiveMigrationPasses, validateCommit) | ✅ | 15 tests in `worker/validate-gates.test.ts` (4 secret + 8 migration + 3 integration); `worker/validate.test.ts` gate-name expectation updated; full suite green |
| Global constraints | ✅ | `tsc` clean; suite 28/246 green; `git status` shows master `ahead 4`, unpushed (localhost-only: no new network surface — only pre-existing `previewHostFor` `validate.ts:481`; no `backend/migrations/*` touched per `diff --stat 1ba77a7..HEAD`; modular monolith — only `lib/diffguard.ts`, `worker/validate*.ts` + report; no `worker/agent.ts` change, agent pin untouched) |

## Code quality

**Secret regexes — false-positive risk: acceptable (fail-closed by design).**
`lib/diffguard.ts:266-279`. `openai-key` (`sk-(?!ant-)[A-Za-z0-9]{20,}`) needs 20 contiguous alphanumerics, so bare `sk_test_…`/`sk_live_…` do NOT match (the `_` breaks the run); Stripe-shaped keys only flag via the `secret-assignment` rule when bound to a `api_key`-like name — which is the intended fail-closed behavior. Report's "Stripe keys are flagged" is imprecise but the direction (no placeholder carve-outs, test keys belong in env/fixtures) matches the brief. Residual gap (high-entropy token without keyword) is acknowledged in the report and correctly deferred to avoid churn.

**Redaction: actually prevents secret echo. ✅**
`redact` (`281-285`) emits at most 8 chars of the match (`i-24 … i+8` + `…<redacted>`); gate output (`validate.ts:150-156`) uses only `kind/path:line/excerpt`, never the raw line; the patch itself is never logged (`toBuildLog` only joins gate outputs). Covered by two tests: `validate-gates.test.ts:66-67` (output contains `sk-ant` kind but not the full key) and `:97-102` (excerpt ≠ secret).

**Fail-closed paths: implemented, one test gap (Minor below).**
Unreadable patch (`validate.ts:416-426`) and unreadable migration list (`434-442`) both convert the thrown error into `ok:false` via `failFastGate`. No test exercises the `git`-failure branch (all integration fixtures use valid repos).

## Test hygiene: 15 real assertions, gut-check passes

Counted: 4 secret + 8 migration + 3 integration = 15, each with behavioral assertions (not just `ok` — also gate names, violation rules, audit echo, toolchain call counts, full gate order). Spot gut-checks:
- If `scanPatchForSecrets` were stubbed to `return []`, `secretDenied: fake anthropic key` (`:53-68`, expects `ok:false`) and the AWS/private-key/assignment test (`:70-83`) would fail.
- If `checkMigrationSafety` were stubbed to always-pass, `dropTableDenied` (`:106-115`), `ALTER … DROP COLUMN` (`:117-120`), and `RENAME` (`:151-154`) would fail.
- If gates ran outside the checkout or without fail-fast, the two `calls === 0` integration tests (`:172-213`) would fail.

## Findings

- **Important — Override marker is agent-writable; audit-echo alone is not enforcement** (`lib/diffguard.ts:145-151`, `worker/validate.ts:173-192`). Any agent can append `-- veyra-allow-destructive: <reason>` and self-waive both the destructive-`*` scan (`scanMigrationSql:165-189`) and the whole additive allowlist (`checkMigrationSafety:238`). Echoing the reason into `migration-safety` output / `validation_runs.build_log` is auditable only if something downstream *blocks auto-publish* on override commits and requires human/owner approval. No such enforcement is in this diff (report §Concerns concedes it as future work). Require before relying on this gate in production: publish path must treat `overrideReason !== null` as needs-human-approval, or document that override commits never auto-publish.
- **Minor — Non-additive violations all mislabeled `destructive-drop`** (`lib/diffguard.ts:240-247`). RENAME / UPDATE / GRANT / COMMENT ON / DO blocks are reported as `[destructive-drop] … is not additive-only`, which will confuse triage and any rule-based alerting. Use a distinct rule (e.g. `non-additive-migration`).
- **Minor — Additive allowlist rejects legit additive ops** (`lib/diffguard.ts:217-225`). `CREATE VIEW`, `CREATE TRIGGER`, `CREATE EXTENSION`, `COMMENT ON`, bare `ALTER TABLE … ADD <col>` without the `COLUMN` keyword, and `ADD PRIMARY KEY/CHECK` without `CONSTRAINT` all fail closed. Safe direction, but expect friction on the first real view/trigger migration; consider extending the allowlist with tests.
- **Minor — Override detection is not comment-anchored and misses dollar-quoting** (`lib/diffguard.ts:141-151`). `stripStringLiterals` handles only `'...'`/`"..."`; a marker inside `$$ … $$` / backticks still waives, and a marker on a bare code line (no `--`) also waives since the regex isn't anchored to a comment. Tighten to require `--` or `/*` prefix and add a dollar-quote test.
- **Minor — No test for fail-closed unreadable patch/file-list** (`worker/validate.ts:416-442`). Add one test with an invalid `repoDir`/unreadable SHA asserting `secret-scan` (or `migration-safety`) returns `ok:false` without invoking the toolchain.
