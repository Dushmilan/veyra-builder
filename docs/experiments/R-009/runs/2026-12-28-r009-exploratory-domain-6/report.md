# Pipeline benchmark — 2026-12-28-r009-exploratory-domain-6

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Arms run sequentially, one isolated DB/data dir per arm, same demo brief/baseline, identical feedback item.

Selected implementation configuration: legacy-only research mode; implementMode=`legacy`, taskParallelism=`off`. Run arms: legacy-domain (implementMode=legacy, taskParallelism=off, domainDriven=on). Token budget: 1000000000.

Serving-layer disclosure: per-org Postgres provisioning, preview-DB seed, candidate staging/promotion, screenshot capture, candidate spec-apply, and vision review are deterministic fakes (arm-invariant); plan, implement, validation gates, scope checks, and version recording are the real production paths.

Feedback iteration: skipped for all arms (generate-only run).

## Hypothesis A — reliability/correctness (read first)

| Arm | Generate | Feedback iteration | Implement mode (gen / iter) | Decomposed | Parallel engaged | Gate failures (gen / iter) | Implement attempts (gen / iter) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| legacy-domain | completed (13.5min) | not run (—) | legacy / — | gen=—, iter=— | — | 0 / 0 | 1 / 0 |

## Hypothesis B — speed/efficiency (only meaningful if A is non-inferior)

| Arm | Generate wall | Iteration wall | Total agent duration | Total tokens (in/out) | Tool calls | Edit calls |
| --- | --- | --- | --- | --- | --- | --- |
| legacy-domain | 13.5min | — | 13.0min | 195011 / 59464 | 101 | 9 |

## Per-arm errors

- **legacy-domain**: generate ok; feedback not run

## Learning system (deterministic maintenance + persisted per-arm snapshot)

- **legacy-domain**: imported 2 knowledge/9 strategies; analyzed 0, new lessons 0; experiences 3, analyses 3, knowledge 2 ({"candidate":2}), non-baseline active strategies 0; snapshot /root/veyra-builder-bench/data/learning/benchmark-arms/legacy-domain.json

Raw per-arm artifacts (stages, agent runs, task runs, worktree state) are in each arm's `result.json` next to this report's run directory.
