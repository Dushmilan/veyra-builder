# VEYRA Builder Latency SLOs

Revised latency targets after the audit #1–#11 reliability merge.

| Metric | p50 target | p95 target | Hard cap / guard |
| --- | --- | --- | --- |
| Plan stage | 240s (4m) | 300s (5m) | `BUILDER_PLAN_TIMEOUT_MS`, default 5m |
| Implement stage | 480s (8m) | 900s (15m) | `BUILDER_IMPLEMENT_TIMEOUT_MS`, default 20m |
| Review stage | 120s (2m) | 240s (4m) | `BUILDER_REVIEW_TIMEOUT_MS`, default 5m; 4m review idle watchdog; `BUILDER_REVIEW_MAX_TOOL_CALLS=8` |
| Active pipeline (completed iterations) | 900s (15m) | 1500s (25m) | Time-to-approval, excluding human pause waits |

Implementations are measured per iteration per stage; `perf-report.ts` and `formatPerfReport` include a `Latency SLOs` section using `evaluateLatencySlo`. Human paused time is reported separately (`timeBreakdown` / total wall) rather than hidden inside active latency.

## Latency controls

- **Default models**: plan `opencode-go/glm-5.3`, implement `opencode-go/deepseek-v4.1-flash`, review `opencode-go/deepseek-v4.1-flash`. Override with `BUILDER_PLANNER_MODEL`, `BUILDER_AGENT_MODEL`, `BUILDER_REVIEW_MODEL`.
- **Deterministic acceptance fail-fast**: when deterministic acceptance checks fail, the review stage skips the vision LLM call and returns synthetic blocking defects `A1..` directly to the correction/escalation path. Promote/override safety remains fail-closed.
- **Vision-only bounded review**: review prompt forbids repository tools/shell/search; `BUILDER_REVIEW_MAX_TOOL_CALLS` (default 8, 0 disables) terminates a review turn that exceeds its tool budget with status `stagnation`.
- **Implement guardrails**: implement remains long-running (20m cap) but prompt-level guardrails require staying targeted, avoiding whole-repository exploration/repeated reads/repeated failing commands, making the first edit early, making minimal in-scope edits, and committing promptly. `BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT` defaults to 40 (0 disables) so new-app implementations have enough read budget before their first edit.
- **Transient pause handling**: `BUILDER_TRANSIENT_RETRY_MAX` (default 0 = disabled, opt-in) bounds automatic resume after transient provider/network/timeout pauses to at most N failed stage rows for the same iteration+attempt+stage. `BUILDER_TRANSIENT_RETRY_BACKOFF_MS` sets the wait before resuming (default 1500ms, 0 allowed). Acceptance failures, worktree/gate/scope failures, escalations, and completed/cancelled iterations are never auto-resumed. If resume fails or retries are exhausted the iteration stays paused at its original resume point for explicit operator resume. Boot recovery continues to pause stranded running iterations and never auto-resumes.
- **Monitoring**: `npx tsx scripts/perf-report.ts` prints stage timings, agent outcomes, first-edit latency, and the Latency SLO table; failed/guard-killed runs retain status, duration, usage coverage, tool/edit counts, and error text.
