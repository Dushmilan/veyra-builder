# Learning System Operations and Schema

## 1. Schema (migrations `000026`–`000029`)

### `000026_learning_experience.sql`
- `experience_runs`: normalized execution record keyed by `exp_*` id; organization,
  slug, iteration, stage, role, agent, task type, strategy version, model/provider,
  objective, input/knowledge refs, linked `agent_run_id`, status, outcome, failure
  class/code, token/tool/edit/mutation counters, timing and metadata. Immutable after
  `finished_at`; deletion disabled.
- `experience_events`: append-only sequence events per experience.
- `experience_artifacts`: content-addressed artifact index (`sha256`, bytes, path,
  kind, redaction flag), unique `(sha256, kind)`.

### `000027_learning_knowledge.sql`
- `knowledge_entries`: scoped knowledge with `scope IN ('agent','shared_engineering',
  'business')`, CHECK constraints enforcing business entries have an organization and
  non-business entries have none; roles/conditions/limitations/evidence/confidence/
  status/version/supersession/review fields.
- `knowledge_evidence`, `knowledge_status_history`, `knowledge_retrieval_log`,
  `learning_analyses`.

### `000028_learning_strategies.sql`
- `agent_strategies`: versioned strategy content (`promptAppendix`, `policy`, prompt
  template metadata), content hash, status (`candidate`, `active`, `superseded`,
  `rolled_back`, `rejected`), parent version.
- `learning_proposals`: observed problem, evidence refs, root-cause hypothesis,
  proposed change, expected benefit, potential regressions, evaluation methodology,
  cost estimate, base/candidate version, status.
- `strategy_evaluations`: base vs candidate per-task results, aggregate metrics,
  regression flag, pass flag, cost JSON.
- `strategy_promotions`: promotion/rollback history with actor, reason, versions.

### `000029_app_evaluations.sql`
- `app_evaluations`: version-linked independent test-plan run result (`ok`, step/
  failure counts, `failure_count`, evidence JSON, organization, iteration, experience).

All migrations are forward-only and applied by the existing migration runner.

## 2. Capture

- `startExperience` / `finishExperience` / `recordExperienceEvent` / `storeExperienceArtifact`.
- `captureStageOutcome(...)` is the lightweight path for deterministic stages
  (plan schema failure, preflight, materialization, gates, acceptance, review,
  discovery failures/operator-decision blocks).
- Capture is enabled by default; `BUILDER_LEARNING_CAPTURE=off` disables capture,
  `BUILDER_LEARNING=off` disables all learning behavior.
- Artifacts: `data/learning/artifacts/<sha256>` (overridable through existing
  `BUILDER_DATA_DIR`); redaction covers tokens/keys/bearer headers before hashing.
- Missing telemetry is stored as `NULL`, never fabricated as zero.

## 3. Analysis and lesson extraction

- `analyzePendingExperiences()` deterministically classifies finished runs without
  analyses into `learning_analyses` (domain, code, rationale, confidence).
  `diagnoseUnclassifiedWithModel(experienceId, runner)` is an explicit, cached optional
  hook; nothing in the normal pipeline calls a model for analysis.
- `extractLessons({ minFailureOccurrences = 2, minSuccessOccurrences = 3 })` creates
  `candidate` knowledge entries keyed by `auto:<agent>:<taskType>:<code>` (or
  `auto-success:...`) from repeated evidence only. Non-agent domains are skipped.
  Re-running is deduplicated; a single failure never creates a lesson.
- Current deterministic classification codes include: `sandbox_command_unresolved`,
  `snapshot_schema_mismatch`, `materialization_conflict`, `workspace_state_invalid`,
  `evaluation_infrastructure`, `budget_exhausted`, `infra_network`,
  `tool_interface_failure`, `requirement_information_gap`, `toolchain_infra_unavailable`,
  `evaluation_assertion_failure`, `invalid_blueprint_contract`,
  `invalid_structured_output`, `agent_stagnation`, `agent_timeout`, plus
  `unclassified` (never agent-attributable).

## 4. Knowledge lifecycle

- Statuses: `candidate`, `under_evaluation`, `validated`, `promoted`, `rejected`,
  `superseded`.
- `createKnowledgeEntry` computes a content hash and records initial status history;
  `setKnowledgeStatus` enforces transitions and records actor/reason;
  `supersedeKnowledgeEntry` links replacement via `supersedes_id`; conflicts across
  active entries in the same scope/agent/category are reported by
  `detectKnowledgeConflicts`.
