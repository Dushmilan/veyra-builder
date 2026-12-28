# Application Verification — First Milestone Calibration Report

Date: 2026-12-28
Worktree: `d0313b/application-verification` (detached HEAD, uncommitted changes)
Test model selection for this deterministic run: `opencode-go/deepseek-v4.1-flash` (selected by owner; no live model or API calls were made by the tests or verification scenarios).

## What was proven

### 1. Evaluator calibration with a real browser and real persisted SQLite state

The deterministic verification path was exercised end to end with real browser interaction and a real persisted SQLite state store, using `tests/fixtures/verification-app/server.ts`. This fixture app is evaluator-side test infrastructure, not a generated VEYRA candidate and not a Copper Kettle deployment.

Covered by passing tests:

- Scenario contract validation, unresolved expectations, provenance modes, negative-step checks.
- Deterministic state oracle: field values, unchanged fields, workflow transitions, relationships, entity counts, snapshot digest, changed-record diff.
- Evidence sealing and tamper/missing-artifact detection.
- Evaluation precedence, hard failures, inconclusive evidence, independent usability/accessibility dimensions, and accessibility audit evidence from `@axe-core/playwright`.
- Business coverage from traceability and assertions, including relationships, permissions, invariants, negative conditions, and persisted-state assertions.
- Regression selection by impact and full-suite fallback.
- Promotion modes: `off`, `report`, `gate`; exact binding comparison; missing/inconclusive/evidence-incomplete fail-closed behavior.
- Simulated-user isolation: browser-only tools, evaluator has no browser authority, completion claims do not decide acceptance, and non-browser tools are rejected with no oracle/source/database context exposed to the model.
- Invalid scenario returns `scenario_validation_failed` without provisioning the candidate.
- Unsupported persisted-state connector blocks as inconclusive instead of passing.
- Real Playwright browser workflow against the fixture app: login, fill/select/activate semantics, screenshots, console/network diagnostics, accessibility scan, before/after persisted state, sealed manifest verification.
- Deliberate fixture negative control: fixture app deliberately leaves product stock unchanged while the browser flow succeeds and the order is persisted and visible. The independent oracle fails the `stock-reserved` assertion and the critical stock invariant, classifies `domain_invariant_failure`, sets `hardFailure`, and does not trust the successful UI.
- Pipeline integration: `off` leaves the legacy pipeline untouched and never calls verification; `report` stores a failed report without affecting promotion; `gate` promotes a bound passing suite; `gate` pauses when no bound suite is returned; `gate` converts failed scenario assertions into correction prompts and escalates after repeated failures without promoting.

### 2. Copper Kettle dossier, frozen dataset, and reviewed scenarios

- `verification/dossiers/copper-kettle-wholesale.v1.json` is grounded in the frozen `WHOLESALE_BRIEF` and `WHOLESALE_VISUAL` (source hashes recorded) and embeds a domain model validated by `validateDomainModel`. Explicit inferred assumptions cover order identifier, status progression, open-order definition, setup idempotency, field requiredness, numeric/date types, non-negative price, and single-role owner.
- `verification/datasets/copper-kettle-current-catalog.v1.json` freezes the canonical 4-product / 3-customer seed dataset (rows digest `3fa0561367100d9fd2cc1b458095a1cea848404fe063b712ed539de4b4550007`).
- Three Copper Kettle scenarios pass structural validation and execution validation against the dossier domain: `ck-wholesale-order-lifecycle`, `ck-wholesale-open-orders-dashboard`, and `ck-wholesale-setup-current-data`. Coverage reports 6/6 requirements, 6/6 capabilities, 3/3 entities, 2/2 relationships, 1/1 workflow, 1/1 role, 4/4 rules, 5 actor permissions, 3 invariants, 1 negative condition, 5 relationship assertions, and 23 persisted-state assertions. They remain provisional (0 authoritative scenarios).
- An independent read-only AI review subagent reviewed the dossier and scenarios against the frozen brief. Its initial findings (stale tests/docs, candidate-specific setup copy, unfrozen seed assumptions, inferred-rule provenance, negative-control discovery guard) were fixed before marking the dossier and scenarios `reviewed`. The reviewer is explicitly recorded as AI, not a human domain expert; authority remains `provisional`.
- The legacy generic `sales_order`/`purchase_order` scenarios were removed from the Copper Kettle directory; they were not grounded in the frozen Copper Kettle brief.

