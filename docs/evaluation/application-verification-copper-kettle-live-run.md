# Copper Kettle Wholesale — Live Candidate Verification Run

Date: 2026-12-28
Worktree: `d0313b/application-verification` (detached HEAD, uncommitted)
Test model selection for this deterministic run: `opencode-go/deepseek-v4.1-flash` (selected by owner; the verification scenarios are deterministic and made no model calls).

## Result summary

A real Copper Kettle Wholesale candidate was exercised through a real browser and a real Postgres persisted-state oracle. The verification machinery worked and sealed complete evidence. The candidate did **not** pass the business workflow suite: setup loading passed, while both wholesale-order workflows failed on a real candidate defect.

| Scenario | Outcome | Hard failure | Evidence complete / sealed | Primary failing assertions |
| --- | --- | --- | --- | --- |
| `ck-wholesale-open-orders-dashboard` | `failed` | `true` | `true / true` | `pending-order-listed-on-dashboard`, `order-pending`, `order-quantity`, `order-customer-linked`, `order-product-linked`, `pending-open-order-record` |
| `ck-wholesale-setup-current-data` | `passed` | `false` | `true / true` | none |
| `ck-wholesale-order-lifecycle` | `failed` | `true` | `true / true` | `step:open-order-detail`, `order-delivered`, `order-quantity`, `order-date`, `order-customer-linked`, `order-product-linked`, `order-record-exists-once`, `delivered-order-customer-relation`, dashboard assertions |
| Negative control (`ck-live-2026-12-28-nc2`, separate suite) | `failed` as designed | `true` | `true / true` | `negative-control-deliberately-wrong-status` (`domain_invariant_failure`) |

The candidate is **not verified** and must not be promoted under gate mode. The suite is also still `provisional` (AI review only), so gate validation correctly fails closed with `SCENARIO_NOT_AUTHORITATIVE` even if reports were passing.

## Candidate and binding

- Candidate revision: `863a161ef990a2277c5fee3ff68894b791cb49e2`
- Base commit: `276c2345b4328aa6a9f7a68ebfd827f13c774acb`
- App spec digest: `4b1f0bcae41f2b9eedfe09954da383b8911ddfbc5da89b59ccc5ef512a231e22`
- Dossier: `verification/dossiers/copper-kettle-wholesale.v1.json`
- Dossier digest: `df40fa29a9e093b5053d05ba90f507c51d64e539bc2e545b1812f7699bab29ba`
- Domain bundle digest: `bd1f7023ac439b9bc1a7713ec8bebfcd3e87a89fb6904ed00cfb332c98334310`
- Scenario suite digest (3 scenarios): `6487de602ce70dcde4a5defc7ccccda6b1cd61e7c5155b51b8fbe7592011c8fa`
- Dataset: `verification/datasets/copper-kettle-current-catalog.v1.json` (frozen rows digest `3fa0561367100d9fd2cc1b458095a1cea848404fe063b712ed539de4b4550007`)
- Dataset identity: `dataset:copper-kettle-current-catalog:1.0.0:3fa0561367100d9fd2cc1b458095a1cea848404fe063b712ed539de4b4550007`
- Oracle version: `application-domain-oracle-1`; evaluator version: `application-verifier-1`
- Environment: real `preview-serve` candidate build running in WSL Ubuntu from the candidate revision above, local Postgres `bop_org_bench_legacy` (org `c555e670-81ca-5832-885f-02871a74524b`), local Redis, local Go API binary, built Next.js frontend. The preview was restarted with `--clean-seed` immediately before the suite; the database is a local demo org, not production data.
- Evaluator state access: read-only local Postgres role `verification_reader` with `SELECT` on `app_records` only (and `BYPASSRLS` because the table is row-level-security governed); a write attempt was denied. The scenario connector executes only `SELECT` statements. `AppRecordsConnector` was verified to see the 7 seeded rows.
- Scope of the live run used `AttachedPreviewEnvironmentProvider`, which binds to the externally started preview and verifies the candidate revision matches the binding. Fresh per-scenario provisioning through `PreviewServeEnvironmentProvider` remains available for Linux-side orchestration.

