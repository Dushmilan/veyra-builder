# Baseline-as-Reference Architecture Policy — Implementation Report

Date: 2026-12-26
Base: `master` at `1973465` (uncommitted worktree changes; no commit/push)
Policy version: `1.0.0`
Test model selection for this deterministic test run: DeepSeek v4.1 Flash
(`opencode-go/deepseek-v4.1-flash`). No live model/API calls were made.

## What changed

### Core policy (`lib/architecture-policy.ts`)
- Versioned policy constants: `BASELINE_REFERENCE_POLICY_VERSION = "1.0.0"`,
  artifact schema `veyra-architecture-decisions-1`.
- `PROTECTED_INVARIANTS` catalog and `isProtectedInvariantPath` patterns:
  authentication/authorization, tenant isolation, data security/integrity,
  execution isolation, customer approval boundaries, platform service
  contracts, deployment/runtime security, shared infrastructure contracts.
- `BASELINE_COMPONENTS` catalog classifying baseline pieces (for example
  `app_spec_runtime` as protected platform service contract, plus
  collaboration UI, navigation shell, org onboarding and platform auth/tenancy/
  deployment components) as reusable references, not mandatory architecture.
- `validateArchitectureDecisions`: validates decision artifact shape,
  treatment (`retain|extend|replace|remove|introduce`), requirement grounding,
  justification/consequences, paths and known components.
- Deterministic `classifyArchitectureDecision` and
  `collectArchitectureApprovalIssues` / `collectContractArchitectureIssues`:
  non-retain protected-invariant-affecting decisions require an explicit
  recorded approval keyed by organization and decision id whose recorded
  invariants cover every classified protected invariant (`approvalCoversDecision`);
  `retain` decisions do not require approval even when their paths intersect
  protected patterns. Contract artifact is optional unless
  `BUILDER_ARCHITECTURE_DECISIONS_REQUIRED=on`.
- `QUALITY_EVALUATION_DIMENSIONS` (eight business-fit dimensions) and
  `validateQualityEvaluation`: each dimension needs its own status and concrete
  evidence; forbidden sole metrics (`changed_file_count`, `changed_files`,
  `baseline_similarity`, `visual_difference`, `diff_size`) cannot stand alone.
- Prompt blocks: `formatBaselineReferencePolicyPrompt` and
  `formatBaselineReferenceImplementationRules`.

### Persistence (`migrations/000030_baseline_architecture_policy.sql`, `lib/architecture-decisions-store.ts`)
- Tables: `architecture_decision_records`, `architecture_transformation_decisions`,
  `protected_change_approvals`, `baseline_lineages` with immutability/append-only
  triggers. Duplicate approval per `(organization_slug, decision_key)` rejected.
- Store helpers: record/items/artifact retrieval, `approveProtectedChange`,
  approval/decision-record listing and `approvedArchitectureInvariantMap`
  lookup (approval coverage bound to classified invariants), baseline
  lineage record/list/latest, artifact parsing.

### Contract and pipeline integration
- `lib/contracts.ts`: optional `TaskContract.architectureDecisions` validated in
  `inspectTaskContract` and preserved by `clampTaskContract`.
- `lib/plan-contract-repair.ts`: `architectureDecisions` added to top-level
  repair vocabulary with nested path normalization.
- `lib/plan-contract-stability.ts`: `architectureDecisions` added to
  `CONTRACT_DECISION_FIELDS` (compile-time lock in `lib/plan-contract-repair.test.ts`
  enforces parity).
- `lib/diffguard.ts`: protected-path enforcement consults
  `isProtectedInvariantPath` (new append-only migration files remain allowed).
- `worker/pipeline.ts`: plan/implement/correction prompts include the
  baseline-as-reference policy and contract schema field; plan evaluation
  enforces architecture decisions/approvals via `collectContractArchitectureIssues`;
  accepted plans record artifact/decisions best-effort in SQLite; generated
  materialization writes the canonical artifact.
- `worker/discovery.ts`: baseline-as-reference note in the discovery prompt.
- `worker/review.ts`: review prompt evaluates against the contract,
  requirements and architecture decisions using the business-fit rubric; the
  previous approved version is a regression reference only.
- `worker/capture-review.ts`: concrete business-specific routes under
  `/orgs/[orgId]/...`, including `/orgs/[orgId]/app/<custom>` routes while an
  App Spec is present, resolve as custom review targets; placeholder routes and
  nested paths under generated pages stay fail-closed.

