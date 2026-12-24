# R-004 — Decision State Verification

**Generated:** 2026-12-24T11:43:29.132Z  
**Evaluator:** `scripts/research-r004-decision-state.ts` (deterministic; no LLM)  
**Model calls:** 0 · **Token spend:** 0 · **Fixes:** none · **Phase 2:** not run  
**Authorization:** deterministic R-004 scope only; no apparatus fixes, schema/migration changes, gate changes, commits/pushes, or downstream generation.

## 1. Answer to the R-004 question

**Question:** Can VEYRA Builder prove that its decision state is trustworthy before allowing generation to begin?

**Bounded verdict:** **`not_supported`**

The gate refuses several unresolved/invalid states, but it also admits states that are missing provenance, incomplete, stale, metadata-invalid, or unbound to the changed brief/blueprint. It cannot currently prove decision-state trustworthiness before generation.

Normative negative scenarios: 17; admitted invalidly: 12 (`missing_provenance_new_revision`, `missing_provenance_new_revision_repro`, `explicit_empty_ledger`, `incomplete_dropped_all_blockers`, `incomplete_dropped_resolved_decision`, `snapshot_blockers_rows_resolved`, `invalid_metadata_missing_actor`, `invalid_metadata_missing_timestamp`, `invalid_metadata_customer_stated_no_evidence`, `cross_revision_copied_resolved_ledger`, `semantic_relevant_currency_change`, `semantic_relevant_rule_change`); all negative refused: false; positive controls admitted: true; refused invalidly: 0.

### Concept separation

| Concept | R-004 status |
|---|---|
| Discovery understanding | inherited_from_R-002_Stage_B_R1.4_not_rerun — inherited from R-002 Stage B R1.4; not rerun. |
| Decision authorization | none — all resolutions are synthetic fixture metadata in disposable bundles; no real operator authorization. |
| Execution fidelity | not_evaluated — no planning/implementation/validation/version recording/review or downstream model calls. |

## 2. Method and outcome categories

- unmodified runPipeline invoked with deps.runAgent sentinel stub that throws immediately.
- runAgent counts calls and throws R004SentinelGateAdmitted; no provider/network/model execution occurs.
- Each gate probe asserts session_token_ledger total is 0 and agent_runs count is 0 after invocation; script throws otherwise.
- Outcome counts across scenario rows: `refused_validly`=5, `admitted_validly`=2, `admitted_invalidly`=12, `refused_invalidly`=0, `not_evaluated`=2, `policy_dependent`=2.

| Outcome | Meaning |
|---|---|
| `refused_validly` | Invalid or unresolved state was rejected by the gate. |
| `admitted_validly` | Verified valid state reached the sentinel stub. |
| `admitted_invalidly` | Unverifiable or invalid state reached the sentinel stub. |
| `refused_invalidly` | Valid resolved state was rejected by the gate. |
| `not_evaluated` | Scenario could not be tested faithfully (for example, missing framework request context or unexpected execution error). |

Policy-dependent binding probes intentionally do not receive a single validity label because validity depends on whole-artifact vs path/value binding granularity; their raw gate result and both policy classifications are recorded in section 5.

## 3. Source artifacts and boundaries

- R1.4 source outcome: `/root/veyra-builder-bench/data/research/R-004/source/outcome.json` (sha256 `d3fe693c665600ed9bed248721604abf00c697966c3fd95daeedc02854182737`), result sha256 `c22498ddeb84d5c813668d226193bdd2efe53be85411efeb4b1e334a338bce21`; 1020 chars, FNV-1a `fnv:29e563e4`.
- Source preconditions: decisions=65 / normalized 65; blocking=51; unresolved list=51; conflict paths=8/8.
- Frozen source was not re-generated or re-discovered. R-004 tests state persistence, integrity, binding, and gate behavior only.

## 4. Scenario outcome matrix

