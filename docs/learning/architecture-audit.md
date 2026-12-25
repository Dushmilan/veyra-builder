# VEYRA Self-Improving Agent System — Architecture Audit

Scope: additive implementation on `master` at `1973465` (uncommitted work tree).
No frozen experiment artifacts were modified and no frozen cells were re-run.

## 1. Baseline architecture (before this change)

### 1.1 Agent roles and stages

- **Discovery / blueprint** (`worker/discovery.ts`): business brief + profile -> App
  Blueprint v1/v2 via model calls with needs-fidelity audit, bounded repair turns,
  provenance normalization and contract validation (`lib/app-spec-contract.ts`,
  `lib/customization-brief.ts`).
- **Planning** (`worker/pipeline.ts`, `lib/task-plan.ts`, `lib/contracts.ts`): emits a
  `TaskContract` validated by schema and target vocabulary; invalid plans go through a
  bounded structured correction path with enforced field preservation
  (`lib/plan-contract-repair.ts`, `lib/plan-contract-stability.ts`).
- **Implementation** (`worker/pipeline.ts`, `worker/agent.ts`): one `runAgent` call per
  attempt (default `legacy` mode, or opt-in sequential/parallel task decomposition via
  `BUILDER_IMPLEMENT_MODE=tasks` / `BUILDER_TASK_PARALLEL=on`), followed by deterministic
  gates and acceptance checks.
- **Review** (`worker/review.ts`, `worker/capture-review.ts`): captures candidate screens
  and LLM review with blocking defects and structured reason classes.
- **Supporting controls already present**: toolchain preflight, app-spec
  materialization conflict detection, durable checkpoints, isolated task worktrees,
  R-005/R-006 decision-state verification contract and defaults (`inactive`).

### 1.2 Persistent storage

- Single SQLite store `data/builder.db` with forward-only migrations under
  `migrations/` (latest baseline `000025`). Key tables include `organizations`,
  `preview_versions`, `agent_runs`, `agent_traces`, `iterations`, `pipeline_stages`,
  spec/provenance tables, R-006 decision/authorization/checkpoint tables.
- Content-addressed or workspace artifacts live under `data/` and git worktrees.

### 1.3 Observed learning-relevant gaps

1. Run outcomes existed in `agent_runs` and pipeline stage rows, but there was no
   normalized execution record that links role, agent, strategy version, failure class,
   progress signals and artifact digests across stages.
2. No durable, scoped knowledge repository (agent / shared engineering / business) and
   no bounded retrieval with tenant isolation.
3. Strategy/prompt evolution had no registry, independent evaluation gate, promotion
   ledger or rollback history; prompts were static code.
4. Agent tool streams exposed stagnation stops but no semantic progress checkpoint or
   structured recovery classification.
5. Invalid discovery blueprints were rejected fail-closed, but there was no bounded,
   opt-in structured repair policy output and no normalized contract-boundary report.
6. No independent application evaluator independent of the implementation agent, and
   no repeatable deterministic test-plan format with cleanup and version-linked
   evidence.
7. Known failure classes from R-008 / benchmark evidence (invalid `groupBy`, malformed
   filter, 61-call no-edit stagnation, timeouts, sandbox resolution failures,
   materialization conflicts, harness snapshot schema mismatch, workspace
   contamination) were not preserved as regression fixtures.

## 2. Preserved boundaries and non-goals

- Existing roles, stage ordering, customer approval boundaries, baseline/git worktree
  preservation, App Spec v1 architecture, tenant isolation and R-006 security boundaries
  are unchanged.
- Learning defaults are conservative: experience capture is on (and best-effort),
  analysis/retrieval/promotion are explicit operator/CLI actions; retrieval injection,
  discovery repair and strategy prompt appendices default off/empty. Baseline strategy
  `1.0.0` has an empty appendix, so existing prompts remain byte-identical.
- Business-scope knowledge is schema-enforced (`organization_id NOT NULL` for business;
  `NULL` otherwise) and retrieval filters organization before scoring.
- Infrastructure, environment, evaluation and unclassified failures are never marked
  agent-attributable and never produce lessons.
- Frozen R-005/R-006/R-008 artifacts are read-only; R-008 Phase 4 cells were not run.
