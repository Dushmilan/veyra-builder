# R-006 M4 — Implementation Report (Verifier, Reason Precedence, and Fixture Conformance)

**Date:** 2026-12-25  
**Status:** implemented under Option C authorization; pending consolidated independent conformance review  
**Component:** C5 (decision-state verifier and reason engine)  
**Frozen policy pins:** PD-02/03/04 `1.0.0`  
**Model / API calls:** none

## Implemented surface

- `lib/decision-state-verifier.ts`
  - Pure recomputation from frozen input manifest, normalized inputs, pinned discovery evidence, ledger representations/rows, and authorization events. Stored flags/proofs/counts/digest claims are checked as evidence, never authority.
  - Explicit version/schema validation fails closed with `R005_SCHEMA_UNSUPPORTED`; unrecorded ledger returns state `unrecorded` with `R005_STATE_UNRECORDED`; admitted only when all predicates pass for `verified_complete`.
  - Full predicate coverage: input drift/TOCTOU checkpoint comparison, discovery artifact presence/schema/binding, expected set `E = D_pinned ∪ P_derived`, duplicate/extra identity, representation agreement, original/evidence validation including `operator_confirmed` invalidity and platform-default allowlist, stored blocking flag consistency, expected-set proof agreement, dependency freshness, conflict-group coherence, exact-binding authorization validation and effective grant recomputation (revocation/supersession/expiry/group coverage), stored proof mismatch.
  - Reason classes emitted in R-005 precedence order with `primaryReason = first`, structured safe diagnostics (`reasonClass`, `code`, affected decision IDs/paths, no secrets/brief prose/raw artifacts).
  - Production mode enforces real RFC 8785/NFC/SHA-256 `sha256:<64 lower hex>` digests. Fixture mode uses an explicit opaque `digestRef` baseline adapter solely for declarative R-005 fixtures; production digest proof is separate in M0/M1/M2/M3/M4 tests.
- `lib/r005-fixture-runner.ts` — minimal RFC 6902 patch processor and fixture conformance runner.
- `lib/decision-state-verifier.test.ts` — 1 conformance test executing all 45 fixture cases.
- `lib/decision-state-clauses.test.ts` — 6 clause tests covering clauses without direct fixture references: CANON-1, CANON-2, ID-1, COMP-6, FRESH-4, REASON-2, TRUST-1, TRUST-2, TRUST-3 (plus cross-suite PERSIST-5/ENFORCE-1/ENFORCE-2/ENFORCE-3 barrier coverage in M5 tests).

## Verification

- `npx vitest run lib/decision-state-verifier.test.ts` — **1 passed, 0 failed**; **45/45** R-005 fixture cases match expected verdict/state/admitted/primary reason and include all required reason classes.
- `npx vitest run lib/decision-state-clauses.test.ts` — **6 passed, 0 failed**.
- Production-mode positive canonical document admitted with real digests; opaque digestRef rejected in production mode; missing decision identity fails `R005_LEDGER_INTEGRITY`; unbounded scope fails closed; reason class ordering/structured diagnostics asserted.

## Exit-criteria mapping

| M4 criterion | Evidence |
| --- | --- |
| Verifier ignores stored flags/proofs as authority and recomputes from frozen inputs/evidence/events | Verifier implementation + TRUST clause tests + fixture integrity cases |
| All 45 R-005 fixture cases return expected verdict/state/primary and required reason classes | Fixture conformance test 45/45 |
| Added tests cover all 12 clauses without direct fixture references and remaining atom gaps | Clause suite + M5 entry-point clause coverage; PERSIST-5/ENFORCE-1/2/3 in `lib/admission-entry-points.test.ts` |
| Reason classes API-stable with safe structured diagnostics | `R005_REASON_ORDER`, diagnostics schema, REASON-2 test, secret-free outputs in M6 backlog |

## Boundaries and limits

- Fixture `digestRef` tokens remain opaque symbolic bindings; fixture-mode results do not prove canonicalization on their own.
- Verifier makes no new discovery-completeness claim and no downstream execution fidelity claim.
- No model calls, production deployment, activation, commits/pushes, or fixture/contract edits.

## Review follow-up (2026-12-25)

- Consolidated author-side review restricted the production verifier default permitted authorizer roles to organization `owner`; synthetic `operator` role remains fixture-mode-only for synthetic documents. Added a production role-boundary clause test (clause suite now 7 tests; fixture conformance remains 45/45). See `docs/experiments/R-006-consolidated-implementation-review.md`.
