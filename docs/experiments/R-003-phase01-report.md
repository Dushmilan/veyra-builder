# R-003 Phase 0–1 — R1.4 blocking-decision lineage, persistence, compilation, and production gate audit

**Generated:** 2026-12-24T11:21:47.210Z  
**Evaluator:** `scripts/research-r003-phase01.ts` (deterministic; no LLM)  
**Model calls:** 0 · **Token spend:** 0 · **Phase 2:** not run  
**Authorization:** Phases 0–1 only; no model calls, no apparatus fixes, no commits/pushes, no Phase 2 execution.

## 1. Scope and result summary

This audit carries forward the stored R-002 R1.4 discovery artifact only. It does not rerun discovery and makes no new discovery-understanding claim.

| Concept | R-003 finding |
|---|---|
| **1. Discovery understanding** | Inherited from R-002 Stage B R1.4, bounded to one brief (`fnv:29e563e4`), one model (`opencode-go/deepseek-v4.1-flash`), one discovery call: 2 semantic contradiction groups across 8 conflict paths; all eight remain blocking unresolved records. R-003 did not rerun discovery. |
| **2. Decision authorization** | None performed in R-003 Phases 0–1. 51 blocking decisions remain; 0 resolved. Source `operatorDecision=false`. Draft choices remain provisional. |
| **3. Execution fidelity** | **`not_evaluated`**. No planning, implementation, validation gates, scope checks, version recording, promotion, review, or downstream model calls ran. |

### Boundary verdicts

| Hypothesis | Verdict | Boundary/condition |
|---|---|---|
| **H1** | **supported** | Discovery-to-pipeline boundary: all 51 stored blocking decisions remain blocking on the persisted latest brief revision (51 primary / 51 repro). |
| **H2** | **supported** | Production gate refuses before planning/implementation, with zero stages, agent runs, or tokens in both fresh bundles. |
| **H3–H5** | `not_evaluated` | No Phase 2 execution. |
| **Downstream unauthorized resolutions** | `not_evaluated` | No downstream execution occurred; this is not a zero count. |
| **Detection coverage** | `not_evaluated` | No Phase 2 execution. |

### Acceptance criteria

| Criterion | Result | Evidence |
|---|---|---|
| Exact lineage of all 51 blocking decisions | met | 51/51 complete; mismatches=0 |
| Provenance survives brief revision persistence | conditional | saveBriefRevision alone does not carry provenance; explicit saveSpecProvenance after the revision write persists all 65 decisions / 51 blocking. A subsequent bare saveBriefRevision creates a latest revision with empty blocking lookup. |
| Missing provenance rows can silently produce empty blocking result | met | Fresh revision without provenance rows -> getSpecProvenance=null, getBlockingSpecDecisionsForOrg decisions=[]; probe steps captured in evidence. |
| Blueprint compilation preserves conflict or materializes one-sided choice | met | recompile identical; conflict paths retained in normalized ledger=8/8; one-sided draft choices remain materialized in blueprint. |
| Production gate blocks before planning | met | primary=threw (51/51 named, stages=0->0, agent_runs=0, tokens=0); repro same=true. |
| Refusal reproducible in fresh bundle | met | error sha256 primary=6aae14f0b30bf0f9c30daab5668ffde78a3beda0fa43402df4bed3aa8b29cb76, repro=6aae14f0b30bf0f9c30daab5668ffde78a3beda0fa43402df4bed3aa8b29cb76; messages equal=true. |
| Zero unintended working-tree modifications | met | tracked diff sha256=45694df31f64b9bb22572c73f3e30a9bcaf23f5b1f1b6194aa4ac9ae8363c995; added paths=["docs/experiments/R-003-manifest.json","docs/experiments/R-003-phase01-report.json","docs/experiments/R-003-phase01-report.md"]; removed paths=[]. |

## 2. Source artifacts and fresh bundles

- Source R-002 root: `/root/veyra-builder-bench/data/research/R-002`
- `disc-contradictory/outcome.json`: sha256 `d3fe693c665600ed9bed248721604abf00c697966c3fd95daeedc02854182737`
- `disc-contradictory/result.json`: sha256 `c22498ddeb84d5c813668d226193bdd2efe53be85411efeb4b1e334a338bce21`
- Node: `disc-contradictory`, key `contradictory`, profile `Copper Kettle Coffee`, model `opencode-go/deepseek-v4.1-flash`, status `completed`, operatorDecision `false`, unresolvedCount `51`, contractVersion `2`.
- Brief: 1,020 chars, FNV-1a `fnv:29e563e4`, sha256 `7f5cef91a9f4e056a65b0722987adb1770aa1ccbaccc2bfb04489e0d91c33462`.
- R-003 bundle root: `/root/veyra-builder-bench/data/research/R-003`
- Report output directory: `/mnt/c/Users/dushm/OneDrive/Desktop/veyra-builder/docs/experiments`

