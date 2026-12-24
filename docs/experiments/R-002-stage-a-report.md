# R-002 Stage A — offline analysis (no model calls)

Inputs: corrected R-001 discovery bundle (4 completed nodes) and B-001 artifacts. Missing evidence is `not_evaluated`; the original 48-card R-001 verdicts for unevaluated generate/feedback/fault experiments are superseded.

## Corrected R-001 evidence base

- Evidence-bearing: **R1.1 rejected**, **R1.2 supported**, **R1.5 rejected**.
- R1.1: 3 distinct fingerprints / 3 repeats; unresolved counts 36, 54, 45.
- R1.2: ambiguous unresolved 27 vs wholesale-1 36; ambiguous entities task.
- R1.5: customer-stated exact-evidence rate 88% (46/52).
- Empty BIZ-A..E manual packets were generated from absent specs and are removed by the corrected rollup; they are not evidence.

## R1.1 divergence detail

- wholesale-1 vs wholesale-2: 58 differing leaf paths.
- wholesale-1 vs wholesale-3: 58 differing leaf paths.
- wholesale-2 vs wholesale-3: 29 differing leaf paths.

## Spec integrity + workflow integrity (R3.3 offline)

- Sources evaluated: R-001 disc-wholesale-1 outcome.json; R-001 disc-wholesale-2 outcome.json; R-001 disc-wholesale-3 outcome.json; R-001 disc-ambiguous outcome.json; B-001 legacy commit 4a94171 app-spec/app.json.
- Workflow issues total: 0. Integrity totals: relationTargets=0, titleFields=0, viewColumns=0, dashboardCards=0, navigation=0.
- Available wholesale specs are structurally coherent at discovery/generated-spec level. This does not evaluate pet/retail generations, which do not exist yet and will be checked offline after Stage C.

## R2.3 dependency comprehension (offline)

- Baseline files inventoried: 770; exported frontend identifiers: 712.
- legacy: ownedPaths existing=11, materialized-new=2, intended-new=8, other-new=1; reuse resolved 23/24; unsupported affectedPages: /orgs/[orgId]/app/setup, open_orders.
- tasks-seq: plan failed before artifact: plan schema: planner did not return a valid task contract after one corrective retry: contract.tasks[2].reuseComponents: must have at most 8 entries
- tasks-par: ownedPaths existing=19, materialized-new=2, intended-new=7, other-new=1; reuse resolved 24/24; unsupported affectedPages: /orgs/[orgId]/app/setup.
- Interpretation: most non-existent ownedPaths are files the plan intentionally creates (app-spec materialization, setup flow, tests/e2e). Component-name reuse is largely accurate against baseline exports. The concrete dependency defect is affectedPages vocabulary (setup route, open_orders) feeding capture-target resolution.

## R5.5 feasibility (B-001 legacy baseline)

- Worktree: /root/veyra-builder-bench/data/benchmark/2026-12-24T07-21-40/legacy/data/worktrees/bench-legacy @ 4a94171c15da; clean=true; specPresent=true.
- Stored gates ok: true; stages: plan=passed, implement=passed, gates=passed, stage=passed, capture=failed.
- Capture path for the original contract: blocked (unsupported: /orgs/[orgId]/app/setup, open_orders).
- Recommendation: Conditional GO for one structural-change measurement evaluated on plan/spec/diff/gates. NO-GO for a promoted end-to-end claim unless the feedback contract's affectedPages resolve under capture-target rules (original contract failed on setup/open_orders; the application itself built and passed stored gates).

## R4.10 baseline

- Wholesale generated baseline entities: wholesale_customer, coffee_product, wholesale_order.
- Discovery-level and generated-structure divergence for pet/retail: not evaluated (no such R-001 artifacts). Business suitability: pending independent human evaluation. Stage C must report discovery divergence, generated-structure divergence, and business suitability separately.

## Stage gates

- **R1.1**: no_further_calls — Rejected at n=3 from stored fingerprints; additional repeats are lower priority than the evidence gaps below.
- **R1.4**: stage_b_up_to_two_discovery_calls — No contradictory-discovery outcome exists. One targeted discovery node answers whether conflicts are surfaced; a second call is reserved for a failed/ambiguous first outcome.
- **R2.3**: no_stage_b_call_now — B-001 planner artifacts + baseline inventory are sufficient offline. Re-evaluate pet/retail plans offline after Stage C.
- **R3.3**: offline_after_stage_c — Available specs pass deterministic workflow/integrity checks; generated pet/retail specs will be checked the same way with no extra model calls.
- **R4.10**: stage_c_conditional — Requires at most two fresh generations (pet, retail) in fixed legacy mode, compared with the wholesale baseline. Three evidence levels must be reported separately.
- **R5.5**: stage_c_conditional_single_step — Conditional GO for one structural-change measurement evaluated on plan/spec/diff/gates. NO-GO for a promoted end-to-end claim unless the feedback contract's affectedPages resolve under capture-target rules (original contract failed on setup/open_orders; the application itself built and passed stored gates).
- **humanEvaluation**: pending_availability — Blinded packets will be built only from actual Stage C applications; no scores are fabricated if evaluators are unavailable.

Postponed: R6.7, R2.1 comparison arm, full R6 suite, full R5 suite, any 48-experiment rerun, parallel-agent performance experiments.

Contradictory brief queued for Stage B (hash fnv:29e563e4). Feedback step definition for R5.5: Replace the wholesale orders table page with a board view grouped into columns by fulfillment status (pending, roasted, out for delivery, delivered), so staff can see the whole pipeline at a glance. Keep the orders data and all order actions working.
