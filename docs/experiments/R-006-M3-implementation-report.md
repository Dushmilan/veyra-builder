# R-006 M3 — Implementation Report (Authenticated Operator Authorization and Immutable Events)

**Date:** 2026-12-25  
**Status:** implemented under Option C authorization; pending consolidated independent conformance review  
**Component:** C4 (authenticated operator authorization and event store), consuming C1  
**Frozen policy pin:** PD-01 `1.0.0` (S1 local credentials/sessions; single organization-owner authorizer)  
**Model / API calls:** none

## Implemented surface

- `migrations/000023_operator_auth_and_authorization.sql`
  - `operator_users` (argon2id password hashes), `organization_memberships` (roles/permissions/revocation), `operator_sessions` (hashed token, channel ref, expiry/revocation), `authorization_events` with append-only UPDATE/DELETE triggers.
- `lib/operator-auth.ts`
  - Local registration with `argon2id`; `authenticateOperator` verifies password/membership/org, issues random session token (stored hashed only) and channel ref with expiry.
  - `verifyOperatorSession` returns a branded `VerifiedPrincipalContext` only for active unrevoked unexpired session, active membership, enabled user.
  - Session revocation, membership role change/revocation, user disable; `listOperatorPrincipals` for effective authorization recomputation.
  - Only role `owner` with permission `decision:authorize` may record authorization events; self-declared role/header strings and caller actor fields cannot authenticate.
- `lib/decision-authorization.ts`
  - `recordAuthorizationEventForSession` derives actor principal/role/permission/channel/timestamp server-side from the verified session; rejects caller-supplied `actor`, `principalId`, role/permission/kind, `channelRef`, `timestamp`, `authenticated`, `resolvedBy`, `resolvedAt`.
  - Events bind covered decision IDs + exact resolution content, dependency binding, question presentation, and evidence presented digest arrays (strict `sha256:<64 lower hex>` for real storage), conflict group/digest, prior/target references, expiry.
  - Revoke/supersede require existing same-org target event and non-preceding timestamps; replay duplicate event ID rejected; events immutable append-only.
  - `listAuthorizationEvents`, `authorizationEventsToDocument`, `buildAuthorizationDocumentForOrg` project stored events/principals into R-005 shape.
  - Pure `evaluateEffectiveAuthorization` with test principal provider covers grant/revoke/supersession/expiry/wrong org/wrong role/wrong kind/replay/content change/group coverage.
- `lib/operator-auth.test.ts` — 5 tests.

## Verification

- `npx vitest run lib/operator-auth.test.ts` — **5 passed, 0 failed**.
- Argon2id hash verification, wrong password rejection, session expiry/revocation, disabled-user/session denial, viewer non-authorizer rejection tested.
- Caller-supplied actor/timestamp/resolvedBy rejected; wrong-org event rejected; invalid digest rejected; duplicate event ID replay rejected; append-only UPDATE/DELETE abort tested.
- Canonical ledger grant → admit; revocation → `R005_AUTHORIZATION_REQUIRED`; supersede → replacement effective grant; expiry → required; content edit → binding invalid; partial group coverage → required for uncovered member; full group coverage → admit.
- Pure evaluator covers wrong org/role/kind, replay, expiry, revocation, supersession, content change, and single-vs-group coverage.

## Exit-criteria mapping

| M3 criterion | Evidence |
| --- | --- |
| No caller-supplied actor/role/timestamp can authorize | Server-derived event metadata + rejection tests |
| Grant/revoke/supersede immutable, org/decision scoped, permission-checked, exact-binding | Migration triggers + store + effective grant tests |
| Effective grant evaluation covers revocation/supersession/expiry/wrong org/role/kind/replay/content change/group coverage | Canonical ledger tests + pure evaluator test |

## Boundaries and limits

- No HTTP cookie/session route or UI was added; server-side auth/session API is implemented and tested.
- Fixture principals/events remain synthetic declarative data, not operator authorization evidence.
- No production deployment, activation, commits/pushes, or model calls.

## Review follow-up (2026-12-25)

- Consolidated author-side review fixed the pure effective-grant evaluator default permitted roles to owner-only; synthetic `operator` role is allowed only when explicitly enabled for synthetic fixtures. See `docs/experiments/R-006-consolidated-implementation-review.md`.