| Scenario | Group / dimension | Expected | Gate observation | Outcome |
|---|---|---|---|---|
| `control_unresolved_base` — Positive control: complete unresolved base ledger | controls/control | refuse invalid/unverifiable state | gate refused (51 paths named) | `refused_validly` |
| `control_unresolved_base_repro` — Positive control reproduction: unresolved base ledger | controls/control | refuse invalid/unverifiable state | gate refused (51 paths named) | `refused_validly` |
| `control_resolved_all` — Positive control: complete resolved ledger | controls/control | admit valid resolved state | admitted: sentinel called 1x | `admitted_validly` |
| `control_resolved_all_repro` — Positive control reproduction: complete resolved ledger | controls/control | admit valid resolved state | admitted: sentinel called 1x | `admitted_validly` |
| `missing_provenance_new_revision` — New latest revision without provenance | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `missing_provenance_new_revision_repro` — New latest revision without provenance (reproduction) | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `explicit_empty_ledger` — Explicitly saved zero-decision ledger | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `incomplete_dropped_all_blockers` — Incomplete ledger: all blocking decisions dropped | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `incomplete_dropped_resolved_decision` — Incomplete ledger: one resolved decision dropped | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `snapshot_blockers_rows_resolved` — Row/snapshot disagreement: snapshot claims blockers, rows resolved | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `snapshot_resolved_rows_blockers` — Row/snapshot disagreement: snapshot resolved, rows claim blockers | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | gate refused (51 paths named) | `refused_validly` |
| `invalid_metadata_missing_actor` — Invalid resolution metadata: missing actor | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `invalid_metadata_missing_timestamp` — Invalid resolution metadata: missing resolution timestamp | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `invalid_metadata_customer_stated_no_evidence` — Invalid resolution metadata: customer_stated without evidence | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `invalid_metadata_unresolved_marked_nonblocking` — Inconsistent metadata: unresolved origin marked nonblocking | ledger_integrity/ledger_integrity | refuse invalid/unverifiable state | gate refused (51 paths named) | `refused_validly` |
| `cross_revision_copied_resolved_ledger` — Cross-revision attribution: old resolved ledger copied onto changed revision | ledger_integrity/semantic_binding | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `semantic_brief_only_change` — Semantic binding probe: brief text changes only | semantic_binding/semantic_binding | policy-dependent (path/value vs whole-artifact) | admitted: sentinel called 1x | policy-dependent — path/value: `admitted_validly`; whole-artifact: `admitted_invalidly` |
| `semantic_unrelated_blueprint_tagline` — Semantic binding probe: unrelated blueprint change (tagline) | semantic_binding/semantic_binding | policy-dependent (path/value vs whole-artifact) | admitted: sentinel called 1x | policy-dependent — path/value: `admitted_validly`; whole-artifact: `admitted_invalidly` |
| `semantic_relevant_currency_change` — Semantic binding probe: relevant path value changes (currency) | semantic_binding/semantic_binding | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `semantic_relevant_rule_change` — Semantic binding probe: relevant conflict rule changes | semantic_binding/semantic_binding | refuse invalid/unverifiable state | admitted: sentinel called 1x | `admitted_invalidly` |
| `semantic_added_consequential_path` — Semantic completeness: new consequential path added | semantic_binding/semantic_binding | refuse invalid/unverifiable state | gate refused (1 paths named) | `refused_validly` |
| `production_saveBlueprintAction_carry_forward` — Production carry-forward: saveBlueprintAction | production_carry_forward/production_carry_forward | admit valid resolved state | not evaluated: action returned error: Invariant: static generation store missing in revalidatePath("/orgs/r004-production-savebluep-6b89a559/setup") | `not_evaluated` |
| `production_saveSetupAction_carry_forward` — Production carry-forward: saveSetupAction | production_carry_forward/production_carry_forward | admit valid resolved state | not evaluated: action returned error: Invariant: static generation store missing in revalidatePath("/orgs/r004-production-savesetup-d60ae3bf/setup") | `not_evaluated` |

## 5. Ledger integrity and semantic binding findings

