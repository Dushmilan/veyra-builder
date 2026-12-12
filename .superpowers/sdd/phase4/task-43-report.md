# Task 4.3 report — impact-report generator

## Scope
New pure, dependency-light impact-report generator for a proposed change.
Inputs are plain strings only (unified-diff patch and/or migration SQL —
no git/DB/network access inside the module). Output is a structured
`ImpactReport` (`filesByArea`, `tablesTouched`, `endpointsChanged`,
`breaking`, `destructiveOverrideReason`, `secretFindings`,
`summaryMarkdown`) with a short customer-facing markdown summary.

## Changes
- `lib/impact.ts` (NEW, ~380 lines):
  - `generateImpactReport({ patch?, migrationSql?, migrationFile? })` —
    single pure entry point; both inputs optional, never mutated.
  - Reuses — does not duplicate — the existing pure analyzers from
    `lib/diffguard.ts`: `scanPatchForSecrets` (secret findings mapped to
    `{ file, line, kind }`, excerpt dropped so the report never carries
    secret material), `checkMigrationSafety` (breaking analysis over the
    explicit SQL plus SQL reconstructed from `migrations/*.sql` hunks in
    the patch), `destructiveOverrideReason` (marker-reason capture).
  - `breaking=true` iff any analysed migration fails `checkMigrationSafety`
    without a valid `-- veyra-allow-destructive: <reason>` marker; on
    breaking the reason is forced to `null` (mixed override+failure files
    fail closed). Tenancy (`missing-organization-id`) failures also break,
    consistent with the gate.
  - `classifyFileArea` buckets `backend/migrations/**` (or any
    `migrations/*.sql`) → migrations, `backend/**` → backend,
    `frontend/**`/`app/**`/`components/**`/`public/**`/`styles/**` →
    frontend, everything else → other.
  - `tablesTouched` from migration SQL sources only (explicit SQL +
    migration-file hunks; app-code SQL strings are out of scope):
    CREATE/ALTER/DROP TABLE → create/alter/drop, TRUNCATE/CREATE
    INDEX/INSERT/UPDATE/DELETE → other; deduped, sorted.
  - `endpointsChanged` is best-effort string matching over ADDED lines
    (limits documented in a code comment): Go/Express/`fetch`/`axios`
    registration patterns plus route-file heuristics extract `/path`
    literals; touched rewrite configs (`next.config.*`, `vercel.json`,
    …) contribute their file path; a route file with no extractable
    literal falls back to its path so nothing is silently dropped.
  - `summaryMarkdown` always renders `## Files`, `## Tables`,
    `## Endpoints`, `## Risks` (placeholders when empty).
- `lib/impact.test.ts` (NEW, 13 tests): empty patch (both `{}` and
  `{ patch: "" }`), additive-only migration (`breaking=false`, tables
  listed), destructive without marker (`breaking=true`, reason null),
  destructive with marker (reason captured), bare marker rejected,
  secret per file/line (line 2, `aws-access-key`, no excerpt leaked),
  context/removed lines not flagged, four-area bucketing incl. `other`,
  patch-embedded migration SQL driving breaking + waiver, backend route
  literal extraction, rewrite-config path surfacing, four markdown
  sections, input-immutability/determinism.
- No existing file modified (new code in the two files only). Read
  `lib/diffguard.ts` and `worker/validate.ts` for the gate contracts
  before writing; no DB, no migrations, no network, no new infra.

## Verification
- `npx tsc --noEmit`: clean.
- Full suite `npm test`: **29 files, 262 tests, all pass**
  (baseline 28/249 + 13 new impact tests).

## Concerns / follow-ups
- Endpoint inference is string matching, not parsing (documented in
  `lib/impact.ts`): attribute/YAML-routed frameworks degrade to file-path
  fallbacks; route literals in non-route files are reported (noisy by
  design — better than silent for a customer-facing report).
- Tables are only read from migration SQL sources, not from SQL string
  literals embedded in app code — accepted scope cut, documented.
- Mixed override + failing migration files fail closed (`breaking=true`,
  reason `null`); the per-file nuance is visible only via the gates, not
  the report. Fine for a customer summary, but a future UI could show
  per-file safety states.
- `line: 0` fallback when the secret scanner cannot resolve a new-file
  line number (matches diffguard's `null` case); not yet observed in
  practice.
