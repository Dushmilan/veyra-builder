# R-006 M2 — Implementation Report (Atomic Canonical Ledger and Representation Integrity)

**Date:** 2026-12-25  
**Status:** implemented under Option C authorization; pending consolidated independent conformance review  
**Component:** C3 (atomic decision ledger and revision binding)  
**Frozen policy pin:** PD-05 `1.0.0` (Strategy C)  
**Model / API calls:** none

## Implemented surface

- `migrations/000022_decision_ledger.sql`
  - Dedicated canonical tables: `decision_ledgers`, `decision_ledger_decisions`, `decision_ledger_conflict_groups`, bound to `customization_brief_revisions` and organizations.
  - Header persists explicit versions, policy manifest, input manifest/digest, normalized inputs/digest, discovery projection digest, discovery artifact, customer-stated evidence, derived expected set/digest, canonical ledger digest, optional stored proof evidence.
  - Append-only triggers reject UPDATE/DELETE for ledger headers, decision rows, and conflict-group records.
- `lib/db-transactions.ts` — explicit `BEGIN IMMEDIATE` transaction helper (`withImmediateTransaction`).
- `lib/decision-ledger-store.ts`
  - `saveDecisionLedger` validates versions/input manifest/discovery projection, recomputes expected set `E` from normalized inputs and pinned IDs, rejects invalid origins (`operator_confirmed`), caller resolver metadata (`resolvedBy`/`resolvedAt`), duplicate identity/path, and caller-supplied proof/verification columns. Always appends a new `ledger_version`; never persists `verified_complete`.
  - `inspectRevisionDecisionState` distinguishes canonical recorded ledger (including explicit zero-decision ledger), missing provenance (`unrecorded`), and legacy stored rows/provenance (`legacy_unverified` read-only evidence).
  - `saveBriefRevisionWithDecisionLedger` commits brief revision + canonical ledger atomically under `BEGIN IMMEDIATE`; failure rolls back both.
  - `saveCarriedForwardRevisionWithLedger` recomputes `E`/dependency projections, never copies rows by path alone, never carries authorization events, refuses legacy/no-ledger sources with `R005_STATE_UNRECORDED`, and commits revision + ledger atomically.
  - `buildDecisionStateDocumentFromLedger` / `evaluateCanonicalLedger` adapt canonical evidence to the M4 verifier without creating a second mutable representation.
- `lib/decision-ledger-store.test.ts` — 7 tests.

## Verification

- `npx vitest run lib/decision-ledger-store.test.ts` — **7 passed, 0 failed**.
- Failure injection at revision insert, before ledger decision rows, before commit, and carry-forward commit rolls back all revision/ledger rows; no clear-looking latest revision remains.
- Append-only updates/deletes abort; new ledger versions append deterministically.
- Missing provenance vs explicit empty ledger vs verified-empty `E` are distinct; explicit empty ledger with non-empty `E` refuses `R005_LEDGER_INCOMPLETE`.
- Legacy `spec_decisions`/`provenance_json` rows remain unchanged and unverified; adding canonical evidence does not rewrite legacy columns.
- Carry-forward preserves only unchanged identity/path/dependency resolutions, resets changed decisions to unresolved blocking, and leaves fresh authorization required (no authorization copy).

## Exit-criteria mapping

| M2 criterion | Evidence |
| --- | --- |
| Failure injection across revision/ledger/carry-forward writes never yields a clear-looking latest revision | Atomic rollback tests across all three boundaries |
| Missing provenance, explicit empty ledger, verified-empty E distinguishable | Inspection/evaluation test |
| Legacy rows remain unverified evidence | Legacy preservation test; `legacy_unverified` inspection |

## Boundaries and limits

- Existing production setup actions still write legacy evidence until activation/integration authorization; canonical writes are used by the new store/APIs and tests. Legacy material is never reported as verified.
- No migration/backfill of existing data, no deployment, no enforcement activation, no commits/pushes, no model calls.
- `stored_verification_proof` is never written by canonical APIs; verification recomputation remains M4's responsibility.
