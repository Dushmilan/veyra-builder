# Pipeline benchmark — 2026-12-26-deepseek-demo-legacy-domain-arch

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Arms run sequentially, one isolated DB/data dir per arm, same demo brief/baseline, identical feedback item.

Selected implementation configuration: legacy-only research mode; implementMode=`legacy`, taskParallelism=`off`. Run arms: legacy (implementMode=legacy, taskParallelism=off). Token budget: 1000000000.

Serving-layer disclosure: per-org Postgres provisioning, preview-DB seed, candidate staging/promotion, screenshot capture, candidate spec-apply, and vision review are deterministic fakes (arm-invariant); plan, implement, validation gates, scope checks, and version recording are the real production paths.

Feedback: “Two changes to the wholesale app: (1) On the dashboard, add a 'Low stock' panel listing coffee products priced under 20 per kilogram, showing each product's roast level. (2) On the customers list, add a search box that filters customers by business name as you type, and show the matching count. Keep everything else unchanged.”

## Hypothesis A — reliability/correctness (read first)

| Arm | Generate | Feedback iteration | Implement mode (gen / iter) | Decomposed | Parallel engaged | Gate failures (gen / iter) | Implement attempts (gen / iter) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| legacy | completed (8.2min) | failed (1.0min) | legacy / — | gen=—, iter=— | — | 0 / 0 | 1 / 0 |

## Hypothesis B — speed/efficiency (only meaningful if A is non-inferior)

| Arm | Generate wall | Iteration wall | Total agent duration | Total tokens (in/out) | Tool calls | Edit calls |
| --- | --- | --- | --- | --- | --- | --- |
| legacy | 8.2min | 1.0min | 8.7min | 213011 / 29998 | 64 | 6 |

## Per-arm errors

- **legacy**: generate ok; feedback requirement enrichment failed: evidence is not grounded in the collected context: "app-spec.navigation"

Raw per-arm artifacts (stages, agent runs, task runs, worktree state) are in each arm's `result.json` next to this report's run directory.

## Corrections and interpretation

- **Generate completed:** version 1 active at `a9e9bfa4d7e7d26af075483ce2e747d6f4961d07` (8.2min, clean worktree, 12 files changed, 2107 insertions / 143 deletions). Gates passed with 0 failures.
- **Feedback iteration did not reach planning:** requirement enrichment ran for 1.0min (60.7s) and failed grounding on `"app-spec.navigation"` before plan/implement/gates, so the failure is a requirement-enrichment grounding stop, not an implementation or gate failure. Total recorded agent usage: 213,011 input / 29,998 output tokens; 64 tool calls, 6 edit calls (plan, implement, enrich).
- **Model usage:** all 3 recorded agent runs used `opencode-go/deepseek-v4.1-flash` only.
- **Domain-driven mode:** opt-in `BUILDER_DOMAIN_DRIVEN_MODE` was not enabled for this benchmark run; the default legacy pipeline ran.
- **Preview:** version 1 served from `/root/veyra-builder-bench/data/benchmark/2026-12-26-deepseek-demo-legacy-domain-arch/preview-serve.json`; login verified (`rosa.diaz@copper-kettle-coffee.example.com`).
