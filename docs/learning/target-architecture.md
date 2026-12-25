# Target Architecture Mapping

## 1. Objective -> implementation map

| Objective | Implementation | Durable state / wiring |
| --- | --- | --- |
| Self-improving every agent role (planning, implementation, review, discovery, correction) | `lib/learning/strategies.ts` (`AGENT_DEFINITIONS`, `resolveAgentForTurn`, active strategy lookup, prompt appendix application) | `agent_strategies`, `strategy_promotions`; `worker/agent.ts` wrapper resolves active strategy |
| Durable persistent learning data | `lib/learning/experience.ts`, `lib/learning/artifacts.ts`, `lib/learning/redact.ts` | `experience_runs` (immutable after finish), append-only `experience_events`, `experience_artifacts`; bytes in `data/learning/artifacts/<sha256>` with hash verification |
| Full learning lifecycle | `lib/learning/knowledge.ts`, `analyzer.ts`, `retrieval.ts`, `lifecycle.ts` | `knowledge_entries` + evidence/status history, `learning_analyses`, `learning_proposals`, `strategy_evaluations`; statuses candidate -> under_evaluation -> validated -> promoted, rejected/superseded |
| Harness evolution | `lib/learning/progress.ts`, `contract-errors.ts`, `isolation.ts`; `lib/app-evaluator.ts`, `worker/app-evaluator.ts` | Progress signals wired in `worker/agent.ts`; contract repair wired in `worker/discovery.ts`; evaluator evidence in `app_evaluations` |
| Business-specific application quality | Independent deterministic test-plan runner (`lib/app-evaluator.ts`) + Playwright adapter (`worker/app-evaluator.ts`); business-scope knowledge isolation | `app_evaluations` linked to preview version / iteration / experience |
| Cost-efficient learning | Deterministic classification/analysis/extraction, token-bounded retrieval, capture overhead metrics | `lib/learning/metrics.ts`, `knowledge_retrieval_log`, `learning_analyses.deterministic`, `scripts/learning.ts metrics` |

## 2. Module dependency shape

```
migrations 000026..000029
        |
lib/learning/util.ts -> redact.ts -> artifacts.ts -> experience.ts
                                             |
                         classify.ts -> analyzer.ts -> knowledge.ts
                                                        |
                                    retrieval.ts <-------+
                                                        |
strategies.ts <--- lifecycle.ts ----> promotion/rollback history
     |
worker/agent.ts (runAgent wrapper: capture, strategy appendix, optional retrieval)
     |
worker/discovery.ts / worker/pipeline.ts (stage outcome capture; bounded discovery repair)

lib/app-evaluator.ts -> worker/app-evaluator.ts -> lib/learning/app-evaluation-store.ts
scripts/learning.ts (operator CLI)
```

## 3. Runtime integration points

- `worker/agent.ts`: `runAgent` is a best-effort wrapper around `runAgentInternal`.
  It starts an experience, resolves the active strategy for the mapped agent, optionally
  retrieves bounded knowledge (`BUILDER_LEARNING_RETRIEVAL=on`), records redacted
  prompt/response artifacts, emits progress signals, and finishes with success/failure/
  timeout/stagnation status and telemetry (missing token values stay `NULL`). Any
  learning-store failure is swallowed so the agent turn is never broken by capture.
- `worker/discovery.ts`: captures discovery failures and unresolved operator-decision
  outcomes; optional bounded contract repair (`BUILDER_DISCOVERY_REPAIR=on`, max 3
  attempts, default off) retries an invalid blueprint with structured validator issues
  while keeping rejection fail-closed when disabled or exhausted.
- `worker/pipeline.ts`: captures deterministic stage outcomes (plan schema, implement
  preflight/materialization, gates pass/fail, acceptance failure, review failure).
- `worker/app-evaluator.ts`: Playwright adapter for `runEvaluationTestPlan`, persists
  reports through `recordAppEvaluation`.
- `scripts/learning.ts`: operator controls for status/analyze/extract/propose/evaluate/
  promote/reject/rollback/metrics/verify. Evaluation requires an explicit
  `--runner-module`, so the CLI itself never makes hidden model calls.

## 4. Invariants enforced by construction

1. Finished experience rows cannot be updated or deleted (SQLite triggers); events are
   append-only.
2. Artifacts are content-addressed by SHA-256 and verified on read.
3. Prompt/response artifacts pass deterministic redaction before persistence.
4. Only `agent_behavior` failures can become lessons; extraction requires repeated
   evidence (default >= 2 failures; >= 3 successes for positive lessons) and creates
   `candidate` entries only.
5. Knowledge conflicts are detected and surfaced for operator resolution; supersession
   keeps history.
6. Candidate strategies are never active until a stored `strategy_evaluations` row
   passed with no regression; promotion and rollback are recorded with actor/reason.
7. Retrieval only returns validated/promoted entries by default, enforces org business
   isolation, and fences injected text as untrusted reference data.