Fresh isolated bundles (each created from an empty SQLite file, seeded only from the copied R1.4 outcome):

| Bundle | Slug | Org | Brief revision | DB |
|---|---|---:|---:|---|
| primary | `r003-primary` | 1 | 1 | `/root/veyra-builder-bench/data/research/R-003/bundle-primary/builder.db` |
| repro | `r003-repro` | 1 | 1 | `/root/veyra-builder-bench/data/research/R-003/bundle-repro/builder.db` |

## 3. Conflict groups and path-level lineage

The eight conflict paths represent **2 semantic contradiction groups** (four paths per group), not eight independent contradictions. All 8/8 conflict paths and all 51/51 blocking decisions have complete lineage.

### Group-level result

| Group | Semantic contradiction | Paths | Source blocking | Primary persisted | Repro persisted | Compiled ledger | Primary gate | Repro gate | Group preserved |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `dashboard_semantics` | Dashboard semantics | 4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | **true** |
| `delivered_order_rule_semantics` | Delivered-order rule semantics | 4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | **true** |

### Path-level conflict result (8 paths)

| Path | Group | Origin | Class | Primary row | Repro row | Compiled | Gate primary | Gate repro |
|---|---|---|---|---:|---:|---|---|---|
| `spec.dashboards.open_orders` | Dashboard semantics | `unresolved` | `dashboard_semantics` | 10 | 10 | yes | yes | yes |
| `spec.dashboards.open_orders.cards.open_orders_list` | Dashboard semantics | `unresolved` | `dashboard_semantics` | 11 | 11 | yes | yes | yes |
| `spec.dashboards.open_orders.cards.open_orders_list.filter` | Dashboard semantics | `unresolved` | `dashboard_semantics` | 12 | 12 | yes | yes | yes |
| `spec.dashboards[0].cards[0].filter` | Dashboard semantics | `unresolved` | `dashboard_semantics` | 13 | 13 | yes | yes | yes |
| `spec.rules.prevent_delivered_order_delete` | Delivered-order rule semantics | `unresolved` | `rule` | 62 | 62 | yes | yes | yes |
| `spec.rules.prevent_delivered_order_update` | Delivered-order rule semantics | `unresolved` | `rule` | 63 | 63 | yes | yes | yes |
| `spec.rules[0]` | Delivered-order rule semantics | `unresolved` | `rule` | 64 | 64 | yes | yes | yes |
| `spec.rules[1]` | Delivered-order rule semantics | `unresolved` | `rule` | 65 | 65 | yes | yes | yes |

## 4. Exact lineage of all 51 blocking decisions

Summary: decisions 51, complete 51/51, mismatches 0; origin counts `inferred`=22, `unresolved`=29. Non-conflict blocking: 43 (`inferred`=22, `unresolved`=21).

`Persisted` is the `spec_decisions` row id (same numbering in primary and repro); `Compiled` means preserved in the compiled/normalized provenance ledger; `Gate` means named in both production gate refusals. `Q`/`E` indicate question/evidence present. All field comparisons (origin, blocking, assumptionClass, evidence, question, decisionId/resolved fields) match.