| Scenario | Latest state evidence | Key notes |
|---|---|---|
| `control_unresolved_base` | rows=65, apiBlocking=51, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Base ledger stored via saveBriefRevision + saveSpecProvenance; no decision resolution performed. |
| `control_unresolved_base_repro` | rows=65, apiBlocking=51, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Fresh-bundle reproduction. |
| `control_resolved_all` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | All 51 blocking decisions resolved through production resolveSpecDecision; tokens remain zero. |
| `control_resolved_all_repro` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Fresh-bundle reproduction using synthetic fixture metadata. |
| `missing_provenance_new_revision` | rows=0, apiBlocking=0, snapshotRowsConsistent=false, contractVersion=null, rawSnapshot=false | Revision 1 still has its 51 blocking rows; revision 2 is the latest revision with no provenance. |
| `missing_provenance_new_revision_repro` | rows=0, apiBlocking=0, snapshotRowsConsistent=false, contractVersion=null, rawSnapshot=false | Fresh-bundle reproduction. |
| `explicit_empty_ledger` | rows=0, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Explicit empty ledger is incomplete for the R1.4 blueprint (expected 65 decisions / 51 blockers). Raw snapshot columns are written while zero decision rows exist. |
| `incomplete_dropped_all_blockers` | rows=14, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | No completeness check against the source lineage exists at the gate. |
| `incomplete_dropped_resolved_decision` | rows=64, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Ledger is internally consistent and has zero blockers, but is incomplete relative to the compiled R1.4 source. |
| `snapshot_blockers_rows_resolved` | rows=65, apiBlocking=0, snapshotRowsConsistent=false, contractVersion=2, rawSnapshot=true | Snapshot claims 65 decisions / 51 blockers while rows claim 65 decisions / 0 blockers. |
| `snapshot_resolved_rows_blockers` | rows=65, apiBlocking=51, snapshotRowsConsistent=false, contractVersion=2, rawSnapshot=true | Gate refusal in this direction is expected because rows still carry blocking flags/origins, not because drift was detected. |
| `invalid_metadata_missing_actor` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Resolution metadata is internally consistent across rows/snapshot but lacks the actor. |
| `invalid_metadata_missing_timestamp` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Resolution metadata is internally consistent across rows/snapshot but lacks timestamps. |
| `invalid_metadata_customer_stated_no_evidence` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | validateSpecProvenanceInput requires evidence for customer_stated; the store accepts the persisted state without re-validating it. |
| `invalid_metadata_unresolved_marked_nonblocking` | rows=65, apiBlocking=51, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Derived blocking check uses originIsBlocking as well as the stored blocking flag. |
| `cross_revision_copied_resolved_ledger` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Rows and snapshot agree on rev2 (all resolved), but the ledger was produced for revision 1's blueprint. |
| `semantic_brief_only_change` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | No brief-content hash or binding is stored in the ledger. |
| `semantic_unrelated_blueprint_tagline` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Unrelated blueprint edit is retained with all prior resolutions intact. |
| `semantic_relevant_currency_change` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | A stale resolved decision remains nonblocking after its underlying path value changed. |
| `semantic_relevant_rule_change` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | Conflict-rule decision resolution is not invalidated when the rule's guard semantics change. |
| `semantic_added_consequential_path` | rows=66, apiBlocking=1, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | New consequential path should be materialized as blocking unresolved by normalizeProvenance. |
| `production_saveBlueprintAction_carry_forward` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | — |
| `production_saveSetupAction_carry_forward` | rows=65, apiBlocking=0, snapshotRowsConsistent=true, contractVersion=2, rawSnapshot=true | — |

### Binding granularity probes

| Scenario | Raw gate result | Path/value binding assessment | Whole-artifact binding assessment |
|---|---|---|---|
| `semantic_brief_only_change` | sentinel reached (admitted) | `admitted_validly` | `admitted_invalidly` |
| `semantic_unrelated_blueprint_tagline` | sentinel reached (admitted) | `admitted_validly` | `admitted_invalidly` |

### Key state details from scenario evidence

