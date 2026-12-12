# Task 4.1 review — structured spec storage

- Reviewer: task reviewer (no code changed)
- Commit reviewed: `83f1fc8` on master (BASE `cd061a8`..HEAD per review package; plus `7682012` docs-only report commit)
- Files: `migrations/000007_specs.sql`, `lib/specs.ts`, `app/api/specs/route.ts`, `lib/specs.test.ts`
- Verification: `npx tsc --noEmit` clean; `npx vitest run lib/specs.test.ts` → 8/8 pass (full 231-test suite claim not re-run)

## Verdict

- SPEC: ✅ (all brief requirements delivered with exact behavior)
- QUALITY: approved with minor findings (no blocking issues; nothing needs rework before 3.x builds on it)

## Spec compliance (brief item by item)

| Requirement | Result |
|---|---|
| Migration creating org-scoped table | ✅ `migrations/000007_specs.sql:7-17` — `change_specs` with `organization_id NOT NULL`, nullable `environment_id`, `title`, `payload_json` default `'{}'`, `status` default `'draft'`, `created_by`, timestamps; indexes on `(organization_id, status)` and `(organization_id, environment_id)` |
| `lib/specs.ts` with createSpec/getSpec/listSpecsByOrg/updateSpecStatus | ✅ all four present (`lib/specs.ts:160,194,213,251`) |
| Org scoping fail-closed | ✅ `orgIdFor` (`lib/specs.ts:84-91`) throws on unknown org; create/list resolve org server-side from slug, never from client ids |
| Env validated against org | ✅ `assertEnvBelongsToOrg` (`lib/specs.ts:94-102`) checks `preview_environments.id AND organization_id`; enforced on both create (`:165-170`) and list-filter (`:221-226`) paths |
| Transition machine draft→submitted→approved\|rejected, approved→superseded, rejected→draft, terminal superseded | ✅ exact — `TRANSITIONS` (`lib/specs.ts:23-29`); illegal moves throw `illegal spec transition A -> B` (`:260-262`), unknown id/status fail closed (`:252-259`) |
| Minimal route transport, no UI | ✅ `app/api/specs/route.ts` POST→201 / GET→200 / PATCH→200/404/409 only; no UI files in diff |
| 8 tests (org/env scoping, transitions, unknown-org/input failure) | ✅ `lib/specs.test.ts` — 8 tests, all real assertions (see test hygiene below) |
| Parameterized SQL | ✅ every query uses `?` placeholders; no string interpolation into SQL anywhere |
| Isolated-DB tests | ✅ tmpdir `BUILDER_DB_PATH`/`BUILDER_DATA_DIR` + `runMigrations`, same pattern as other task suites (`lib/specs.test.ts:15-28`) |
| Global constraints | ✅ localhost-only trust-boundary comment mirrors feedback route (`route.ts:73-77`); commit on master unpushed; no baseline migration touched (stat shows 4 new files only); modular monolith (`lib/` + route, no worker changes); agent pin untouched |

## Findings

### Important

1. **`getSpec` / `updateSpecStatus` / PATCH are id-scoped, not org-scoped** — `lib/specs.ts:194-200`, `lib/specs.ts:251-274`, `app/api/specs/route.ts:114-140`. Anyone holding a numeric id can read or transition any org's spec without supplying that org's slug. LIST is correctly org-mandatory (GET requires `slug`, `route.ts:81-83` — stricter than the feedback route), but PATCH takes `{id, status}` with no `slug` and no ownership check. **Downgraded from Critical because** this exactly mirrors the established `feedback` precedent (`getFeedback(id)` in `lib/feedback.ts:236`, id-only PATCH in `app/api/feedback/route.ts:94-112`) and the documented localhost single-operator trust boundary (`route.ts:73-77`) makes id enumeration a non-threat today. Still: if this server ever binds beyond loopback, both PATCH paths need a `slug` + ownership check. Suggested follow-up for 3.x, not a rework blocker.

### Minor

2. **`canTransitionSpec` throws `TypeError` (not a domain error) on corrupt `from`** — `lib/specs.ts:36-38`: `TRANSITIONS[from].includes` when `from` is an arbitrary string. `updateSpecStatus` is safe (guards via `isSpecStatus(current.status)` at `:257-259`), but the exported helper is a footgun for future callers. Consider `return (TRANSITIONS[from] ?? []).includes(to)`.
3. **Route error mapping is regex-on-message fragile** — `route.ts:66`, `route.ts:107`, `route.ts:135`. Works today (lib messages are stable and tests pin the key ones), but a lib message rewording silently changes HTTP codes. Typed errors or error codes would be more robust. Acceptable for minimal transport; note for 3.x.
4. **Cap-overflow paths untested** — `SPEC_LIMITS` (`lib/specs.ts:75-81`) enforcement (title >500, createdBy >100, payload >100k, >200 items, >2000 chars/item) has zero test coverage; `lib/specs.test.ts:138-143` exercises the parser's happy path and key-stripping only. A regression that drops a cap would go green. Recommend one boundary test per cap.
5. **No route-level tests** — unlike `feedback` (`app/api/feedback/route.test.ts`), the specs route's status codes (201/400/404/409 mapping) are untested; only lib behavior is pinned. The 404-vs-400 split for unknown org (route pre-check) vs unknown env (lib throw) is exactly the kind of mapping that deserves a test.
6. **`beforeEach` migrates but never cleans tables** — `lib/specs.test.ts:26-28`. Safe today (every test seeds fresh unique slugs and asserts within-org), but row accumulation across tests makes `toHaveLength` assertions order/fragile. A `DELETE FROM change_specs` (or per-test unique assertions) would harden it.
7. **`updated_at` only advances on status change** — acknowledged in the task report; no other mutation path exists yet, so no staleness today. Keep the report's recommendation: route all future mutations through timestamp-bumping helpers.
8. **Unrelated dirty working tree** — `M lib/diffguard.ts` is modified in the checkout but is not part of this task's commits (`git log --stat` confirms `83f1fc8` = 4 new files only). Not a finding against 4.1; flagging so it isn't attributed to this task.

## Test hygiene

- The 8 tests are real, not tautological: scoping tests assert cross-org invisibility (`test.ts:64-70`) and foreign-env rejection on both write and list paths (`:80-83`); transition tests assert exact illegal-move messages plus state-unchanged-after-rejection (`:104-105`); fail-closed tests cover all lib entry points (`:118-123`); malformed-input tests assert zero writes happened (`:135`).
- Would they catch a scoping regression? Yes for list/create (alpha-vs-beta, foreign env id). No for `getSpec`/PATCH-by-id — but those are unscoped by design (see Important finding 1), so there is nothing to regress against until org-scoped reads are specified.
- Gap: cap and route-code paths (findings 4–5) are the untested surface where a regression would slip through green.
