# Pipeline benchmark — 2026-12-25-deepseek-legacy-04

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Arms run sequentially, one isolated DB/data dir per arm, same demo brief/baseline, identical feedback item.

Selected implementation configuration: legacy-only research mode; implementMode=`legacy`, taskParallelism=`off`. Run arms: legacy (implementMode=legacy, taskParallelism=off). Token budget: 1000000000.

Serving-layer disclosure: per-org Postgres provisioning, preview-DB seed, candidate staging/promotion, screenshot capture, candidate spec-apply, and vision review are deterministic fakes (arm-invariant); plan, implement, validation gates, scope checks, and version recording are the real production paths.

Feedback: “Two changes to the wholesale app: (1) On the dashboard, add a 'Low stock' panel listing coffee products priced under 20 per kilogram, showing each product's roast level. (2) On the customers list, add a search box that filters customers by business name as you type, and show the matching count. Keep everything else unchanged.”

## Hypothesis A — reliability/correctness (read first)

| Arm | Generate | Feedback iteration | Implement mode (gen / iter) | Decomposed | Parallel engaged | Gate failures (gen / iter) | Implement attempts (gen / iter) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| legacy | completed (10.5min) | failed (1.8min) | legacy / — | gen=—, iter=— | — | 0 / 0 | 1 / 0 |

## Hypothesis B — speed/efficiency (only meaningful if A is non-inferior)

| Arm | Generate wall | Iteration wall | Total agent duration | Total tokens (in/out) | Tool calls | Edit calls |
| --- | --- | --- | --- | --- | --- | --- |
| legacy | 10.5min | 1.8min | 11.8min | 211873 / 36894 | 96 | 13 |

## Per-arm errors

- **legacy**: generate ok; feedback needs clarification: feedback #1: search-match-rule — What matching rule should the as-you-type business-name search use: exact, prefix, or substring, and should matching be case-insensitive?

Raw per-arm artifacts (stages, agent runs, task runs, worktree state) are in each arm's `result.json` next to this report's run directory.

## Corrections and interpretation

- **Legacy-only research run:** only `legacy` executed, with `implementMode=legacy`, `taskParallelism=off`, model `opencode-go/deepseek-v4.1-flash` for every role, and benchmark token budget 1,000,000,000 (recorded in `run-config.json`). All 4 agent runs used DeepSeek.
- **Generate completed in 10.5min:** plan attempt 0 failed schema validation on `contract.tasks[0].acceptanceCriteria[1]` exceeding the hidden 240-character cap. Correction attempt 1 was accepted with the enforced merge: `mergeEnforced=true`, only `tasks[0].acceptanceCriteria` changed, `collateralFieldChanges=[]`, `structuralPreservation=true`, `decisionsLostOrAltered=0`, `harnessAdjustedFields=["protectedPaths"]`. Plan total 3.9min / 102,791 tokens; implement ran in legacy single-call mode for 6.2min / 142,485 tokens and produced commit `adc8431154ad103a12798ef88ee40566a44e8dae`.
- All generate gates passed (`tsc --noEmit`, `vitest run`, `next build`, plus scope/secret/migration checks); capture, review, and promote passed. Version 1 is active. Worktree was clean at record time: 14 files changed, 1715 insertions(+), 39 deletions(-).
- **Feedback stopped at a blocking clarification, not an enrichment error:** enrichment succeeded (`mode=llm`, 3,491 tokens, 105s) and produced a grounded requirement with open blocking question `search-match-rule`. The iteration was parked as failed with feedback status `needs-clarification`; the planner/implementer did not run for this feedback item. The upgraded enrichment contract resolved both demo-03 failures (no grounding or schema error).
- The run was followed by a separate continuation run that answers the customer clarification and runs the feedback iteration to promotion; see `benchmark-2026-12-25-deepseek-legacy-05.md`.
- Raw artifacts and H-08 JSONL remain in WSL `/root/veyra-builder-bench/data/benchmark/2026-12-25-deepseek-legacy-04/`.