- Retrieval (`retrieveKnowledge` / `injectKnowledgeIntoPrompt`): defaults to only
  `validated`/`promoted`; inclusive candidate flag exists for evaluation use only.
  Filters by role, agent, scope and organization; scores token overlap with stopword
  filtering; returns bounded top-K within a token budget (defaults 600 tokens / 5
  entries); logs retrieval with query hash and returned ids; fences the block as
  untrusted data.
- Retrieval injection into prompts is **off by default**; enable with
  `BUILDER_LEARNING_RETRIEVAL=on` (optional `BUILDER_LEARNING_RETRIEVAL_BUDGET_TOKENS`,
  `BUILDER_LEARNING_RETRIEVAL_MAX_ENTRIES`,
  `BUILDER_LEARNING_RETRIEVAL_INCLUDE_CANDIDATES=true` for experiments only).

## 5. Strategy lifecycle and operator CLI

1. Inspect: `npx tsx scripts/learning.ts status`.
2. Analyze/extract: `... analyze`, `... extract [--min 2]`.
3. Propose: `... propose <knowledgeId> [--agent planning]` creates a candidate
   strategy version and a `proposed` proposal. Live prompts are unchanged.
4. Evaluate: `... evaluate <proposalId> --runner-module <path>` runs an independent
   runner module exporting `async function runner(request)` against base and candidate
   on the evaluation tasks. Default gate requires strictly higher success rate and zero
   regressions from base-passed tasks. Results and extra token cost are stored.
5. Promote: `... promote <proposalId> <evaluationId> --actor <name>` only succeeds if
   the stored evaluation belongs to the proposal, passed, had zero regressions, and
   matches the candidate version. Activation is recorded in `strategy_promotions`.
6. Reject / rollback: `... reject <proposalId>`, `... rollback <agent> <version> --actor <name> --reason <text>`.
7. Verify/metrics: `... verify` (artifact hash verification), `... metrics`.

Strategy resolution maps each role/stage to its agent (`planning`, `implementation`,
`review`, `correction`, `discovery`, plus stage-specific definitions in
`AGENT_DEFINITIONS`). Baseline version `1.0.0` has `promptAppendix: ""`, so
`applyStrategyAppendix(agent, prompt).prompt === prompt` until a candidate is promoted.

## 6. Automatic maintenance and persistence across runs

- `finalizeLearningBestEffort` runs at every pipeline terminal boundary
  (`runPipeline` success/refusal/error paths, resume, override, and initial
  generate) through `finalizePipelineRun` in `worker/pipeline.ts`. It calls
  deterministic `runLearningMaintenance()` (analysis + lesson extraction, no
  model tokens) and, when `BUILDER_LEARNING_STATE_PATH` is set, exports a
  portable learning snapshot to that path. Failures are swallowed and never
  mask pipeline outcomes.
- Disable maintenance with `BUILDER_LEARNING_MAINTENANCE=off` (or `0`, `false`,
  `disabled`); `BUILDER_LEARNING=off` disables all learning behavior.
- `lib/learning/persistence.ts` snapshot v1 carries portable state across
  isolated databases: `knowledge_entries`, `knowledge_evidence`,
  `knowledge_status_history`, `agent_strategies`, `learning_proposals`,
  `strategy_evaluations`, `strategy_promotions`. Experience runs, analyses,
  artifacts and retrieval logs are intentionally excluded because they describe
  one database's execution. Imports preserve ids, skip business knowledge whose
  organization does not exist, keep pre-existing ids, and supersede the current
  active strategy when an imported strategy is active.
- Benchmark arms import their snapshot at arm start and export it after the run
  under `data/learning/benchmark-arms/<arm>.json` (override with
  `--learning-state-dir` or `BUILDER_LEARNING_STATE_PATH`). Each arm keeps its
  own state file so arms stay isolated within a run, while repeated runs reuse
  the same arm's learned state. Result JSON and the run report include a
  `learning` summary.
- Operator CLI additions: `scripts/learning.ts maintain [--min 2]`,
  `export <path>`, `import <path>`, and `status` now includes
  `summary` (`learningStateSummary()`).

## 7. Cost controls

- Deterministic analysis/extraction/classification: zero model tokens.
- Retrieval defaults disabled and bounded by entries + tokens when enabled.
- Evaluation is operator-run with explicit runner; extra tokens recorded as
  `cost_json.extraTokens` and surfaced in metrics (`evaluationExtraTokens`).
- Metrics report capture overhead totals/average, execution token totals, retrieval
  counts/tokens, artifact counts/bytes/integrity failures, validated lesson count and
  `tokensPerValidatedLesson`.
