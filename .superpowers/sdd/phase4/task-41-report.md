# Task 4.1 report — structured spec storage for VEYRA Builder

- Status: DONE
- Commit: `83f1fc8` on master (not pushed, per instructions)
- Branch: master, tree clean apart from this commit

## What was built

| File | Change |
|---|---|
| `migrations/000007_specs.sql` | New `change_specs` table: `organization_id` FK (NOT NULL), `environment_id` FK (nullable), `title`, `payload_json` (default `'{}'`), `status` (default `'draft'`), `created_by`, `created_at`/`updated_at`. Indexes on `(organization_id, status)` and `(organization_id, environment_id)`. No CHECK on status — app-level enforcement, same convention as `feedback_items.status`. |
| `lib/specs.ts` | `createSpec` (org resolved server-side from slug, fail-closed on unknown org; env id verified to belong to the org; title/payload/createdBy caps), `getSpec` (null on unknown), `listSpecsByOrg(slug, {environmentId?, status?})` (org required, fail-closed), `updateSpecStatus` (draft→submitted→approved\|rejected, approved→superseded, rejected→draft, superseded terminal). All SQL parameterized. `parseSpecPayload`/`readSpecPayload` helpers. |
| `app/api/specs/route.ts` | Minimal transport mirroring `app/api/feedback/route.ts`: POST→201, GET (slug required, status/environmentId filters)→200, PATCH→200/404/409. Same localhost trust-boundary note. No UI. |
| `lib/specs.test.ts` | 8 tests, isolated sqlite (tmpdir `BUILDER_DB_PATH`/`BUILDER_DATA_DIR`, `runMigrations` in `beforeEach`). |

## Test summary

- New suite: 8/8 pass (create/get payload round-trip, org-A-vs-B scoping, env scoping + foreign-env rejection, happy-path machine, illegal-transition rejection incl. terminal state, unknown-org fail-closed on all entry points, malformed-input rejection, payload parser caps).
- Full suite: **27 files / 231 tests green** (baseline was 26/223); `npx tsc --noEmit` clean.
- Migration verified applied via the suite's `runMigrations` path (tmp DB); forward-only, `IF NOT EXISTS` throughout, so existing orgs/baselines are untouched.

## Design decisions

- Table named `change_specs` (matches descriptive existing names like `feedback_items`); module `lib/specs.ts` follows the `lib/feedback.ts` precedent (lib over worker — provision/validate are worker-side flows, specs are a domain store like feedback).
- `environment_id` nullable per requirements, but always validated against the org when supplied.
- GET requires `slug` (no cross-org listing), stricter than the feedback route's optional filter — deliberate, per the org-scoping requirement.

## Concerns

- None blocking. Minor: `change_specs.updated_at` is only refreshed on status change (no other mutation path exists yet); 3.x should route all mutations through `updateSpecStatus`/future edit helpers so the timestamp stays meaningful.
