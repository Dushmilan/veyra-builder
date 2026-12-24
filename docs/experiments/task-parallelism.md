# Pipeline Redesign Benchmark Controls (P0–P2)

This note documents the switches and artifact fields needed to benchmark the
implement-stage redesign without changing defaults or mixing arms.

## Arms and configuration

| Dimension | Flag | Values | Default |
| --- | --- | --- | --- |
| Implement dispatch | `BUILDER_IMPLEMENT_MODE` | `tasks` (decomposed contract tasks), `legacy` (single call) | `tasks` |
| Task isolation | `BUILDER_TASK_PARALLEL` | `on` / `off` | `off` (sequential turns in org worktree) |

Programmatic overrides for tests/scripts:

- `PipelineDeps.implementMode?: "tasks" | "legacy"`
- `PipelineDeps.taskParallelism?: "on" | "off"`

Use one worker/process per arm (or restart the worker after switching env
vars) so a controlled run never mixes arms. Phase 0 controls (toolchain
preflight, canonical app-spec materialization, validation classification,
checkpoints) run before implement in every arm.

### Parallel eligibility and fail-closed behavior

When `BUILDER_TASK_PARALLEL=on`:

1. Deterministic setup runs first in the org worktree (reset for corrections,
   preflight, and on `generate` the canonical app-spec materialization is
   committed as a deterministic setup commit so every task worktree starts
   from the same tree).
2. One linked git worktree + temporary branch is created per task off that base
   (`data/task-worktrees/<slug>/iteration-<id>/attempt-<n>/<slug>-i<id>-a<n>-t<index>-<taskId>`).
   Each task turn uses an isolated agent HOME
   (`data/agent-home/tasks/<slug>/iteration-<id>/attempt-<n>/<index>-<taskId>`).
3. Task turns run concurrently. Successful task commits are applied in original
   task order with `cherry-pick --no-commit` and committed as one linear
   single-parent implement commit, so scope/diff gates see every task's paths.
   Task commits are pinned under
   `refs/veyra/task-commits/<slug>/iteration-<id>/attempt-<n>/<index>-<taskId>`.
4. Task worktrees and temporary branches are removed after success or failure.
   A failed task's dirty worktree is snapshotted under
   `refs/veyra/snapshots/.../task-<index>-<taskId>-<stamp>` before cleanup.

Sequential fallback is explicit and recorded in the implement artifact
`taskParallelism.fallbackReason`:

- single task / legacy single-call mode
- org worktree was not clean before implement (for example a fresh attempt 0
  with a user's uncommitted baseline)
- org worktree is missing or not a git checkout

Worktree creation and merge conflicts fail closed (iteration pauses as an
infra failure); merge conflicts restore the org worktree to the task base and
record `taskParallelism.mergeError` / `conflictPaths`. Do not flip the default
from benchmark results without a separate change.

## Artifact and telemetry fields for measurement

Implement stage artifact (`iteration_stages.artifact_json`):

- `implementMode`, `taskCount`, `decomposed`, `commitSha`, `tasks[]`
  (`runId`, `taskId`, `index`, `commitSha`, context/prompt chars, usage,
  telemetry, artifact path)
- `taskParallelism` when the flag is on: `requested`, `engaged`, `baseSha`,
  `setupCommitSha`, `mergeCommitSha`, `appliedTaskIds`, `skippedTaskIds`,
  `taskCommitRefs`, `cleanup`, and failure fields (`fallbackReason`,
  `mergeError`, `conflictPaths`, `taskWorktreeSnapshots`)

Per-task rows (`iteration_task_runs`, queried by `iterationId` + `attempt`) and
JSON artifacts (`data/task-runs/<iterationId>/attempt-<n>/`) hold task status,
commit, duration, tokens, tool/edit/mutation counters, context/prompt chars,
and structured test descriptors. Gates artifacts retain `taskRunIds`.

## Benchmarking: keep the hypotheses separate

Freeze the task set and pins (model, timeouts, budget, brief, feedback, base
commit, planner contract). For paired runs, keep the planner contract fixed and
change only the implement arm/flag.

1. **Hypothesis A — reliability / correctness (read first):**
   completed vs paused/escalated, gates pass/correction counts, scope
   violations, review blocking defects, correction attempts, merge/fallback
   failures, task failure counts, and whether failures leave clean worktrees.
2. **Hypothesis B — speed / efficiency (only if A is non-inferior):**
   wall-clock and per-stage duration, sum of task-turn durations, agent tokens,
   prompt/context characters, tool/edit counts.

Quality outcomes take precedence over latency/token savings. Record fallback
runs separately from engaged-parallel runs (`taskParallelism.engaged`).

## Automated coverage

- `lib/task-worktrees.test.ts`: isolated linked worktrees, validation, ordered
  linear merge, conflict restore, deterministic setup commit, cleanup.
- `worker/pipeline.test.ts` (`P1 ...`, `P2 parallel task worktrees`):
  decomposed sequential turns, legacy control arm, task telemetry/artifacts,
  concurrent isolated worktrees + merge + cleanup, dirty-baseline fallback, and
  failed-task snapshot/pause behavior.
