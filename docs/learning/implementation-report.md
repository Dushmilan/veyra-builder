# Implementation Report — Phases, Verification, Limitations

Base: `master` at `1973465`, uncommitted working tree. No commits or pushes.
Model selected by owner for this deterministic test run: DeepSeek v4.1 Flash
(`opencode-go/deepseek-v4.1-flash`); no new tests make model/API calls.

## Phase 1 — Persistent experience infrastructure and capture

- Added migrations `000026_learning_experience.sql` (`experience_runs`,
  `experience_events`, `experience_artifacts` with immutability/append-only triggers).
- Added `lib/learning/{util,redact,artifacts,experience,classify}.ts`.
- Wired best-effort capture wrapper in `worker/agent.ts`, deterministic stage capture
  in `worker/pipeline.ts` and `worker/discovery.ts`.
- Risks/mitigations: capture failures swallowed; finished records immutable; secret
  redaction before artifact write; missing token values remain NULL.

## Phase 2 — Knowledge and retrieval

- Added `000027_learning_knowledge.sql` and `lib/learning/{knowledge,analyzer,retrieval}.ts`.
- Deterministic analysis and repeated-evidence candidate extraction; scoped knowledge
  with schema-enforced organization boundaries; conflict detection and supersession;
  bounded retrieval with stopword handling, token budget, retrieval logging and
  untrusted-block prompt fencing.
- Retrieval injection defaults off (`BUILDER_LEARNING_RETRIEVAL=on` to enable).

## Phase 3 — Strategy lifecycle

- Added `000028_learning_strategies.sql`, `lib/learning/{strategies,lifecycle}.ts`.
- Baseline `1.0.0` per agent with empty prompt appendix; candidate creation; explicit
  independent evaluation runner; promotion requires stored passing evaluation with zero
  regressions and matching candidate version; rejection and rollback recorded in
  promotion history; `worker/agent.ts` applies active appendix.
- Added operator CLI `scripts/learning.ts`.

## Phase 4 — Harness evolution and app evaluator

- Added progress checkpoints/signals (`lib/learning/progress.ts`, wired in
  `worker/agent.ts`), contract boundary reports and opt-in discovery repair
  (`lib/learning/contract-errors.ts`, wired in `worker/discovery.ts`), isolation
  helpers (`lib/learning/isolation.ts`), independent app evaluator
  (`lib/app-evaluator.ts`, `worker/app-evaluator.ts`, `000029_app_evaluations.sql`,
  `lib/learning/app-evaluation-store.ts`).
- Added regression fixtures and tests (`lib/learning/fixtures/harness-regression-cases.json`,
  `lib/learning/harness-regression.test.ts`).

## Verification results

- `npx tsc --noEmit`: clean.
- New tests: `lib/learning/learning.test.ts` (13), `lib/app-evaluator.test.ts` (6),
  `lib/learning/harness-regression.test.ts` (4) = **23 passed / 0 failed**.
- `worker/discovery.test.ts`: **35 passed / 0 failed** (includes new opt-in repair test;
  default-off rejection preserved).
- `worker/pipeline.test.ts` + `worker/iterations.test.ts` + `worker/generate.test.ts`:
  **133 passed / 1 failed**; the single failure is the pre-existing Windows path-split
  assertion at `worker/pipeline.test.ts:962` (candidate shot path `split("/").pop()` on
  backslashes).
- `worker/agent.test.ts` + `lib/contracts.test.ts` + `worker/review.test.ts` +
  `worker/discovery-contract.test.ts`: those four suites passed (115 tests); all 34
  `worker/agent.test.ts` failures are pre-existing Linux-environment dependencies on
  Windows (`bwrap`/sandbox command resolution, `prlimit`/`sh` missing, POSIX mode
  assertions), not related to the learning wrapper.
- CLI smoke on temporary DB (`scripts/learning.ts status`, `verify`, `metrics`):
  baseline strategies present with empty appendix, zero knowledge/proposals, metrics
  JSON returned, exit code 0 for commands.
- No R-008 cells re-run; no frozen R-005/R-006/R-008 artifacts modified;
  R-006 enforcement defaults remain inactive.

## Known gaps and limitations

1. **Source-grounded planning**: the existing planner contract and affectedPages
   validation remain the grounding boundary; no new source-citation schema field was
   added. A future additive contract extension could require source references with
   deterministic validation.
2. **Discovery repair** is opt-in and bounded; the live model behavior under repair is
   not evaluated (no model calls authorized).
3. **Strategy evaluation** uses deterministic fixture-style tasks and an operator-run
   runner module; no live-model evaluation harness/workload is wired yet, and model
   call approval/selection is manual by design.
4. **Retrieval relevance** is deterministic token overlap (no embeddings); stopword
   filtering and role/agent/org filtering bound noise but semantic matching is limited.
5. **App evaluator** runs arbitrary page/API plans deterministically; plan authoring
   and seed fixture generation are callers' responsibility, and Playwright browser
   availability remains an environment dependency.
6. **Progress checkpoints** are observability/recovery guidance; hard guard behavior is
   unchanged and recovery hints are not yet automatically fed back into a retry prompt.
7. **Capture default on** adds small DB/artifact writes per agent turn; metrics report
   overhead, and env flags disable capture if needed.
8. **Pre-existing Windows test environment failures** in `worker/agent.test.ts` and the
   pipeline screenshot path assertion remain upstream baseline issues.

## Update 2026-12-28 — automatic maintenance and persistence

- Added `lib/learning/maintenance.ts` (deterministic analysis + lesson extraction at
  pipeline terminal boundaries, `BUILDER_LEARNING_MAINTENANCE=off` disables) and
  `lib/learning/persistence.ts` (portable snapshot v1 across isolated DBs; excludes
  experience/analysis/artifact tables).
- `worker/pipeline.ts` now calls `finalizePipelineRun` at run completion, refusal,
  failure, resume, and override boundaries. The benchmark imports/exports per-arm
  snapshots under `data/learning/benchmark-arms/<arm>.json` and records a `learning`
  summary in arm results/report. `scripts/learning.ts` adds `maintain`, `export`,
  `import`, and `status.summary`.
- Evaluation and strategy promotion remain explicit operator actions; no model calls
  occur in maintenance or snapshot persistence.
- Tests: `lib/learning/maintenance.test.ts` (4 passed), `lib/learning/learning.test.ts`
  (13), `lib/domain-architecture/domain-architecture.test.ts` (27),
  `worker/domain.test.ts` (7), `worker/generate.test.ts` (7),
  `worker/iterations.test.ts` (23), `worker/pipeline.test.ts` (116/117 with
  `--testTimeout=30000`; single remaining failure is the pre-existing Windows
  path-split assertion). `npx tsc --noEmit` clean; CLI `maintain`/`export`/`status`
  smoke on a temp DB exit 0.