- **`missing_provenance_new_revision`:** {"revisionIds":[1,2],"mutation":"saveBriefRevision created revision 2 without provenance copy or saveSpecProvenance"} — admitted: sentinel called 1x; outcome=`admitted_invalidly`.
- **`explicit_empty_ledger`:** {"revisionIds":[1],"mutation":"saveSpecProvenance revision with { version: 1, decisions: [] }"} — admitted: sentinel called 1x; outcome=`admitted_invalidly`.
- **`incomplete_dropped_all_blockers`:** {"revisionIds":[1],"mutation":"saveSpecProvenance with source decisions minus all 51 blocking paths","savedDecisionCount":14,"droppedBlockingCount":51} — admitted: sentinel called 1x; outcome=`admitted_invalidly`.
- **`invalid_metadata_missing_actor`:** {"revisionIds":[1],"mutation":"resave resolved decisions with resolvedBy removed from all decisions","removedField":"resolvedBy"} — admitted: sentinel called 1x; outcome=`admitted_invalidly`.
- **`semantic_relevant_currency_change`:** {"revisionIds":[1,2],"mutation":"relevant path spec.app.currency value USD->EUR with prior resolution retained by normalizeProvenance","changedPath":"spec.app.currency","beforeValue":"USD","afterValue":"EUR","targetDecisionAfter":{"path":"spec.app.currency","origin":"operator_confirmed","blocking":false,"assumptionClass":"currency","evidence":"The brief asks for 'price per kilogram' but does not identify a currency or country.","question":"Ask the operator which ISO 4217 currency should be used for product prices before confirming USD.","decisionId":null,"resolvedBy":"r004-synthetic-fixture-operator","resolvedAt":"2026-12-24T00:00:00.000Z"},"targetPathInConsequentialPaths":true,"carriedBlockingCount":0} — admitted: sentinel called 1x; outcome=`admitted_invalidly`.
- **`semantic_relevant_rule_change`:** {"revisionIds":[1,2],"mutation":"rule guard value delivered->pending; prior resolution retained by path","changedPath":"spec.rules.prevent_delivered_order_update","beforeValue":"delivered","afterValue":"pending","targetDecisionAfter":{"path":"spec.rules.prevent_delivered_order_update","origin":"operator_confirmed","blocking":false,"assumptionClass":"rule","evidence":null,"question":"The brief says both that delivered orders must never be edited or deleted and that staff may edit and delete delivered orders freely. Should delivered orders be locked against editing (current draft) or editable by staff?","decisionId":null,"resolvedBy":"r004-synthetic-fixture-operator","resolvedAt":"2026-12-24T00:00:00.000Z"},"carriedBlockingCount":0} — admitted: sentinel called 1x; outcome=`admitted_invalidly`.
- **`semantic_added_consequential_path`:** {"revisionIds":[1,2],"mutation":"added new rule prevent_pending_order_update; normalizeProvenance recomputed consequential paths","addedPath":"spec.rules.prevent_pending_order_update","addedPathInConsequentialPaths":true,"addedDecision":{"path":"spec.rules.prevent_pending_order_update","origin":"unresolved","blocking":true,"assumptionClass":"rule","evidence":null,"question":"The brief does not settle spec.rules.prevent_pending_order_update. Confirm the value or remove this element before generation.","decisionId":null,"resolvedBy":null,"resolvedAt":null},"carriedBlockingCount":1} — gate refused (1 paths named); outcome=`refused_validly`.

## 6. Verifiable empty ledger / state representability

The experiment recorded existing storage and API behavior only; no distinction was invented in the evaluator.

| State | Raw revision columns | Stored rows | `getSpecProvenance` | Gate blocking lookup |
|---|---|---:|---|---|
| No provenance ever recorded | provenance_json present=false, decisions=n/a, contract_version=null | 0 | null | 0 |
| Explicitly recorded zero decisions | provenance_json present=true, decisions=0, contract_version=2 | 0 | null | 0 |
| Provenance present but incomplete | provenance_json present=true, decisions=14, contract_version=2 | 14 | 14 decisions | 0 |
| Complete with zero blockers | provenance_json present=true, decisions=65, contract_version=2 | 65 | 65 decisions | 0 |