### Materialization (`lib/app-spec-materialize.ts`)
- Validates/ writes canonical `app-spec/architecture.json` (sidecar, does not
  alter frozen App Spec v1 schema); existing differing artifact produces a
  conflict instead of silent overwrite; result includes `architectureStatus`.

### Baseline evolution (`lib/baseline-evolution.ts`, `lib/provision.ts`)
- `planBaselineUpgrade`, `integrateBaselineUpgrade`
  (`git merge --no-ff --no-commit`; conflicts abort by default unless
  `keepConflicts`), `commitBaselineUpgrade`, `abortBaselineUpgrade`.
- Provisioning records initial baseline lineage best-effort only after
  database provisioning and env-file writing succeed. A fresh branch records
  the baseline commit resolved from the source ref (`ensureWorktree`
  `baselineCommit`); existing/pre-migration worktrees never record worktree HEAD
  (which can contain application commits) as the baseline. Existing orgs keep
  their recorded baseline until explicit upgrade.

### Operator CLI (`scripts/architecture.ts`)
- Commands: `policy`, `validate` (BOM-tolerant JSON), `approve`, `approvals`,
  `lineage`, `record-lineage`, `upgrade-plan`, `upgrade`.

### Review follow-up fixes (2026-12-26)

Applied targeted fixes for the five code-review findings:
1. `worker/capture-review.ts`: custom `/orgs/[orgId]/app/<concrete>` routes
   resolve even with an App Spec present (previously rejected before the custom
   fallback); nested generated-page paths (for example `/app/setup/extra`) and
   placeholder routes remain rejected.
2. `lib/architecture-policy.ts`: `retain` decisions are exempt from
   protected-path approval classification.
3. `lib/architecture-policy.ts` + `lib/architecture-decisions-store.ts` +
   `worker/pipeline.ts`: approval evaluation, stored approval status and
   derived `approved` flags require approval invariants to cover the decision's
   classified protected invariants (stored invariants are no longer ignored).
4. `lib/git.ts` + `lib/baseline-evolution.ts` + `lib/provision.ts`:
   `ensureWorktree` returns `created`/`baselineCommit`; provisioning records
   lineage from that resolved baseline after provisioning completes and no
   longer derives baseline from worktree HEAD.
5. `lib/learning/retrieval.ts`: `retrieveKnowledge` returns empty whenever the
   resolved or explicitly passed config is disabled.

## Verification (deterministic, no model calls)

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` | clean |
| New suites: `lib/architecture-policy.test.ts` (7), `lib/architecture-decisions-store.test.ts` (4), `lib/baseline-evolution.test.ts` (3), `worker/architecture-capture.test.ts` (3), `lib/app-spec-materialize.test.ts` (6) | 5 files, 23 passed |
| Review-target suites: `worker/capture-review.test.ts` (41) + `worker/architecture-capture.test.ts` (3) | 2 files, 44 passed |
| Policy/store/git/learning suites: `lib/architecture-policy.test.ts`, `lib/architecture-decisions-store.test.ts`, `lib/baseline-evolution.test.ts`, `worker/architecture-capture.test.ts`, `lib/learning/learning.test.ts` (13), `lib/git.test.ts` (12) | 6 files, 42 passed |
| Affected/regression suites: `lib/contracts.test.ts` (32), `lib/plan-contract-repair.test.ts` (9), `lib/plan-contract-stability.test.ts` (9), `lib/diffguard.test.ts` (27), `lib/app-spec-materialize.test.ts` (6), `worker/review.test.ts` (20), `worker/discovery.test.ts` (35), `worker/capture-review.test.ts` (41) | 8 files, 179 passed |
| `worker/pipeline.test.ts` | 103 passed / 1 failed — pre-existing Windows path-split assertion (`reference/candidate shots align by pageKey+viewport`, same baseline failure at `pipeline.test.ts` before this work) |
| CLI smoke | `scripts/architecture.ts policy` exit 0; `validate` exit 0 after BOM fix |

## Known gaps / boundaries
- Business-application boundary remains `frontend/**` and `app-spec/**`; no new
  backend business-module surface was opened in this pass.
- App Spec v1 runtime is treated as a protected platform service contract;
  replacing/removing it requires explicit approval.
- Approval/keying is operator-driven via CLI/DB; no UI for approvals was added.
- Frozen R-005/R-006/R-008 artifacts are untouched; no R-008 cells rerun;
  R-006 enforcement defaults remain `inactive`.
- Work is uncommitted on `master` at `1973465`; no commit/push performed.