### 3. Live Copper Kettle candidate run (real browser, real Postgres, sealed evidence)

A real Copper Kettle Wholesale candidate (`863a161ef990a2277c5fee3ff68894b791cb49e2`) was exercised through `preview-serve` in WSL (Postgres/Redis/Go API/Next build) with a read-only Postgres evaluator reader and the frozen seed dataset. Full report: `docs/evaluation/application-verification-copper-kettle-live-run.md`.

Results:

- `ck-wholesale-setup-current-data`: **passed** — existing setup rows loaded without duplication; persisted 4 products / 3 customers and preserved values verified by the oracle.
- `ck-wholesale-open-orders-dashboard`: **failed** — browser recorded the intent to create a pending order, but the candidate backend returned HTTP 400 `validation failed`; the order never persisted and the open-orders dashboard did not list it. `hardFailure: true`, evidence complete/sealed.
- `ck-wholesale-order-lifecycle`: **failed** — order creation did not persist, so lifecycle/delivery/open-orders assertions failed. `hardFailure: true`, evidence complete/sealed.
- Cause isolated by evidence and API probes: the candidate's generated record form sends the workflow-managed `status` field on create and serializes `order_date` to a full ISO timestamp instead of `YYYY-MM-DD`; the candidate backend rejects both on record create. No candidate code was modified.
- Separate negative control (`ck-live-2026-12-28-nc2`): a real pending order was created through the candidate API and the scenario deliberately asserted `status = roasted`; the independent oracle rejected exactly that assertion with `domain_invariant_failure` and `hardFailure: true`, proving live wrong-state detection even when the browser session and API call succeed.
- Evidence verification: all four runs verify `valid: true`, `sealed: true`, `complete: true`. A copied evidence root with one screenshot byte appended fails verification with hash and byte-count mismatch (exit 1).
- Gate validation of the provisional suite exits 1 with `SCENARIO_NOT_AUTHORITATIVE` for all three scenarios, as required until human owner approval.
- The candidate therefore does **not** pass verification and must not be promoted under gate mode.

## Verification commands and results

Run with Node v22.24.0 on PATH (the default Node v26 lacks the installed better-sqlite3 ABI):

```
vitest run lib/application-verification/application-verification.test.ts
  -> 22 passed / 22

vitest run lib/application-verification/scenario-fixtures.test.ts
  -> 2 passed / 2

vitest run lib/application-verification/browser-integration.test.ts
  -> 2 passed / 2 (real Chromium; cold run ~35s, warm run ~5-8s)

vitest run worker/pipeline.test.ts -t "opt-in application verification stage"
  -> 5 passed / 5
```

Typecheck: `tsc --noEmit` clean with the new `@axe-core/playwright` dependency and tests.

CLI smoke / live run:

- `policy` resolves default mode `off`.
- `validate --scenario-dir verification/scenarios/copper-kettle-wholesale --dossier verification/dossiers/copper-kettle-wholesale.v1.json --mode structural` exits 0 with 3 valid reviewed/provisional scenarios.
- `coverage` reports 6/6 requirements covered, 3 entities, 2 relationships, 1 workflow, 1 role, 4 rules, 5 permissions, 3 invariants, 1 negative condition, 5 relationship assertions, 23 persisted-state assertions, provisional true, authoritativeScenarioCount 0.
- Live execution summary: `docs/evaluation/verification-runs/ck-live-2026-12-28-03-summary.json`.
- Live negative control summary: `docs/evaluation/verification-runs/ck-live-2026-12-28-nc2-summary.json`.
- Evidence verify summary: `docs/evaluation/verification-runs/ck-live-2026-12-28-verify-summary.json` — 4/4 valid, sealed, complete.
- Tamper negative control: `docs/evaluation/verification-runs/tamper-verify.json` — valid false, exit 1.
- Gate validation remains blocked with `SCENARIO_NOT_AUTHORITATIVE`: `docs/evaluation/verification-runs/ck-live-gate-validate.json`.

