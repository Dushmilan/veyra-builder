# Pipeline benchmark — 2026-12-25-deepseek-demo-03

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Arms run sequentially, one isolated DB/data dir per arm, same demo brief/baseline, identical feedback item.

Serving-layer disclosure: per-org Postgres provisioning, preview-DB seed, candidate staging/promotion, screenshot capture, candidate spec-apply, and vision review are deterministic fakes (arm-invariant); plan, implement, validation gates, scope checks, and version recording are the real production paths.

Feedback: “Two changes to the wholesale app: (1) On the dashboard, add a 'Low stock' panel listing coffee products priced under 20 per kilogram, showing each product's roast level. (2) On the customers list, add a search box that filters customers by business name as you type, and show the matching count. Keep everything else unchanged.”

## Hypothesis A — reliability/correctness (read first)

| Arm | Generate | Feedback iteration | Implement mode (gen / iter) | Decomposed | Parallel engaged | Gate failures (gen / iter) | Implement attempts (gen / iter) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| legacy | completed (5.1min) | failed (1.8min) | legacy / — | gen=—, iter=— | — | 0 / 0 | 1 / 0 |
| tasks-seq | completed (10.2min) | failed (2.7min) | tasks / — | gen=true, iter=— | — | 0 / 0 | 1 / 0 |
| tasks-par | FAILED (8.0min) | not run (—) | tasks / — | gen=—, iter=— | yes | 0 / 0 | 2 / 0 |

## Hypothesis B — speed/efficiency (only meaningful if A is non-inferior)

| Arm | Generate wall | Iteration wall | Total agent duration | Total tokens (in/out) | Tool calls | Edit calls |
| --- | --- | --- | --- | --- | --- | --- |
| legacy | 5.1min | 1.8min | 6.4min | 162859 / 24212 | 77 | 7 |
| tasks-seq | 10.2min | 2.7min | 12.4min | 250544 / 32851 | 129 | 11 |
| tasks-par | 8.0min | — | 13.8min | 373862 / 50103 | 182 | 18 |

## Per-arm errors

- **legacy**: generate ok; feedback requirement enrichment failed: evidence is not grounded in the collected context: "business.businessDescription"
- **tasks-seq**: generate ok; feedback requirement enrichment failed: enrichment response failed schema validation: requirement.scope.pages[0] must be an object
- **tasks-par**: generate generation paused at stage implement: parallel task merge failed: task setup-flow merge failed: conflicts: frontend/lib/app/setup.ts; worktree reset to 66b5b419bdce991d14d4ea2f306362d60e6f606e; feedback not run

Raw per-arm artifacts (stages, agent runs, task runs, worktree state) are in each arm's `result.json` next to this report's run directory.

## Corrections and interpretation

All 15 recorded agent runs across the three arms used `opencode-go/deepseek-v4.1-flash` only (legacy 3, tasks-seq 5, tasks-par 7). No other model appears in any arm's `agent_runs`.

No arm completed the feedback iteration. `legacy` and `tasks-seq` completed generate, then failed before the feedback planner ran during requirement enrichment. `tasks-par` failed during generate implement. Hypothesis A therefore cannot establish non-inferiority, and the Hypothesis B numbers cover different failure-truncated work; they are not comparable.

- **legacy**: generate completed in 5.1min. Plan accepted on attempt 0 (55.4s); implement ran one contract task and produced `a741005ff3e05942cd51f95c4638f78789012648`; gates passed all checks (diff-guard, secret-scan, migration-safety, app-spec, `tsc --noEmit`, `vitest run`, `next build`); capture, review, and promote passed. Worktree clean with `14 files changed, 1595 insertions(+), 40 deletions(-)`. Feedback iteration 2 failed at requirement enrichment after 105s with `evidence is not grounded in the collected context: "business.businessDescription"`.
- **tasks-seq**: generate completed in 10.2min. Plan accepted on attempt 0 (52.0s); all three sequential tasks succeeded (`core-theme`, `setup-flow`, `integration`) and merged into `f8f3614d51170dd801d9ea0e7b998084ceee654d`; gates passed all checks; capture, review, and promote passed. Worktree clean with `11 files changed, 1772 insertions(+), 73 deletions(-)`. Feedback iteration 2 failed at requirement enrichment after 162s with `enrichment response failed schema validation: requirement.scope.pages[0] must be an object`.
- **tasks-par**: generate failed in 8.0min. Plan accepted on attempt 0 (154.6s). Attempt 0 ran all three tasks in parallel and merged them to `66b5b419bdce991d14d4ea2f306362d60e6f606e`, but gates failed `vitest run`: `frontend/lib/app/setup.test.ts` had 1 failing test out of 9 (tsc and next build passed). Retry attempt 1 had all three tasks edit `frontend/lib/app/setup.ts`; the parallel cherry-pick merge conflicted on that file, the worktree was reset to `66b5b419bdce991d14d4ea2f306362d60e6f606e`, and the iteration paused at implement attempt 1 with no version recorded. Feedback did not run.

H-08 plan-contract samples were recorded for all three arms: every plan was accepted on attempt 0, with 0 corrections and 0 altered decisions. The harness clamp reported `harnessAdjustedFields: ["protectedPaths"]` in each arm. The enforced-repair path was not triggered in this run, so this run exercises first-attempt acceptance only.

The capture-contract fix worked for `/orgs/[orgId]/app/setup` in both arms that reached capture: legacy and tasks-seq passed capture and promote. Remaining observed blockers are requirement-enrichment grounding/schema failures in the feedback iteration and the parallel-retry merge conflict after a gate failure in `tasks-par`.

Raw per-arm artifacts and H-08 JSONL files remain in WSL at `/root/veyra-builder-bench/data/benchmark/2026-12-25-deepseek-demo-03/`.
