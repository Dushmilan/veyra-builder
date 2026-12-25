# Baseline-as-Reference Architecture Policy (v1.0.0)

Status: implemented as a versioned policy boundary in `lib/architecture-policy.ts`.
Frozen R-005/R-006/R-008 artifacts are unchanged and no frozen cells were rerun.

## Policy summary

- The VEYRA baseline is a reference architecture and reusable starting point,
  not a mandatory architecture for generated business applications.
- Agents derive the application architecture from business requirements and may
  retain, extend, replace, remove or introduce baseline components, including
  dedicated business-specific domain components, within the authorized
  business-application boundary (`frontend/**` and `app-spec/**` by default).
- Protected platform invariants remain protected: authentication/authorization,
  tenant isolation, data security/integrity, execution isolation, customer
  approval boundaries, platform-level service contracts, deployment/runtime
  security and shared infrastructure contracts.
- Ordinary business-specific customization requires no approval. Changes that
  cross a protected invariant require explicit approval and validation.
- Substantial architecture decisions stay reviewable and traceable.
- Quality evaluation uses business-fit dimensions (requirement fidelity,
  domain-model appropriateness, workflow correctness, UI/navigation quality,
  completeness, operational behaviour, security/data integrity, regression
  safety) and never changed-file counts, baseline similarity or visual
  difference alone.
- The shared baseline remains independently maintained; customer-specific
  changes never silently modify it. Future baseline improvements are integrated
  through explicit controlled upgrades.

## Implementation mapping

| Policy area | Implementation |
| --- | --- |
| Protected invariants + path policy | `lib/architecture-policy.ts` (`PROTECTED_INVARIANTS`, `isProtectedInvariantPath`), enforced by `lib/diffguard.ts` `isProtectedPath`, contract clamp and scope gate |
| Baseline component catalog | `lib/architecture-policy.ts` (`BASELINE_COMPONENTS`): `app_spec_runtime` (protected platform service contract), `baseline_collaboration_ui`, `baseline_navigation_shell`, `baseline_org_onboarding`, platform auth/tenancy/deployment components |
| Transformation decisions | `contract.architectureDecisions` (optional contract field validated by `inspectTaskContract`); canonical artifact committed at `app-spec/architecture.json` by deterministic materialization; records stored in `architecture_decision_records` / `architecture_transformation_decisions` (immutable triggers) |
| Controlled autonomy | `classifyArchitectureDecision` marks non-retain decisions touching protected invariants; `retain` decisions need no approval; plan evaluation rejects unapproved protected changes unless the approval record's invariants cover the decision's classified invariants; approvals stored append-only in `protected_change_approvals` (`scripts/architecture.ts approve`) |
| Requirement-driven prompts | `worker/discovery.ts` prompt policy note; `worker/pipeline.ts` plan/implement/correction prompts and current-App-Spec/seed blocks use baseline-as-reference wording; contract schema includes `architectureDecisions` |
| Custom application navigation/capture | `worker/capture-review.ts` resolves explicit concrete business-specific routes under `/orgs/[orgId]/...`, including `/orgs/[orgId]/app/<custom>` routes when an App Spec is present, as review targets; placeholder routes and nested paths under generated pages remain fail-closed |
| Business-fit evaluation | quality rubric schema/validator in `lib/architecture-policy.ts`; `worker/review.ts` prompt reoriented to contract/requirements/architecture decisions plus rubric, previous approved version used only for regression detection |
| Baseline evolution | `migrations/000030_baseline_architecture_policy.sql` `baseline_lineages`; `lib/baseline-evolution.ts` plans/applies explicit merges (`git merge --no-ff --no-commit`), reports protected path changes, aborts conflicts by default, commits only after validation; `scripts/architecture.ts` |
| Traceability tooling | `lib/architecture-decisions-store.ts` + `scripts/architecture.ts` (`policy`, `validate`, `approve`, `approvals`, `lineage`, `record-lineage`, `upgrade-plan`, `upgrade`) |

## Boundaries and decisions recorded for this version

1. **Business-application boundary** remains `frontend/**` and `app-spec/**`.
   Opening new backend business modules is outside this pass; dedicated
   business-specific components, pages and domain logic can be added under
   `frontend/**`, and domain models/workflows continue to be expressed through
   App Spec v1 plus frontend implementation.
2. **App Spec v1 runtime is treated as a protected platform-level service
   contract** (`app_spec_runtime`): apps remain compatible with canonical
   `app-spec/app.json` / `app-spec/seed.json`, apply API and runtime pages unless
   an explicit approval records a protected-invariant change.
3. **Architecture artifact path** is the sidecar `app-spec/architecture.json`
   (does not alter the frozen App Spec v1 schema). Contract acceptance records
   the artifact in SQLite and generate materialization writes the canonical file
   before implementation.
4. **Approval workflow** is explicit and operator-driven:
   `npx tsx scripts/architecture.ts approve --slug <slug> --decision <id>
   --invariants <id[,id]> --approver <name> --role <role> --reason <text>`.
   An approval only satisfies a protected decision when its recorded invariants
   cover every invariant classified for that decision (for example both
   authentication and tenancy when both are touched). Unapproved or
   insufficiently covered protected decisions fail plan validation with a
   corrective error naming the decision and invariants. `retain` decisions do
   not require approval even when their listed paths intersect protected
   patterns. Set `BUILDER_ARCHITECTURE_DECISIONS_REQUIRED=on` to make the
   contract artifact mandatory for a deployment.
5. **Baseline upgrade**: `scripts/architecture.ts upgrade-plan` inspects
   changed/protected paths; `upgrade` performs an explicit merge left
   uncommitted (`merged_pending_commit`) for gates/acceptance/architecture
   validation; operator commits and records lineage (`record-lineage`).
   Conflicting merges abort by default (or stay for resolution with
   `--keep-conflicts`). The shared baseline repository is never modified by an
   org upgrade.
6. **Frozen research protocols** (R-007/R-008) are not edited; this policy change
   applies to future builder runs. No R-008 cells were rerun.

## Evaluation rubric validation

`validateQualityEvaluation(input)` requires all eight rubric dimensions with
their own status (`pass|fail|not_evaluated`) and concrete evidence for pass/fail
results. An evaluation with no evidenced dimension and only forbidden metrics
(`changed_file_count`, `changed_files`, `baseline_similarity`,
`visual_difference`, `diff_size`) is rejected.
