# Pipeline benchmark — 2026-12-25-deepseek-legacy-05

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Arms run sequentially, one isolated DB/data dir per arm, same demo brief/baseline, identical feedback item.

Selected implementation configuration: legacy-only research mode; implementMode=`legacy`, taskParallelism=`off`. Run arms: legacy (implementMode=legacy, taskParallelism=off). Token budget: 1000000000.

Serving-layer disclosure: per-org Postgres provisioning, preview-DB seed, candidate staging/promotion, screenshot capture, candidate spec-apply, and vision review are deterministic fakes (arm-invariant); plan, implement, validation gates, scope checks, and version recording are the real production paths.

Feedback: “Two changes to the wholesale app: (1) On the dashboard, add a 'Low stock' panel listing coffee products priced under 20 per kilogram, showing each product's roast level. (2) On the customers list, add a search box that filters customers by business name as you type, and show the matching count. Keep everything else unchanged.”

## Hypothesis A — reliability/correctness (read first)

| Arm | Generate | Feedback iteration | Implement mode (gen / iter) | Decomposed | Parallel engaged | Gate failures (gen / iter) | Implement attempts (gen / iter) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| legacy | completed (8.0min) | completed (5.7min) | legacy / legacy | gen=—, iter=— | — | 0 / 0 | 1 / 1 |

## Hypothesis B — speed/efficiency (only meaningful if A is non-inferior)

| Arm | Generate wall | Iteration wall | Total agent duration | Total tokens (in/out) | Tool calls | Edit calls |
| --- | --- | --- | --- | --- | --- | --- |
| legacy | 8.0min | 5.7min | 13.0min | 311387 / 41182 | 161 | 14 |

## Per-arm errors

- **legacy**: generate ok; feedback completed (clarifications answered: search-match-rules: Use case-insensitive substring matching on the customer's business name for the as-you-type search. Keep the matching count in sync with the filtered results.)

Raw per-arm artifacts (stages, agent runs, task runs, worktree state) are in each arm's `result.json` next to this report's run directory.

## Corrections and interpretation

- **End-to-end legacy lifecycle completed:** generate (8.0min) produced version 1 (`f5debe0847bbdda3e8e23ed8fc66fcd616ce2cfc`), then the feedback item ran through enrichment, customer clarification, plan, implement, gates, capture, review, and promote to version 2 (`eb665bf0e06eb3c117c855c18890a19520babb03`), which is active. Worktree was clean at record time: 16 files changed, 1978 insertions(+), 18 deletions(-).
- **Clarification handling:** enrichment produced grounded requirement data but parked the first feedback iteration at blocking question `search-match-rules` (iteration 2). The benchmark answered it as the customer — case-insensitive substring match on business name, matching count filtered — then restarted the iteration (iteration 3). The first parked iteration is a legitimate needs-clarification stop, not an infrastructure failure.
- **Gates passed on both versions:** 0 failures in generate and feedback iterations (`tsc --noEmit`, `vitest run`, `next build`, scope/secret/migration checks). Feedback changed `app-spec/app.json`, dashboard/CSS/entity-view components, and added `frontend/lib/app/list-search.ts` + tests.
- **Planner H-08:** both generate and feedback plans were accepted on attempt 0, 0 corrections, `requiredFieldChanges=[]`, `collateralFieldChanges=[]`, `structuralPreservation=true`, `decisionsLostOrAltered=0`, `harnessAdjustedFields=["protectedPaths"]`. Enforced-repair path was not needed in this run; it was exercised in `legacy-04`.
- **Model usage:** all 5 agent runs used `opencode-go/deepseek-v4.1-flash` only. Total agent usage 311,387 input / 41,182 output = 352,569 tokens; 161 tool calls, 14 edits. Generate plan 59,974 tokens; generate implement 124,968; enrichment 3,180; feedback plan 86,604; feedback implement 77,843.
- **Live preview verification:** version 2 preview was provisioned against local Postgres/Redis and checked in browser: login succeeds, dashboard shows `LOW STOCK` alongside `Open Orders`, and the Wholesale Customers list has `Search records` with `3 matching` changing to `1 matching` (The Copper Spoon only) when typing `copper`. Low stock panel is empty with current seed data because all seeded coffee products are priced 22–28 (>20).
- Raw artifacts and H-08 JSONL remain in WSL `/root/veyra-builder-bench/data/benchmark/2026-12-25-deepseek-legacy-05/`.
