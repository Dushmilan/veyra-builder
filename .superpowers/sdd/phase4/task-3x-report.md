# Task 3.x report — customer UI (roles, onboarding, request, progress)

- Status: DONE
- Commit: `0ffe476` on master (not pushed, per instructions)
- BASE: `18fec14`; tree otherwise clean apart from pre-existing dirty
  `.superpowers/sdd/phase4/progress.md` (not mine, left uncommitted)

## What was built

| File | Change |
|---|---|
| `lib/roles.ts` (new) | Minimal owner-vs-customer model + enforcement (`parseRole` fail-closed to customer, `roleFromRequest` body-field-then-`x-veyra-role`-header, `requiresOwner` with `draft→submitted` as the single customer transition, `assertRoleForTransition`). Role model documented in a code comment; billing/teams/invitations explicit non-goals. No migration — roles are request-scoped claims, no column needed. |
| `app/api/specs/route.ts` | PATCH now enforces roles: customer non-submit transitions → 403 (`owner required`), illegal moves stay 409, unknown statuses 400, unknown ids 404. GET/POST unchanged (org scoping is the enforcement there). Doc comment extended. |
| `app/onboarding/page.tsx` + `app/onboarding/lookup.ts` (new) | Slug entry; known slug redirects to `/orgs/[slug]`; unknown/blank re-renders a friendly error, never a stack trace. Server components only. |
| `app/orgs/[slug]/request/page.tsx` + `form.tsx` + `request-input.ts` (new) | Title + description (required) + area selector; client pre-flight validation; creation via the existing POST /api/specs transport as `createdBy: "customer"`; success shows spec id + status draft with a progress link. Unknown org → friendly note. |
| `app/orgs/[slug]/specs/page.tsx` + `app/orgs/[slug]/specs/[id]/page.tsx` + `app/orgs/[slug]/specs/spec-links.ts` (new) | Progress list via `listSpecsByOrg` (slug-scoped) with status chips; detail with status history (created/updated + legal next transitions), payload detail, customer "Submit for review" server action (role stamped server-side), live preview link at `http://org-<slug>.localhost:4000` and the in-preview `POST .../__veyra/feedback` endpoint. Detail verifies `organization_id` matches the slug (friendly "not in this organization" otherwise). |
| `app/layout.tsx`, `app/orgs/[slug]/page.tsx` | Nav + dashboard links to the customer journey (discoverability only). |
| Tests (new) | `lib/roles.test.ts` (4), `app/api/specs/route.test.ts` (6: POST/GET/PATCH incl. invalid-transition 409, unknown-status 400, unknown-id 404, slug scoping, customer-approve 403 / owner-approve 200 — closes the deferred 4.1 minor), `app/onboarding/lookup.test.ts` (3), `app/orgs/[slug]/request/request-input.test.ts` (4), `app/orgs/[slug]/specs/spec-links.test.ts` (3). |

## Test summary

- New suites: 20/20 pass.
- Full suite: **34 files / 282 tests green** (`npm test`); `npx tsc --noEmit` clean.
- No migrations; no changes to preview/publish/validate paths; existing orgs untouched.

## Design decisions

- Roles reuse the localhost trust-boundary convention (loopback reachability = auth, same as the feedback route) — no sessions/cookies exist anywhere in the tree, so a self-declared claim defaulting to least privilege is the proportionate enforcement.
- Request creation goes through the real HTTP transport (client `fetch` to POST /api/specs), not a direct `createSpec` call, per the brief.
- `updated_at` remains status-change-only (4.1 report note) — the detail page labels it "Last status change" so the timestamp is never misread.

## Concerns / deferred

- Review finding 4.1-1 (id-scoped `getSpec`/PATCH with no slug) still stands at the lib/API layer; the customer UI adds the org check on top (detail page), but a future network-exposed Builder should add slug+ownership to PATCH itself.
- Review minors 4.1-2/3/4/6 (canTransitionSpec footgun, regex-on-message mapping, cap tests, table cleanup in specs.test.ts) untouched — out of scope.
- Customer "Submit for review" lives on the detail page only, not the list; approve/reject remain operator-dashboard-only by design.
