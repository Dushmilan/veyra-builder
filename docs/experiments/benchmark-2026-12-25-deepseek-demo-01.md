# Pipeline benchmark — 2026-12-25-deepseek-demo-01

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Arms run sequentially, one isolated DB/data dir per arm, same demo brief/baseline, identical feedback item.

Serving-layer disclosure: per-org Postgres provisioning, preview-DB seed, candidate staging/promotion, screenshot capture, candidate spec-apply, and vision review are deterministic fakes (arm-invariant); plan, implement, validation gates, scope checks, and version recording are the real production paths.

Feedback: “Two changes to the wholesale app: (1) On the dashboard, add a 'Low stock' panel listing coffee products priced under 20 per kilogram, showing each product's roast level. (2) On the customers list, add a search box that filters customers by business name as you type, and show the matching count. Keep everything else unchanged.”

## Hypothesis A — reliability/correctness (read first)

| Arm | Generate | Feedback iteration | Implement mode (gen / iter) | Decomposed | Parallel engaged | Gate failures (gen / iter) | Implement attempts (gen / iter) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| legacy | FAILED (6.4min) | not run (—) | legacy / — | gen=—, iter=— | — | 0 / 0 | 1 / 0 |
| tasks-seq | FAILED (10.9min) | not run (—) | tasks / — | gen=—, iter=— | — | 0 / 0 | 1 / 0 |
| tasks-par | FAILED (7.9min) | not run (—) | tasks / — | gen=true, iter=— | yes | 0 / 0 | 1 / 0 |

## Hypothesis B — speed/efficiency (only meaningful if A is non-inferior)

| Arm | Generate wall | Iteration wall | Total agent duration | Total tokens (in/out) | Tool calls | Edit calls |
| --- | --- | --- | --- | --- | --- | --- |
| legacy | 6.4min | — | 5.9min | 158068 / 35691 | 83 | 10 |
| tasks-seq | 10.9min | — | 10.8min | 300897 / 48566 | 136 | 8 |
| tasks-par | 7.9min | — | 14.3min | 404490 / 59488 | 202 | 21 |

## Per-arm errors

- **legacy**: generate generation paused at stage capture: capture: unsupported review target(s) for bench-legacy: "/orgs/[orgId]/app/setup" (route "/orgs/[orgId]/app/setup" names entity "setup" which is not declared in the App Spec); use canonical page keys (dashboard, my-tasks, reports, first-list, settings) or App Spec…; feedback not run
- **tasks-seq**: generate generation paused at stage implement: agent failed: agent stagnation: 61 tool calls without an edit (BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT=60) (tool_calls=61, edit_calls=0, elapsed_ms=160694); feedback not run
- **tasks-par**: generate generation paused at stage capture: capture: unsupported review target(s) for bench-tasks-par: "/orgs/[orgId]/app/setup" (route "/orgs/[orgId]/app/setup" names entity "setup" which is not declared in the App Spec); use canonical page keys (dashboard, my-tasks, reports, first-list, settings) or App S…; feedback not run

Raw per-arm artifacts (stages, agent runs, task runs, worktree state) are in each arm's `result.json` next to this report's run directory.

## Corrections and interpretation (from per-arm result.json)

All 12 recorded agent runs across the three arms used `opencode-go/deepseek-v4.1-flash` only (legacy 3, tasks-seq 4, tasks-par 5). No other model appears in any arm's `agent_runs`.

No arm completed generation; every arm paused before a feedback item could run, so the intended generate+feedback comparison did not happen and Hypothesis B numbers are failure-truncated and not comparable.

- **legacy**: plan, implement, gates, and stage all passed. Implement was a single contract task (`071173a61a4d314e612871416a95d8a44c9c1945`), worktree clean with `13 files changed, 1493 insertions(+), 106 deletions(-)`. Paused at `capture`: `/orgs/[orgId]/app/setup` is not a canonical page key, App Spec entity, or declared route. The prior run's `open_orders` target error did not recur in this arm.
- **tasks-seq**: plan passed. Attempt 0 ran all three tasks sequentially: `core-theme` succeeded (`37c2a493fde44d09ebae635f4fd40b5444deea0b`), `setup-flow` succeeded (`fb9c29e3c1bea5f3d8810be35427fb3a99664294`), and `integration` failed with agent stagnation at 61 tool calls without an edit (limit 60, 160,694ms). No version was recorded; worktree clean with `10 files changed, 2483 insertions(+), 25 deletions(-)`.
- **tasks-par**: plan passed after two planner runs. Attempt 0 ran all three tasks in parallel and all succeeded (`core-theme` `4bcb7643`, `setup-flow` `e90b8751`, `integration` `5898509c`), merged cleanly into `274e74414a4dc4c5690e0710f51341874455c6b2`. Gates passed with 0 failures and the stage step passed. Paused at `capture` on the same unsupported `/orgs/[orgId]/app/setup` route. Worktree clean with `20 files changed, 2802 insertions(+), 124 deletions(-)`.

The `decomposed` cells shown for legacy/tasks-seq reflect the implement artifact fields; the plan artifact in each arm did contain a three-task contract, while legacy ran it as one contract task and tasks-seq ran its tasks sequentially. Raw run artifacts remain in WSL at `/root/veyra-builder-bench/data/benchmark/2026-12-25-deepseek-demo-01/`.