## Deliberate negative controls

1. **Wrong persisted state in fixture app** (real browser + SQLite defect `stock_not_updated`): outcome `failed`, `hardFailure: true`, `failureClassifications` includes `domain_invariant_failure`; order/UI pass, stock invariant fails, evidence seals, stored stock stays 10.
2. **Wrong persisted state expectation on live candidate** (`ck-live-2026-12-28-nc2`): real pending order created by candidate API, scenario deliberately expects `roasted`; oracle fails exactly that assertion with `domain_invariant_failure`; evidence seals and verifies.
3. **Tampered sealed evidence**: copied evidence root with one screenshot blob appended a byte; `verify` exits 1 with hash mismatch and byte-count mismatch.
4. **Invalid scenario** (unit): `scenario_validation_failed`, no report, environment provider never provisioned.
5. **Unsupported state inspection** (unit): outcome `inconclusive`, evidence gap names unsupported entities; no pass.
6. **Gate missing suite** (pipeline): iteration pauses with failed verification stage and never promotes.
7. **Gate failed scenario assertions** (pipeline): correction prompts receive only failing assertion descriptions; repeated failure escalates and never promotes.
8. **Gate provisional scenarios** (live gate validation): rejected with `SCENARIO_NOT_AUTHORITATIVE` before execution.

## What is not proven yet

- **The Copper Kettle candidate is not verified.** The live run found a genuine order-creation defect in the generated UI; the candidate fails two of the three business workflow scenarios.
- **Human domain review and gate approval are still missing.** Scenarios were reviewed by an AI subagent with disclosed limitation and remain `provisional`; gate mode correctly rejects them as non-authoritative. A human owner must approve them with reviewer/approval digest for authoritative gate use.
- **Fresh per-scenario disposable provisioning was not used for the live run.** The live run used `AttachedPreviewEnvironmentProvider` against a preview-serve instance restarted with `--clean-seed` before the suite. `PreviewServeEnvironmentProvider` exists for per-scenario disposable environments but was not exercised live in this Windows worktree.
- **No LLM-backed simulated user was run.** The simulation boundary and deterministic scripted model are tested; live model evaluation remains a separate authorization step.
- **No promotion of a real candidate under gate mode was run.** Pipeline mode tests use the existing harness with fake candidate staging/promotion; they prove the integration seam, not a live candidate deployment.
- **Automated accessibility audit is not an accessibility verdict.** It is sealed evidence; the accessibility dimension stays `inconclusive`.
- **Usability/UI consistency remain human-calibrated dimensions** and are reported as `not_evaluated`.

## Required next steps for the first milestone

1. Have an accountable human owner review the Copper Kettle dossier and scenarios and approve them as `authoritative` with reviewer identity and approval digest (replacing the AI-only review limitation).
2. Fix the candidate's wholesale order creation payload (do not send workflow-managed `status` on create; serialize `order_date` as `YYYY-MM-DD`) in the normal generation/feedback pipeline, not by patching evaluation artifacts, then re-run the suite against the new candidate revision with a fresh binding.
3. Re-run the reviewed scenarios through real browser/evaluator against the fixed candidate, verify sealed evidence, and retain the negative controls.
4. Only then consider authoritative Copper Kettle verification and report/gate rollout; keep fixture calibration separate from candidate capability claims.
