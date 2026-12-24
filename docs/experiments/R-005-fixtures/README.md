# R-005 Declarative Conformance Fixtures

**Status:** declarative specification artifacts only — no executable validator, no production-path mocking  
**Base state:** `base.json`  
**Cases and expected verdicts:** `cases.json`  
**Companion contract:** `../R-005-verification-contract.md`  
**Companion matrix:** `../R-005-conformance-matrix.json`

These fixtures describe decision states required by the R-005 contract. They are synthetic and are **not** evidence of operator authorization, discovery completeness, production carry-forward behavior, or execution fidelity.

---

## Boundaries

1. **Not executable in R-005.** No validator is implemented and no production code was changed. This folder defines states, RFC 6902 patch mutations, expected verdicts, and reason classes for future conformance implementation.
2. **`digestRef` tokens are opaque.** Fixture values such as `digestRef:dep-currency` exercise binding comparisons and mismatch semantics only. They do not prove RFC 8785 canonicalization, Unicode NFC normalization, or SHA-256 recomputation; a future implementation must prove those separately.
3. **Synthetic actors/events are non-evidence.** `human-synthetic-1` and all events are fixture data. They do not establish operator authorization or satisfy any real permission model.
4. **R-004 production carry-forward remains `not_evaluated`.** Positive fixture states do not claim that `saveBlueprintAction` or `saveSetupAction` execute faithfully in production; R-004's action attempts failed with `Invariant: static generation store missing in revalidatePath(...)` and remain unevaluated.
5. **Contract policy is locked, not optional.** Path/value dependency binding, fail-closed discovery-input classification, and separate authorization events are fixed by the contract; fixtures do not retain the rejected whole-artifact binding alternative.

---

## Base state (`base.json`)

`base.json` is one synthetic, fully conformance-positive state expected to verify as `verified_complete`:

- Four expected decisions (`dec_currency`, `dec_rule_update`, `dec_rule_delete`, `dec_timezone`) with one conflict group `delivered_order_rule_semantics`.
- Currency is `inferred` with a resolution and exact-binding human grant event; rule-update/rule-delete form a conflict group with a coherent group resolution and one group grant event; timezone is `customer_stated` non-blocking with pinned-artifact evidence reference `quote:business-description:utc`.
- Row ledger `ledger.decisions` and snapshot representation `ledger.snapshot` agree on decisions, blocking counts, conflict-group resolution, and expected-set digest.
- Discovery artifact is present, valid for schema 2, and bound to the discovery input projection digest; the versioned exclusion policy explicitly excludes `blueprint.spec.app.tagline`.
- `admission.checkpoint` starts `null` so a successful first verification issues the checkpoint. The TOCTOU fixture adds a matching checkpoint and then mutates inputs/manifest.

---

## Case file format (`cases.json`)

Each entry under `cases` contains:

| Field | Meaning |
|---|---|
| `id` | Stable fixture identifier referenced by `../R-005-conformance-matrix.json` |
| `source` | `R-004` when reclassifying an R-004 scenario, `R-005-added` for added adversarial/control cases |
| `r004ScenarioIds` | Present when the fixture covers one or more R-004 scenario IDs |
| `description` | Synthetic state change under test |
| `clauses` | Contract clause IDs exercised (plus `FIXTURE-NOTE` where a fixture-only oracle assumption such as derived decision injection is stated) |
| `patch` | RFC 6902 JSON Patch operation array applied to a deep clone of `base.json` |
| `expected` | `verdict` (`admit` or `refuse`), `state` (`verified_complete`, `invalid`, or `unrecorded`), `admitted` boolean, `primaryReason`, `requiredReasonClasses`, optional notes |

### Applying patches

Apply `patch` sequentially to a deep clone of `base.json` using RFC 6902 operations (`replace`, `add`, `remove`, `copy` appear in these fixtures). The resulting document is the declared state to evaluate. R-005 validation applied every patch with a subset RFC 6902 processor and checked that all paths resolve; 45/45 patches applied successfully.

### Expected reason semantics

- `primaryReason` is the first detected reason in contract precedence order.
- `requiredReasonClasses[0]` always equals `primaryReason` for refusals.
- `requiredReasonClasses` lists the reason classes directly required by the fixture mutation. A conforming verifier may also report lower-precedence consequences (for example, a malformed or missing grant can also leave a blocking decision unauthorized), while the primary class remains fixed by precedence.
- Positive cases have `verdict: "admit"`, `state: "verified_complete"`, `primaryReason: null`, and empty `requiredReasonClasses`.

---

## Coverage summary

- **Fixture cases:** 45 (3 admit, 42 refuse)
- **R-004 scenarios mapped:** 23/23, using 18 R-004-specific fixture cases plus the shared positive conformance fixture for both production carry-forward scenarios (19 unique fixture references total); production entries keep `evidenceStatus: "not_evaluated"` and make no production claim
- **Added R-005 scenarios:** 27 (positive controls plus schema, discovery, identity, representation integrity, completeness, conflict-group, dependency, authorization, TOCTOU, and post-authorization content-edit cases)
- **Contract clauses referenced:** 48 identifiers including `FIXTURE-NOTE`

Notable fixture resolutions of R-004 ambiguities:

| R-004 scenario | R-005 fixture expectation |
|---|---|
| `control_resolved_all` / repro | Refuse: legacy `operator_confirmed` origins without separate authorization events are not conforming authorization |
| `semantic_brief_only_change` | Refuse `R005_DISCOVERY_STALE`: discovery input projection changed; fail-closed re-discovery required |
| `semantic_unrelated_blueprint_tagline` | Admit: field explicitly classified non-consequential by policy; discovery/dependency projections unchanged |
| `cross_revision_copied_resolved_ledger` / relevant currency change | Refuse `R005_DEPENDENCY_STALE`: recomputed dependency binding differs from stored resolution binding |
| `semantic_added_consequential_path` | Refuse `R005_LEDGER_INCOMPLETE`: rule-derived decision enters recomputed `E` and is absent from ledger |
| `snapshot_resolved_rows_blockers` | Refuse `R005_LEDGER_INTEGRITY`: old gate refusal was incidental stored-blocker rejection, not drift detection |
| Production carry-forward actions | No production evidence; positive fixture describes required conformant target state only |

---

## Regeneration

The fixtures and matrix were generated deterministically from the declared synthetic state and validated for unique IDs, known clause names, reason precedence, and RFC 6902 applicability. Regenerating them is not required for R-005; any later apparatus implementation should use them as conformance expectations while separately adding executable digest/projection recomputation tests.
