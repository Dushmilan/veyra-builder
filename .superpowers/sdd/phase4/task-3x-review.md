# Task 3.x review — customer UI (roles, onboarding, request, progress)

- Diff under review: `e1afa4a..be1bc97` (commit `be1bc97`; the report's `0ffe476` hash is stale and ignored per instructions).
- Reviewer method: read the report + full review-package diff, verified forbidden-file/migration claims via `git diff --name-only`, spot-checked `lib/specs.ts` for the `updated_at` claim.

## SPEC verdict: ✅

Every numbered deliverable is present and behaves as specified:

1. **Role model** (`lib/roles.ts`): owner-vs-customer, `parseRole` fail-closed to customer, `roleFromRequest` (body-field-then-`x-veyra-role` header), `requiresOwner` with `draft→submitted` as the single customer transition, `assertRoleForTransition`. No billing/teams/invitations. Enforced at PATCH in `app/api/specs/route.ts` (customer non-submit → 403 `owner required`, illegal moves stay 409, unknown statuses 400, unknown ids 404). No migration (request-scoped claims, no column needed) — confirmed via git namelist. Within the localhost trust boundary this reuses the same loopback-reachability=auth convention as the feedback route, which is proportionate given no sessions/cookies exist anywhere in the tree.
2. **Onboarding** (`app/onboarding/page.tsx` + `lookup.ts`): slug entry; known → redirect to `/orgs/[slug]`; unknown/blank → friendly error, never a throw (pure `resolveOnboardingSlug` unit-tested for known/unknown/blank).
3. **Request page** (`app/orgs/[slug]/request/`): title+description required + area selector (`request-input.ts`, tested), creation via existing POST transport as `createdBy: "customer"`, success view shows spec id + draft status + progress link. Unknown org → friendly note.
4. **Progress pages** (`app/orgs/[slug]/specs/page.tsx`, `[id]/page.tsx`, `spec-links.ts`): slug-scoped list via `listSpecsByOrg` with status chips; detail with created/updated timestamps + legal next transitions + payload detail, preview link `http://org-<slug>.localhost:4000`, feedback endpoint reference (`POST .../__veyra/feedback`). Detail verifies `organization_id` vs slug (`[id]/page.tsx:779`, action guard `:761`) with a friendly "not in this organization" note. All new queries slug-scoped.
- Plus: route-level tests for `app/api/specs` delivered (the deferred 4.1 minor): invalid-transition 409, unknown-status 400, unknown-id 404, slug-scoping, role-403 — all present in `app/api/specs/route.test.ts`.
- Server components by default; the single client island (`request/form.tsx`) is justified (field state + POST + success flow).
- `updated_at` labeling honest: detail labels it "Last status change" (`[id]/page.tsx:825`); spot-checked `lib/specs.ts:267` — `updated_at` is only written in `updateSpecStatus`, so the label is accurate.
- Forbidden files untouched — verified via `git diff --name-only e1afa4a..be1bc97` (no `lib/impact*`, `lib/diffguard.ts`, `worker/validate.ts`, no migration files).

## QUALITY verdict: approved

No scope creep (nav/dashboard links are discoverability-only), no security regression within the localhost trust boundary (fail-closed default, customer role stamped server-side in the detail action), tests meaningful (isolated-DB route suite + pure-unit suites), no dead code of consequence.

Note on parked item: the known 4.1-1 lib-layer issue (id-scoped `getSpec`/PATCH with no slug) remains PARKED per instructions — the customer UI adds the org check on top (detail page + server action), and this is explicitly not re-flagged as a new finding.

## Findings

### Minor

- **Minor** — `app/orgs/[slug]/specs/page.tsx:973`: list column header says "Updated" while the detail page honestly labels the same column "Last status change". Given `updated_at` is status-change-only (confirmed `lib/specs.ts:267`), the list header is not wrong but is less precise; consider renaming to "Status change" for consistency.
- **Minor** — `app/orgs/[slug]/request/form.tsx:497`: success view hardcodes `status: "draft"` instead of reading the server-returned `spec.status`. Harmless today (POST always creates drafts, and the route test asserts it at `route.test.ts:93`), but the display assumes the transport contract rather than reflecting it.
- **Minor** — `app/orgs/[slug]/request/form.tsx:489`: form POSTs a redundant `role: "customer"` field that POST ignores (roles are only enforced on PATCH). Harmless, but a future reader may think POST enforces roles; a one-line comment would prevent confusion.

Counts: Critical 0, Important 0, Minor 3.

## ⚠️ Could not verify from the diff

- ⚠️ Did not re-run the suite: the report's "34 files / 282 tests green" and "`npx tsc --noEmit` clean" claims are taken on trust (new suites reviewed for meaningfulness, not executed).
- ⚠️ Did not exercise the running UI: onboarding redirect, request POST→success flow, preview-URL reachability (`BUILDER_PROXY_PORT` fallback), and the detail "Submit for review" server action were reviewed statically, not clicked through.
- ⚠️ Pre-existing dirty `.superpowers/sdd/phase4/progress.md` (noted in `git status`) provenance not investigated; assumed unrelated as the report states.
