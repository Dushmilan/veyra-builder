# Application Verification and Business Simulation

Evaluator-owned infrastructure for proving that a generated application completes real business workflows and persists the right state. The subsystem lives in `lib/application-verification/`, with report storage in `migrations/000031_application_verification.sql`, an opt-in pipeline seam in `worker/pipeline.ts`, and an operator CLI at `scripts/application-verification.ts`.

It does not add hooks to generated applications, does not appear in generation prompts, and does not reuse implementation tests as an oracle. The existing non-blocking `workflowRegression` hook is unchanged.

## Contracts and boundaries

- `contracts.ts` defines versioned scenario, state assertion, evidence, report, binding, and failure contracts. Scenario schema: `veyra-application-scenario-1`. Report schema: `veyra-application-verification-report-1`.
- `scenario-validation.ts` validates schema, actor roles, step actions, negative conditions, domain references, unresolved expectations, and provenance. Modes are `structural`, `execution` (reviewed scenarios only), and `gate` (approved and authoritative scenarios only).
- `dossier.ts` loads and validates a versioned business dossier (`veyra-business-dossier-1`) whose embedded domain model must pass `validateDomainModel`. Dossiers carry frozen source hashes, explicit inferred assumptions, scope exclusions, and review metadata. Dossier and domain bundle digests bind reports.
- Invalid scenarios return `scenario_validation_failed` before any environment is provisioned. They are never application failures.
- `oracle.ts` evaluates persisted state independently: entity existence/absence, counts, field values, relationships, workflow states/transitions, unchanged fields, snapshots, and before/after diffs. Oracle version: `application-domain-oracle-1`.
- `evaluator.ts` keeps hard failures (`security_failure`, `domain_invariant_failure`, or critical assertion failures) above informational quality dimensions. Low severity assertion failures still make the report `failed`, but only critical/security/invariant failures set `hardFailure`.
- `state-connector.ts` reads persisted state through an evaluator-owned interface. `createAppRecordsStateConnector` provides a read-only connector for App Spec `app_records` with explicit domain entity/field mapping. It never writes application state; the caller supplies a read-only database session.
- `coverage.ts` reports business coverage from scenario traceability, not step counts: requirements, capabilities, entities, relationships, workflows, roles, rules, permissions, invariants, negative conditions, permission assertions, relationship assertions, and persisted-state assertions. Coverage output marks provisional scenarios separately.

## Real browser execution and evidence

- `browser-executor.ts` uses Playwright with accessible roles, names, labels, navigation text, and visible text only. Scenarios do not carry CSS selectors or component imports.
- Screenshots, interaction traces, before/after state snapshots, diffs, oracle results, console errors, network failures, and accessibility audits are content-addressed in `EvidenceStore`.
- `@axe-core/playwright` produces automated accessibility evidence when a scenario requests `accessibility_audit`. Automated findings are evidence only: the evaluator always marks the accessibility dimension `inconclusive` and keeps `user_experience_usability` separate (`not_evaluated` until human calibration).
- Evidence bundles are sealed over canonical manifest content, with per-artifact SHA-256 and byte counts. Missing required evidence creates a visible gap and prevents sealing; incomplete evidence cannot produce a passing report. `verifyManifest` detects tampered, missing, escaping, or malformed artifacts.
- `environment.ts` provides `PreviewServeEnvironmentProvider` for disposable `preview-serve.ts` environments with unique slug/ports/state file and database drop cleanup, plus `AttachedPreviewEnvironmentProvider` for binding to an externally managed running preview (candidate revision checked against the binding).
- `operations.ts` provides a candidate-facing HTTP operation adapter for explicit negative-control steps (for example `record.transition` and `record.create`), logging in as the declared actor and echoing the platform CSRF double-submit token. It reports accepted/rejected outcomes only; the independent oracle decides pass/fail.

## Simulated-user separation

- `simulation.ts` exposes a browser-only tool broker with role policies. The model context contains only role, task, actor role/permissions, browser observation, history, and remaining steps. It never contains scenario files, oracle expectations, application source, database handles, or filesystem tools.
- `independent_evaluator` has no browser authority. A simulated user's `finish` claim is recorded as history only; the independent oracle decides pass/fail.
- Only the deterministic `ScriptedSimulationModel` exists today. No LLM-backed simulated user has been added or called.

## Pipeline modes

`BUILDER_APPLICATION_VERIFICATION` accepts `off`, `report`, or `gate`. Unset defaults to `off`; an unrecognized explicit value fails closed.