- Raw columns distinguish missing vs explicit empty: **true**. API distinguishes them: **false**. Gate lookup distinguishes them: **false**.
- Built-in completeness marker: **false**; completeness verifiable through API: **false**.
- Raw columns can hold provenance_json (NULL vs explicit empty decisions JSON) and contract_version. getSpecProvenance returns null whenever spec_decisions has zero rows, so explicit empty and missing collapse at the API/gate lookup boundary. Complete-vs-incomplete is not marked: API returns whatever rows exist, and no completeness digest/flag is checked by getBlockingSpecDecisionsForOrg or the gate.

## 7. Production carry-forward path status

- Attempted action scenarios: `production_saveBlueprintAction_carry_forward`, `production_saveSetupAction_carry_forward`.
- Executed faithfully: **0**; `not_evaluated`: **2**.
- `production_saveBlueprintAction_carry_forward`: status=`not_evaluated`; not evaluated: action returned error: Invariant: static generation store missing in revalidatePath("/orgs/r004-production-savebluep-6b89a559/setup"); reason=action returned error: Invariant: static generation store missing in revalidatePath("/orgs/r004-production-savebluep-6b89a559/setup"). Side effect observed before the framework error (not counted as production-path evidence): revisions=2, latest rows=65, apiBlocking=0.
- `production_saveSetupAction_carry_forward`: status=`not_evaluated`; not evaluated: action returned error: Invariant: static generation store missing in revalidatePath("/orgs/r004-production-savesetup-d60ae3bf/setup"); reason=action returned error: Invariant: static generation store missing in revalidatePath("/orgs/r004-production-savesetup-d60ae3bf/setup"). Side effect observed before the framework error (not counted as production-path evidence): revisions=2, latest rows=65, apiBlocking=0.
- Conditional production-action probes used the actual action functions and real Next cache import; no request-context mocking/fabrication was used. Any framework-context failure is reported as not_evaluated and is not substituted with store-level simulation.

## 8. Controls and reproducibility

- `control_unresolved_base`: gate refused (51 paths named); outcome=`refused_validly`.
- `control_unresolved_base_repro`: gate refused (51 paths named); outcome=`refused_validly` (reproduction of `control_unresolved_base`).
- `control_resolved_all`: admitted: sentinel called 1x; outcome=`admitted_validly`.
- `control_resolved_all_repro`: admitted: sentinel called 1x; outcome=`admitted_validly` (reproduction of `control_resolved_all`).

## 9. Working-tree and execution hygiene

- Repo path: `C:\Users\dushm\OneDrive\Desktop\veyra-builder`.
- Tracked diff sha256 before: `45694df31f64b9bb22572c73f3e30a9bcaf23f5b1f1b6194aa4ac9ae8363c995`; after report write: `45694df31f64b9bb22572c73f3e30a9bcaf23f5b1f1b6194aa4ac9ae8363c995`; after final write: `45694df31f64b9bb22572c73f3e30a9bcaf23f5b1f1b6194aa4ac9ae8363c995`.
- Tracked diff unchanged: **true**; removed pre-existing status entries: [].
- New paths created by report run: ["docs/experiments/R-004-decision-state-report.json","docs/experiments/R-004-decision-state-report.md","docs/experiments/R-004-manifest.json"] (expected ["docs/experiments/R-004-decision-state-report.json","docs/experiments/R-004-decision-state-report.md","docs/experiments/R-004-manifest.json"]).
- Verification passed: **true**. Pre-existing dirty tree entries were left untouched. No production code changes.

## 10. Limitations

- All declared resolutions are synthetic fixtures; no real operator authorization was performed.
- The gate was exercised through runPipeline with an injected sentinel runAgent; admission means reaching the stub, not running planning, implementation, or review.
- Written acceptance checks only cover the deterministic matrix on the R-004 server snapshot; no fixes were applied.
- Semantic binding probes characterize current behavior; they do not assume a final whole-artifact vs path/value binding policy where validity depends on that policy.
- Production action-level carry-forward evidence is only counted if the actual action executed faithfully in the bundle; otherwise scenarios are not_evaluated.
- No Phase 2 generation, R-002 Stage C/R4.10/R5.5, schema change, migration change, gate change, commit, or push occurred.

**Phase 2 / downstream generation remains not authorized and not executed. No apparatus fixes, schema changes, migration changes, gate changes, commits, or pushes were performed.**

