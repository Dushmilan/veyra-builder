# Task 4.3 review — impact-report generator

## Verdicts
- SPEC: ✅ (all required output fields with specified semantics; reuse-not-duplicate honored; no existing files modified)
- QUALITY: approved

## Spec compliance (verified against diff 18fec14..e1afa4a + live read of lib/diffguard.ts)
- `ImpactReport` has all 8 fields: `filesByArea {backend,frontend,migrations,other}`,
  `tablesTouched [{table, op}]`, `endpointsChanged: string[]`, `breaking: boolean`,
  `destructiveOverrideReason: string|null`, `secretFindings [{file,line,kind}]`,
  `summaryMarkdown`. ✅
- Reuse, not duplicate: `scanPatchForSecrets`, `checkMigrationSafety`,
  `destructiveOverrideReason` imported from `./diffguard` (lib/impact.ts:232-236);
  no local secret regexes or additive-allowlist copies. Table extraction and
  endpoint inference are new scope, not duplicates (diffguard has neither). ✅
- `breaking=true` iff a migration source fails `checkMigrationSafety` without a valid
  `-- veyra-allow-destructive: <reason>` marker; mixed override+failure fails closed
  (`if (breaking) overrideReason = null`, lib/impact.ts:620). Tenancy
  (`missing-organization-id`, never waived per diffguard.ts:249-252) also breaks,
  consistent with the gate. ✅
- Endpoints best-effort string matching with limits documented in code comment
  (lib/impact.ts:433-444). ✅
- Markdown always renders `## Files`, `## Tables`, `## Endpoints`, `## Risks`
  with placeholders when empty (lib/impact.ts:538-557). ✅
- No DB / migrations / network / git in module; pure string ops only. ✅
- No existing file modified: `git diff --name-status 18fec14..e1afa4a` shows only
  `A task-43-report.md`, `A lib/impact.test.ts`, `A lib/impact.ts`. ✅
- Tests cover all 7 required cases (13 tests, all passing): empty patch (both `{}`
  and `{patch:""}`), additive-only (`breaking=false`), destructive w/o marker
  (`breaking=true`, reason null), destructive with marker (reason captured),
  secret per file/line, 4-area bucketing incl. `other`, 4 markdown sections. ✅
- Live verification: `npx vitest run lib/impact.test.ts` → 13 passed;
  `npx tsc --noEmit` → clean.

## Findings
- Minor — lib/impact.ts:314: `diff --git` header regex `(\S+)\s+(\S+)` breaks on
  quoted paths containing spaces; `normalizeDiffPath` strips quotes but the split
  already happened. Falls back to the `+++` line in practice, so impact is low.
- Minor — lib/impact.ts:454: `REWRITE_HUNK` matches bare words `source`/`routes`,
  so a comment containing "source" in `next.config.*` surfaces the config path.
  Noisy but fail-open in the safe direction; acceptable for a customer report.
- Minor — lib/impact.ts:462-472: in route files every added line is scanned for
  quoted `/path` literals, so non-route strings (comments, docs) are reported; and
  if one literal is found, other unparseable routes in the same file are silently
  missed (file-path fallback only fires when zero literals found). Documented
  noisy-by-design tradeoff; noted for accuracy.
- Minor — lib/impact.ts:341: `classifyFileArea` is exported though the spec only
  requires `generateImpactReport`; harmless helper export, not scope creep.

## Checked and sound (no finding filed)
- Secret mapping (lib/impact.ts:588-592) projects to `{file, line, kind}` and drops
  `excerpt`, so redacted secret material never enters the report; summary only
  carries a count. `line: 0` fallback for `lineNumber: null` matches diffguard's
  contract (diffguard.ts:259-264).
- Endpoint fallback (lib/impact.ts:473-477): route file with changes but no
  extractable literal surfaces its path — sound, not silent.
- Tables sourced only from migration SQL (explicit `migrationSql` + migration-file
  hunks, lib/impact.ts:598-607); app-code SQL strings excluded per scope.
- Dedupe keys: tables `${table}|${op}` (same table, different ops preserved),
  endpoints via `Set`, files first-seen then sorted per area — deterministic;
  inputs never mutated (only read).
- `parsePatch` correctly skips `+++`/`---`/`@@` headers and ignores context/removed
  lines; deleted files (`+++ /dev/null`) contribute nothing.

## ⚠️ Could not verify from the diff
- None material: full-suite count (29 files / 262 tests) was not re-run here; only
  `lib/impact.test.ts` (13 tests) plus `tsc --noEmit` were executed live.
