# Harness Evolution

## 1. Bounded autonomy and progress checkpoints

`lib/learning/progress.ts` provides deterministic tool classification
(read/search/edit/exec/validation) and progress signals collected in `worker/agent.ts`
during each agent turn. `evaluateProgress` yields a checkpoint phase
(`exploration`, `planning`, `implementation`, `validation`, `blocked`) with optional
recovery hint; `classifyStagnation` maps a fired stagnation guard to either
`no_mutation_progress` (recovery: replan with contract scope and edit early) or
`slow_or_unsafe_progress`.

The existing hard stagnation/tool-call/timeout guards remain the stop mechanism and
their behavior is unchanged. Progress checkpoints are attached to `AgentResult.progress`
and thrown errors for observability/capture. Thresholds can be tuned with
`BUILDER_PROGRESS_MAX_READS` and `BUILDER_PROGRESS_MAX_SEARCHES`.

## 2. Structured contracts and bounded discovery repair

- `lib/learning/contract-errors.ts` normalizes contract validation output into
  structured issues with repairability classification and builds a fenced repair
  instruction.
- `worker/discovery.ts` now supports opt-in bounded repair for invalid discovery
  blueprints. Default is **off** (`BUILDER_DISCOVERY_REPAIR` unset), preserving existing
  fail-closed behavior. When enabled (`on`/`true`/`1`/`yes`), a repairable contract error
  can trigger up to `BUILDER_DISCOVERY_REPAIR_ATTEMPTS` (default 1, max 3) retries with
  the structured issue list; non-repairable/security/scope violations are never retried.
  Exhausted retries rethrow the last contract error.
- Existing planner enforced-repair restrictions (`lib/plan-contract-repair.ts`) and
  discovery fidelity audit loop were not weakened.

## 3. Deterministic execution identity and workspace isolation

`lib/learning/isolation.ts` provides deterministic `createExecutionIdentity` and
`checkExecutionIsolation` that rejects shared DB/mirror/worktree/home paths and
overlapping data directories, and verifies existing worktrees contain `.git`;
`compareMaterializedFiles` detects canonical materialization conflicts/missing files.
These are reusable validation helpers; R-006 admission/enforcement scopes remain
`inactive` by default and unchanged.

## 4. Independent application evaluator

`lib/app-evaluator.ts` defines `APP_TEST_PLAN_VERSION = 1` with a strict deterministic
plan schema (`validateEvaluationTestPlan`) supporting steps:
`goto`, `expectText`, `expectSelector`, `expectUrl`, `fill`, `click`, `select`,
`expectValue`, `setViewport`, and `api` assertions, plus optional `seedRows`,
`expectedState`, `stateProbe` and always-run `cleanup` steps.

`runEvaluationTestPlan` executes against a `EvaluatorPage` plus `fetch`, records step
results, stops main steps on first failure, still runs cleanup, appends a state probe
and returns a structured report. `worker/app-evaluator.ts` adapts this to Playwright
Chromium (`runAppEvaluationInBrowser`), and `lib/learning/app-evaluation-store.ts`
persists results to `app_evaluations` linked to preview version/iteration/experience.

## 5. Regression fixtures from R-008 and benchmark evidence

`lib/learning/fixtures/harness-regression-cases.json` preserves observed failure
classes (invalid `groupBy`, malformed filter, 61-call no-edit stagnation, wall-clock
timeout, review idle timeout, Windows sandbox command resolution, harness snapshot
`no such column`, materialization conflict, workspace contamination, capture preflight
infrastructure, discovery operator-decision requirement). Each fixture is classified
deterministically by `classifyFailure` and non-agent domains are asserted
non-attributable in `lib/learning/harness-regression.test.ts`.

Fixture provenance is existing frozen R-008 Phase 4 evidence and the DeepSeek
benchmark demo-01 report; fixtures are classification assertions only. No R-008 cells
were re-run and no frozen artifacts were edited.