- `off`: verification stage is absent, legacy pipeline ordering and promotion are unchanged.
- `report`: verification runs after review and stores reports in `application_verification_runs`; promotion is never blocked or altered.
- `gate`: requires a bound suite where every scenario report is `passed` with matching candidate binding, complete sealed evidence, no hard failure, and no invalid scenario. Missing suite, binding mismatch, inconclusive result, failed result, or incomplete evidence blocks promotion. Failed application assertions are converted into bounded correction tasks; infrastructure/evidence failures pause the iteration without promoting.

Reports bind to candidate revision, base commit, domain bundle digest, App Spec digest, scenario suite digest, dataset identity, oracle version, and evaluator version. `verificationCorrectionTask` exposes only failing acceptance conditions and evidence digest references, never scenario definitions or the oracle.

The stage uses a custom `application_verification` row and was intentionally not added to `ITERATION_STAGES`, preserving legacy resume ordering.

## CLI

```
npx tsx scripts/application-verification.ts policy
npx tsx scripts/application-verification.ts validate --scenario-dir verification/scenarios/copper-kettle-wholesale --dossier verification/dossiers/copper-kettle-wholesale.v1.json --mode structural
npx tsx scripts/application-verification.ts coverage --scenario-dir verification/scenarios/copper-kettle-wholesale --dossier verification/dossiers/copper-kettle-wholesale.v1.json
npx tsx scripts/application-verification.ts run --scenario-dir <dir> --dossier <dossier.json> --run-id <id> --preview-state <preview-state.json> --app-spec <app.json> --seed <seed.json> --dataset <dataset.json> --base-commit <sha> --pg-database <db> --pg-user <read-only-user> --pg-password <pw> --mode execution|gate --evidence-root <root> [--out <summary.json>] [--allow-failure]
npx tsx scripts/application-verification.ts verify --run-id <run-id> --evidence-root <evidence-root>
```

`validate` exits non-zero on validation issues. `coverage` refuses an invalid suite. `run` verifies that the candidate seed matches the frozen dataset rows, runs each scenario with real Playwright/state assertions, writes `report.json` beside each sealed manifest, and exits non-zero unless every scenario passed and evidence was complete (use `--allow-failure` for calibration runs such as negative controls). `verify` re-verifies a stored evidence manifest and exits non-zero on tamper or gaps.

## Scenario fixtures, dossier, and provenance

- `verification/dossiers/copper-kettle-wholesale.v1.json` is the Copper Kettle business dossier grounded in the frozen `WHOLESALE_BRIEF` and `WHOLESALE_VISUAL`. It records source hashes, explicit inferred assumptions (order identifier, status progression, open-order definition, setup idempotency, field requiredness, numeric types, non-negative price, single-role owner), scope exclusions, and an AI independent review (not human sign-off). Its `domain` model validates with `validateDomainModel`.
- `verification/datasets/copper-kettle-current-catalog.v1.json` freezes the current-catalogue verification dataset (four coffee products and three wholesale customers) with numeric/date type notes; its rows digest is bound into the dataset identity, and the CLI refuses execution if the candidate's `app-spec/seed.json` rows differ.
- `verification/scenarios/copper-kettle-wholesale/` contains three scenarios grounded in that dossier and dataset: `wholesale-order-lifecycle`, `open-orders-dashboard`, and `setup-current-data`. They are `reviewStatus: reviewed` by an independent AI review subagent and remain `authority: provisional`. Execution is allowed; gate validation rejects them with `SCENARIO_NOT_AUTHORITATIVE` until a human owner approves them as authoritative.
- `verification/negative-controls/copper-kettle-wholesale/deliberate-wrong-status.json` is a reviewed calibration scenario that deliberately expects a wrong persisted status. It lives outside the standard scenario directory and is guarded by tests so it can never enter the gate suite.
- `northwind-physiotherapy/` and `oak-iron-joinery/` are grounded in the frozen R-008 dossiers `bk-01` and `bk-03` plus the domain fixtures. They include unresolved expectations and remain provisional candidates until domain review; execution and gate reject them.
- The legacy generic `sales_order`/`purchase_order` scenarios were removed from the Copper Kettle directory because they were not grounded in the frozen Copper Kettle brief.

## Calibration status

See `docs/evaluation/application-verification-first-milestone.md` for the fixture calibration and negative-control results, and `docs/evaluation/application-verification-copper-kettle-live-run.md` for the live real-browser Copper Kettle candidate run, its sealed evidence outcomes, and the candidate failures it found.