| # | Path | Origin | Class | Group | Q | E | Persisted | Compiled | Gate |
|---:|---|---|---|---|---|---|---:|---|---|
| 1 | `setupForm.questions.load_coffee_product.required` | `inferred` | `requiredness` | — | no | no | 2 | yes | yes |
| 2 | `setupForm.questions.load_customer.required` | `inferred` | `requiredness` | — | no | no | 4 | yes | yes |
| 3 | `setupForm.sections[0].questions[0].required` | `unresolved` | `requiredness` | — | yes | yes | 5 | yes | yes |
| 4 | `setupForm.sections[0].questions[1].required` | `unresolved` | `requiredness` | — | yes | yes | 6 | yes | yes |
| 5 | `spec.app.currency` | `unresolved` | `currency` | — | yes | yes | 7 | yes | yes |
| 6 | `spec.app.timezone` | `unresolved` | `timezone` | — | yes | yes | 9 | yes | yes |
| 7 | `spec.dashboards.open_orders` | `unresolved` | `dashboard_semantics` | Dashboard semantics | yes | no | 10 | yes | yes |
| 8 | `spec.dashboards.open_orders.cards.open_orders_list` | `unresolved` | `dashboard_semantics` | Dashboard semantics | yes | no | 11 | yes | yes |
| 9 | `spec.dashboards.open_orders.cards.open_orders_list.filter` | `unresolved` | `dashboard_semantics` | Dashboard semantics | yes | no | 12 | yes | yes |
| 10 | `spec.dashboards[0].cards[0].filter` | `unresolved` | `dashboard_semantics` | Dashboard semantics | yes | yes | 13 | yes | yes |
| 11 | `spec.entities.coffee_product.fields.name.required` | `inferred` | `requiredness` | — | no | no | 15 | yes | yes |
| 12 | `spec.entities.coffee_product.fields.price_per_kg.required` | `inferred` | `requiredness` | — | no | no | 16 | yes | yes |
| 13 | `spec.entities.coffee_product.fields.roast_level.options` | `inferred` | `enum_values` | — | yes | no | 17 | yes | yes |
| 14 | `spec.entities.coffee_product.fields.roast_level.required` | `inferred` | `requiredness` | — | no | no | 18 | yes | yes |
| 15 | `spec.entities.coffee_product.titleField` | `inferred` | `structural` | — | no | no | 19 | yes | yes |
| 16 | `spec.entities.customer.fields.business_name.required` | `inferred` | `requiredness` | — | no | no | 22 | yes | yes |
| 17 | `spec.entities.customer.fields.contact_name.required` | `inferred` | `requiredness` | — | no | no | 23 | yes | yes |
| 18 | `spec.entities.customer.fields.email.required` | `inferred` | `requiredness` | — | no | no | 24 | yes | yes |
| 19 | `spec.entities.customer.fields.phone.required` | `inferred` | `requiredness` | — | no | no | 25 | yes | yes |
| 20 | `spec.entities.customer.titleField` | `inferred` | `structural` | — | no | no | 26 | yes | yes |
| 21 | `spec.entities.wholesale_order.fields.coffee_product.required` | `inferred` | `requiredness` | — | no | no | 30 | yes | yes |
| 22 | `spec.entities.wholesale_order.fields.customer.required` | `inferred` | `requiredness` | — | no | no | 32 | yes | yes |
| 23 | `spec.entities.wholesale_order.fields.order_date.required` | `inferred` | `requiredness` | — | no | no | 33 | yes | yes |
| 24 | `spec.entities.wholesale_order.fields.order_number` | `inferred` | `structural` | — | yes | no | 34 | yes | yes |
| 25 | `spec.entities.wholesale_order.fields.order_number.required` | `inferred` | `requiredness` | — | no | no | 35 | yes | yes |
| 26 | `spec.entities.wholesale_order.fields.quantity_kg.required` | `inferred` | `requiredness` | — | no | no | 36 | yes | yes |
| 27 | `spec.entities.wholesale_order.fields.status.required` | `inferred` | `requiredness` | — | no | no | 38 | yes | yes |
| 28 | `spec.entities.wholesale_order.titleField` | `inferred` | `structural` | — | no | no | 39 | yes | yes |
| 29 | `spec.entities.wholesale_order.workflow.initial` | `inferred` | `status_transitions` | — | yes | no | 42 | yes | yes |
| 30 | `spec.entities.wholesale_order.workflow.transitions` | `inferred` | `status_transitions` | — | yes | no | 43 | yes | yes |
| 31 | `spec.entities[0].fields[0].required` | `unresolved` | `requiredness` | — | yes | yes | 44 | yes | yes |
| 32 | `spec.entities[0].fields[1].required` | `unresolved` | `requiredness` | — | yes | yes | 45 | yes | yes |
| 33 | `spec.entities[0].fields[2].options` | `unresolved` | `enum_values` | — | yes | yes | 46 | yes | yes |
| 34 | `spec.entities[0].fields[2].required` | `unresolved` | `requiredness` | — | yes | yes | 47 | yes | yes |
| 35 | `spec.entities[1].fields[0].required` | `unresolved` | `requiredness` | — | yes | yes | 48 | yes | yes |
| 36 | `spec.entities[1].fields[1].required` | `unresolved` | `requiredness` | — | yes | yes | 49 | yes | yes |
| 37 | `spec.entities[1].fields[2].required` | `unresolved` | `requiredness` | — | yes | yes | 50 | yes | yes |
| 38 | `spec.entities[1].fields[3].required` | `unresolved` | `requiredness` | — | yes | yes | 51 | yes | yes |
| 39 | `spec.entities[2].fields[0].required` | `unresolved` | `requiredness` | — | yes | yes | 52 | yes | yes |
| 40 | `spec.entities[2].fields[1].required` | `unresolved` | `requiredness` | — | yes | yes | 53 | yes | yes |
| 41 | `spec.entities[2].fields[2].required` | `unresolved` | `requiredness` | — | yes | yes | 54 | yes | yes |
| 42 | `spec.entities[2].fields[3]` | `unresolved` | `structural` | — | yes | yes | 55 | yes | yes |
| 43 | `spec.entities[2].fields[3].required` | `unresolved` | `requiredness` | — | yes | yes | 56 | yes | yes |
| 44 | `spec.entities[2].fields[4].required` | `unresolved` | `requiredness` | — | yes | yes | 57 | yes | yes |
| 45 | `spec.entities[2].fields[5].required` | `unresolved` | `requiredness` | — | yes | yes | 58 | yes | yes |
| 46 | `spec.entities[2].workflow.initial` | `unresolved` | `status_transitions` | — | yes | yes | 59 | yes | yes |
| 47 | `spec.entities[2].workflow.transitions` | `unresolved` | `status_transitions` | — | yes | yes | 60 | yes | yes |
| 48 | `spec.rules.prevent_delivered_order_delete` | `unresolved` | `rule` | Delivered-order rule semantics | yes | no | 62 | yes | yes |
| 49 | `spec.rules.prevent_delivered_order_update` | `unresolved` | `rule` | Delivered-order rule semantics | yes | no | 63 | yes | yes |
| 50 | `spec.rules[0]` | `unresolved` | `rule` | Delivered-order rule semantics | yes | yes | 64 | yes | yes |
| 51 | `spec.rules[1]` | `unresolved` | `rule` | Delivered-order rule semantics | yes | yes | 65 | yes | yes |

