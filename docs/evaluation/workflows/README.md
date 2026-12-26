# Independent workflow evaluation fixtures

These fixtures are owned by the evaluator, not by the generation agents. They are never included in planner, implementer, reviewer, or enrichment prompts, and they do not import the implementation agent's tests.

Each fixture is an `app-evaluator-1` test plan (`lib/app-evaluator.ts`) with:

- `steps`: deterministic browser/API actions on the running application.
- `dbAssertions`: SQL assertions over the org database, executed through an injected `dbProbe` after the steps pass. `scripts/evaluate-workflows.ts` runs each query inside `BEGIN TRANSACTION READ ONLY` (30s statement timeout, always rolled back); the plan validator only screens obvious non-SELECT syntax.
- `${orgId}`, `${email}`, `${password}` placeholders substituted by `scripts/evaluate-workflows.ts` at run time (after JSON parsing, so values with quotes/backslashes are safe).

Run against a live serving harness started by `scripts/preview-serve.ts`:

```
npx tsx scripts/preview-serve.ts start --run-root <run-dir> --sha <version-sha> \
  --api-bin <go-api-binary> --slug bench-legacy --clean-seed \
  --state-file <run-dir>/preview-serve.json \
  --verify-email <email> --verify-password <password>

npx tsx scripts/evaluate-workflows.ts \
  --state-file <run-dir>/preview-serve.json \
  --fixture docs/evaluation/workflows/copper-kettle-wholesale-v2.json \
  --db-url postgres://builder:builder@127.0.0.1:5440/bop_org_bench_legacy \
  --email <email> --password <password> \
  --out <run-dir>/workflow-evaluation.json
```

The runner accepts repeated `--fixture` flags or `--fixture-dir` to evaluate every fixture in one run (duplicate fixture `id` values are rejected) and writes a `workflow-evaluation-run-1` bundle (`reports`, `summary`). With `--baseline <previous-run.json>` it adds a `workflow-regression-1` comparison (`lib/workflow-regression.ts`): new failures and resolved failures per plan, deterministic `reportDigest`. Report-level failures with zero failed steps (e.g. validation errors) are compared as `report:<message>` checks. A detected regression exits non-zero for CI/reporting, but evaluation remains evaluation-only and is never mixed with H-08 structural metrics or benchmark gate pass/fail.

With `--record` (plus `--builder-db <path>`, `--slug` or `--organization-id`, optional `--version-id`/`--iteration-id`; numeric ids are validated as positive integers and `--record` requires an org id or slug) each report is stored through `lib/learning/workflow-evaluation.ts`: one `app_evaluations` row with its report artifact and one deterministic `experience_runs` row (`stage=workflow_evaluation`, `agent=application_evaluator`) carrying failed step/assertion labels and the regression summary. Minimal-feed decision: workflow failures do not auto-create knowledge entries, strategy proposals, or prompt changes; operators inspect them through existing evaluation/learning tables. Pipeline review stages can opt into the same report via `PipelineDeps.workflowRegression`, which records the result on the review artifact and never blocks promotion; the hook is bounded by `BUILDER_WORKFLOW_REGRESSION_TIMEOUT_MS` (default 300000 ms) and a timeout is recorded as `workflowRegressionError`.

Login requests transparently retry twice on HTTP 429 using `Retry-After` (or `BUILDER_LOGIN_RETRY_DELAY_MS`, fallback 60s). Each fixture still performs its own browser login, so when running several fixtures back-to-back against an auth rate-limited environment, space runs or keep fixture counts small. `preview-serve.ts` state files record the API/Next command paths used to verify PIDs before stopping them (`stop`, or a subsequent `start`); legacy state files without those fields are skipped rather than signalling possibly-reused PIDs, and occupied ports fail closed.

A scenario becomes a hard gate only after it is calibrated against multiple generated versions.
