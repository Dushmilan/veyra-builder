# Task 4.2 re-review — fix round 1 (destructive-override publish gate)

Finding under review: "override marker is agent-writable — audit-echo into build log
is not enforcement; publish must block auto-publish / require human approval on
overrideReason !== null (lib/diffguard.ts:145, worker/validate.ts:173)."

## Verdict: ADDRESSED

### Evidence
- Flag creation: `worker/validate.ts` — `CheckResult.destructiveOverride?` field;
  `checkMigrations` sets it when the gate passes via override (`ok && override !== null`),
  plus a machine-readable `requires-human-approval` output line (fix package `worker/validate.ts`
  hunk @@ -169,33 +177,68).
- Enforcement: `worker/publish.ts:489` — `publishVersion` calls
  `assertNoPendingDestructiveOverride(versionId, deps.allowDestructiveOverride === true)`
  before taking the env lock; refusal throws naming the recorded reason + human step
  (`worker/publish.ts:455-463`). Opt-in flag `allowDestructiveOverride?` defaults false
  (`worker/publish.ts:382`).
- Round-trip survives: `recordVersion` persists `JSON.stringify({ ok, checks })`
  (`worker/validate.ts:566`), which includes the new `destructiveOverride` field on the
  check object; loader `destructiveOverrideForVersion` parses `validation_result` and
  delegates to `destructiveOverrideOf` (`worker/publish.ts:436-449`). The block test
  exercises the real DB round-trip (`seedOverrideVersion` → `recordVersion` → `publishVersion`
  refusal, `worker/publish.test.ts:40-53,55-74`).
- Opt-in test exists: `override-publishes-with-opt-in` (`worker/publish.test.ts:76-81`).
- Block test asserts refusal message contains the reason + "human must review" and that
  zero builds ran (pre-lock, pre-build refusal) (`worker/publish.test.ts:55-74`).
- Plain versions unaffected: `worker/publish.test.ts:83-87`.
- Legacy rows without the flag fail OPEN (loader yields null for missing/unparseable rows,
  `worker/publish.ts:441,446-448`; documented in report). Acceptable: they predate the flag
  and previously published under the old regime; blocking them retroactively would break
  existing previews. Noted as deferred hardening below, not a verdict-changer.

### New breakage from fix diff: NONE
- Nonexistent version: loader returns null, `getVersionContext` throws as before — unchanged.
- Failed validations carry no flag (set only when `ok`) — no new publish path blocked.
- Plain-version test proves no regression for the common path.

### Deferred (out of scope, not flagged as breakage)
- Legacy override rows (pre-fix, echo in output but no flag) still fail open; a loader
  fallback scanning recorded output text for the override echo could close this if desired.