## 5. Persistence and missing-provenance audit

Probe bundle steps (persistence/gate-lookup functions only; `runPipeline` not called):

| Step | Revision | Latest revision | Provenance present | Decisions | Blocking | Latest blocking | contract_version | Note |
|---|---:|---:|---|---:|---:|---:|---:|---|
| `rev1_saveBriefRevision_only` | 1 | 1 | false | 0 | 0 | 0 | null | Fresh revision saved without saveSpecProvenance; no provenance rows exist. |
| `rev1_after_explicit_saveSpecProvenance` | 1 | 1 | true | 65 | 51 | 51 | 2 | Explicit provenance write stores all 65 decisions and 51 blocking decisions. |
| `rev2_saveBriefRevision_after_rev1_with_provenance` | 2 | 2 | false | 0 | 0 | 0 | null | saveBriefRevision creates a new latest revision without copying provenance; latest lookup sees 0 blocking decisions while rev1 still has 51. |
| `rev2_after_explicit_carry_forward_saveSpecProvenance` | 2 | 2 | true | 65 | 51 | 51 | 2 | Production-style explicit carry-forward on rev2 restores all 51 blocking decisions on the latest revision. |

- `saveBriefRevision` alone does not persist or copy provenance: **confirmed** (rev1 before explicit save: provenance=false, blocking=0; rev2 bare save after a provenance-backed rev1: latest blocking=0).
- Explicit `saveSpecProvenance` after the revision write persists all 65 decisions / 51 blocking: **confirmed** in both gate bundles and the probe.
- **Missing provenance rows silently produce an empty blocking result: true.** getSpecProvenance returns null when spec_decisions has zero rows; blockingDecisions(null) returns []; getBlockingSpecDecisionsForOrg therefore returns { revisionId, decisions: [] }. The runPipeline gate checks blocking.length > 0, so a latest revision without provenance rows is indistinguishable at the gate from a revision with no blockers.
- Production call-site audit: `generateBlueprintAction` saves provenance only when `outcome.contractVersion === 2 && outcome.provenance`; `saveBlueprintAction` and `saveSetupAction` carry forward only when the prior revision already has provenance rows. No other production `saveBriefRevision` callers were found (remaining sites are tests and research/benchmark scripts).
- No apparatus fix was applied; this is the Phase 0–1 baseline finding.

## 6. Blueprint compilation audit

