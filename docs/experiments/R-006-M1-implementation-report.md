# R-006 M1 — Implementation Report (Versioned Identity, Projection, and Derivation)

**Date:** 2026-12-25  
**Status:** implemented under Option C authorization; pending consolidated independent conformance review  
**Components:** C1 (identity/digest/version primitives consumed), C2 (projection/derivation/freshness engine)  
**Frozen policy pins:** PD-02 `1.0.0`, PD-03 `1.0.0`, PD-04 `1.0.0`  
**Model / API calls:** none

## Implemented surface

- `lib/decision-state-model.ts`
  - Deterministic normalization (`normalizeDecisionInputs`) with NFC text normalization and canonical input digest.
  - Versioned rule registry (`R006_RULE_REGISTRY`, registry version `1.0.0`, content digest `R006_RULE_REGISTRY.registryDigest`) and frozen policy-version pin manifest (`R006_POLICY_MANIFEST_VERSIONS`).
  - PD-02 narrow allowlist projection (`PD02_DISCOVERY_ALLOWLIST`, catalog `R006-PD02-DISCOVERY-ALLOWLIST-v1`): allowlisted discovery inputs plus unclassified fields fail closed as discovery-relevant; explicit policy exclusions omit fields from discovery projection; classified consequential paths stay decision inputs, not discovery inputs.
  - Deterministic decision identity (`ruleDerivedIdentityForPath`, `deriveDecisionId`) and expected-set derivation `E = D_pinned ∪ P_derived` (`deriveExpectedDecisionSet`), including added consequential rule path derivation (`spec.rules[2]` → `dec_rule_2`).
  - Versioned dependency projections (`computeDecisionDependencyProjection`) binding path/value digest, referenced brief fields, rule IDs/versions, normalization/contract/projection versions, equivalence policy version, conflict-group predicate version; unbounded/global scope fails closed.
  - Conflict-group derivation/predicate (`deriveConflictGroups`, `evaluateConflictGroupCoherence`) with versioned coherence predicate; PD-03 v1.0.0 production conflict-group declarations remain empty.
  - PD-04 v1.0.0 no rename/move equivalence: `findSemanticEquivalenceMapping` always returns null and `assertNoRenameAuthorizationTransfer` fails closed; no prior authorization transfers.
  - Pure carry-forward recomputation helper (`recomputeCarriedForwardDecisions`): preserves a prior resolution only for the same stable identity/path while its dependency binding digest matches recomputed projection; resets changed decisions to unresolved blocking and drops removed decisions.
- `lib/decision-state-model.test.ts` — 9 tests.

## Verification

- `npx vitest run lib/decision-state-model.test.ts` — **9 passed, 0 failed**.
- `npx tsc --noEmit` — clean.
- Same inputs/versions produce identical IDs, expected set, projections, discovery digest, and conflict-group output.
- PD-02 unclassified/excluded behavior, PD-03 version failure, PD-04 fail-closed equivalence, unchanged-carry-forward vs changed-dependency reset, unbounded-scope refusal, and conflict-group incoherence all covered.

## Exit-criteria mapping

| M1 criterion | Evidence |
| --- | --- |
| Same inputs/versions produce identical IDs, E, projections, conflict groups | Determinism test; conflict-group predicate test; identity test |
| Unclassified discovery inputs fail closed; only versioned exclusions avoid re-discovery | PD-02 allowlist/exclusion test |
| Projection/version changes and rename/move equivalence fail closed | Version/dependency tests; PD-04 test; unsupported version test |
| No auth or mutation path treated as verified | Pure module only; no DB/auth/store imports; M1 tests never label authorization or state verified |

## Boundaries and limits

- No schema, migration, gate, authorization, or mutation path was added by M1.
- Fixture `digestRef` tokens remain opaque declarative bindings; production SHA-256/NFC recomputation is tested in M0/M4 production-mode tests.
- Production conflict-group declarations are empty in v1.0.0 per PD-03; predicate is versioned and ready for later approved declarations.
- No model calls, deployment, enforcement activation, existing-data migration/backfill, commits, or pushes.
