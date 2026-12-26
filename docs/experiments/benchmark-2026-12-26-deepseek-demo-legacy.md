# Pipeline benchmark — 2026-12-26-deepseek-demo-legacy

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Arms run sequentially, one isolated DB/data dir per arm, same demo brief/baseline, identical feedback item.

Selected implementation configuration: legacy-only research mode; implementMode=`legacy`, taskParallelism=`off`. Run arms: legacy (implementMode=legacy, taskParallelism=off). Token budget: 1000000000.

Serving-layer disclosure: per-org Postgres provisioning, preview-DB seed, candidate staging/promotion, screenshot capture, candidate spec-apply, and vision review are deterministic fakes (arm-invariant); plan, implement, validation gates, scope checks, and version recording are the real production paths.

Feedback: “Two changes to the wholesale app: (1) On the dashboard, add a 'Low stock' panel listing coffee products priced under 20 per kilogram, showing each product's roast level. (2) On the customers list, add a search box that filters customers by business name as you type, and show the matching count. Keep everything else unchanged.”

## Hypothesis A — reliability/correctness (read first)

| Arm | Generate | Feedback iteration | Implement mode (gen / iter) | Decomposed | Parallel engaged | Gate failures (gen / iter) | Implement attempts (gen / iter) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| legacy | FAILED (4.2min) | not run (—) | — / — | gen=—, iter=— | — | 0 / 0 | 0 / 0 |

## Hypothesis B — speed/efficiency (only meaningful if A is non-inferior)

| Arm | Generate wall | Iteration wall | Total agent duration | Total tokens (in/out) | Tool calls | Edit calls |
| --- | --- | --- | --- | --- | --- | --- |
| legacy | 4.2min | — | 4.2min | 73197 / 15129 | 22 | 0 |

## Per-arm errors

- **legacy**: generate generation paused at stage plan: plan schema: planner did not return a valid task contract after 2 corrective retries: contract.architectureDecisions.decisions[4]: decision "copper-kettle-setup-flow" (introduce copper_kettle_setup_flow) changes protected invariant(s) platform_service_contracts and r…; feedback not run

Raw per-arm artifacts (stages, agent runs, task runs, worktree state) are in each arm's `result.json` next to this report's run directory.