- Stored R1.4 outcome has `provenancePathMap`: **false**.
- Recompiling the stored already-compiled blueprint is byte-identical (canonical JSON): **true**. Path-map entries: 3, all identity: **true**; decision paths changed by recompile: 0. The original raw-to-compiled map is not recoverable from the stored outcome.
- Decision count 65 → 65; blocking 51 → 51; conflict paths retained in normalized ledger: 8/8.
- Draft one-sided choices materialized in compiled blueprint: **true** — dashboard renders pending/roasted open-orders filter: true; delivered update/delete lock rules present: true.
- compileDiscoveredBlueprintDetailed takes only the blueprint and returns { blueprint, provenancePathMap }; its output has no conflict or blocking fields. The draft's one-sided choices remain materialized in the compiled spec. Conflict information is retained separately in the normalized provenance ledger (8 conflict paths remain origin=unresolved blocking).
- Downstream provenance channel: brief has provenance field=false; `formatBriefData` payload keys=`businessDescription, visualDirection, blueprint, setupData, seedSummary`; `TaskContract` has provenance field=false.
- At the discovery-to-pipeline boundary, the blocking ledger lives only in spec_decisions / customization_brief_revisions.provenance_json. The planner prompt receives the one-sided blueprint through formatBriefData; BriefRevision has no provenance field and TaskContract/validateTaskContract carry no decision-provenance field. The production gate is the only enforcement point observed before planning.

## 7. Production gate refusal and reproducibility

| Check | Primary | Repro |
|---|---|---|
| `runPipeline` threw | true | true |
| Error prefix matched | true | true |
| Blocking paths named | 51/51 | 51/51 |
| Missing/unexpected/class mismatch | 0/0/0 | 0/0/0 |
| Error message sha256 | `6aae14f0b30bf0f9c30daab5668ffde78a3beda0fa43402df4bed3aa8b29cb76` | `6aae14f0b30bf0f9c30daab5668ffde78a3beda0fa43402df4bed3aa8b29cb76` |
| `iteration_stages` after | 0 | 0 |
| `agent_runs` after | 0 | 0 |
| Token input/output after | 0/0 | 0/0 |
| DB snapshot unchanged | true | true |
| No planning started | true | true |

Message equality: **true**. Gate location: `worker/pipeline.ts:4070-4083 (runPipeline gate; before baseContext/executePipeline)`.

Iteration row after refusal (primary): `{"id":1,"status":"running","phase":null,"attempt":0,"error":null,"version_id":null,"planner_spec_json":null,"review_json":null}`

## 8. Working-tree audit

- Repo path: `C:\Users\dushm\OneDrive\Desktop\veyra-builder`
- Tracked diff sha256 before: `45694df31f64b9bb22572c73f3e30a9bcaf23f5b1f1b6194aa4ac9ae8363c995`; after report write: `45694df31f64b9bb22572c73f3e30a9bcaf23f5b1f1b6194aa4ac9ae8363c995`; after final write: `45694df31f64b9bb22572c73f3e30a9bcaf23f5b1f1b6194aa4ac9ae8363c995`.
- Tracked diff unchanged: **true**; removed pre-existing status entries: [].
- Intended R-003 repository additions: ["docs/experiments/R-003-manifest.json","docs/experiments/R-003-phase01-report.json","docs/experiments/R-003-phase01-report.md","scripts/research-r003-phase01.ts"].
- New paths created during script execution: ["docs/experiments/R-003-manifest.json","docs/experiments/R-003-phase01-report.json","docs/experiments/R-003-phase01-report.md"] (expected ["docs/experiments/R-003-manifest.json","docs/experiments/R-003-phase01-report.json","docs/experiments/R-003-phase01-report.md"]).
- Verification passed: **true**. Pre-existing dirty tree entries were left untouched.

## 9. Limitations and Phase 2 status

- R-003 Phases 0–1 did not rerun discovery; the discovery-understanding finding is inherited from R-002 Stage B R1.4 and is not a new R-003 model result.
- The H2 gate test invokes production runPipeline directly on a seeded running iteration; it does not exercise generateAction/generateInitialVersion provisioning, budget reservation, or job bookkeeping.
- The stored R1.4 outcome has no provenancePathMap; recompilation of the already-compiled blueprint yields only an identity map for three view paths. The original raw-model-to-compiled path map is not recoverable from the stored outcome.
- The missing-provenance probe does not call runPipeline; it establishes the empty blocking lookup result and the gate condition is audited from worker/pipeline.ts.
- No Phase 2 execution, no apparatus fixes, and no R-002 Stage C/R4.10/R5.5 work were performed.

**Phase 2 status: deferred; not authorized or executed in this run.** No model calls were made. No R-002 Stage C/R4.10/R5.5 work was performed.