## Evidence and verification

Evidence is stored under `data/application-verification/runs/` (gitignored). The run summary, per-scenario reports, and CLI verification outputs are retained under `docs/evaluation/verification-runs/`:

- `ck-live-2026-12-28-03-summary.json`
- `ck-live-2026-12-28-nc2-summary.json`
- `ck-live-2026-12-28-verify-summary.json`
- `verify-<run-id>.json` for each of the four runs
- `ck-live-gate-validate.json` — three reviewed/provisional scenarios rejected with `SCENARIO_NOT_AUTHORITATIVE`; exit 1
- `tamper-verify.json` — a copied evidence root with one screenshot blob byte appended was rejected with `valid: false`, `complete: false`, issues `artifact hash mismatch` and `artifact byte count mismatch`; exit 1

Sealed manifest digests:

- Open-orders dashboard (03): `265d2835a494f8ae4ed1a4e741ef61806a5ad083772ede67610aeee20d8a2b83`
- Setup (03): `9350bfbc9c1019b53a55ce78049df50a2effe4309fe25bb3699e53f2ae1f6bb2`
- Order lifecycle (03): `4a4ef9d33b1c81b7cb89b287fbaa9508b89239890df33f083fcd64448b2dc074`
- Negative control (nc2): `6b98d9522580cb2f22eb2f19170c897c2f75e8db6b96ded53a1b0c5253bd45f7`

All four runs passed `application-verification.ts verify` with `valid: true`, `sealed: true`, `complete: true`.

## What the candidate did

- **Setup passed.** Navigating to the setup form and loading the existing rows created no duplicates; the built-in result reported 0 created / 7 skipped; persisted state remained 4 coffee products, 3 wholesale customers, prices and contact names preserved, and all product/customer fields unchanged.
- **Wholesale order creation through the UI failed.** In the browser, filling the order form and clicking Create Wholesale Order completed as a browser interaction, but the backend returned HTTP 400 `validation failed` and no `wholesale_order` record persisted. Both order scenarios then failed their persisted-state and UI assertions. The negative-control API setup confirms the candidate backend can create a pending order when given a valid payload (no workflow-managed `status` field, `order_date` as `YYYY-MM-DD`), isolating the defect to the generated UI's record form payload: it sends the workflow-managed `status` field on create and serializes `order_date` into an ISO timestamp instead of `YYYY-MM-DD`. No candidate code was modified by this verification work.
- **Negative control (evaluator calibration).** A separate negative-control scenario created a real pending order via the candidate API and deliberately asserted `status = roasted`. The browser opened successfully, the API creation succeeded, and the independent oracle failed exactly `negative-control-deliberately-wrong-status` with `domain_invariant_failure` and `hardFailure: true`. This proves the live evaluator rejects a wrong persisted-state expectation even when the browser and candidate API calls succeed.

## Review provenance and limitations

- The dossier and three scenarios were independently reviewed by a separate read-only AI review subagent and marked `reviewStatus: reviewed` / dossier `review.status: reviewed`; the reviewer is explicitly recorded as AI, **not a human domain expert**. The review found and we fixed inferred-rule provenance labeling, candidate-specific setup copy, dataset freezing, and negative-control discovery guards.
- Authority remains `provisional`. Gate mode correctly refuses all three scenarios with `SCENARIO_NOT_AUTHORITATIVE` until an accountable human owner approves them as authoritative with reviewer and approval digest.
- The candidate run used the frozen seed dataset; the candidate's canonical `app-spec/seed.json` matched it exactly (enforced by the CLI before execution).
- No claim is made for live LLM simulated users, human usability, complete accessibility, production deployment, or a passing Copper Kettle candidate. This report establishes that the application-verification subsystem ran for real against a real candidate and found a real business-workflow failure.
