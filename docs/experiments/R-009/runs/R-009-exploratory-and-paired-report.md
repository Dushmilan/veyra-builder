# R-009 — Domain-Driven UI Transformation Fidelity: exploratory and paired pilot report

Date: 2026-12-29
Worktree: `d0313b/application-verification` (detached HEAD `000ff71`, all changes uncommitted/unpushed)
Protocol: `docs/experiments/R-009-protocol.md` (frozen, unchanged)
Intended experience: `docs/experiments/R-009/copper-kettle-intended-experience.json` (frozen, unchanged)
Model for all roles: `opencode-go/deepseek-v4.1-flash` (selected by owner)
Implement mode: `legacy`, task parallelism `off`, generate only (`--skip-feedback`)

## Result

Two paired candidates were generated from the same synced builder code, frozen baseline `276c2345b4328aa6a9f7a68ebfd827f13c774acb`, frozen `WHOLESALE_BRIEF`/`WHOLESALE_VISUAL`, model, token budget and implement mode:

| Run | Arm | Domain-driven | Generate | Commit | Wall | Tokens | Diff |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `2026-12-28-r009-exploratory-domain-6` | `legacy-domain` | on | completed, 0 gate failures, attempt 1 | `182c3668e84c5ca62343055b2a25c65dd9e7ea96` | 13.5 min | 254,475 | 27 files +5577/-69 |
| `2026-12-29-r009-paired-legacy-7` | `legacy` | off | completed, 0 gate failures, attempt 1 | `c458e456b1629ee1d200b29a21f927201c0949b1` | 12.3 min | 291,546 | 20 files +2571/-218 |

This is one paired run for one small-business case; it is diagnostic evidence, not a multi-case effect estimate. The historical legacy candidate `863a161ef990a2277c5fee3ff68894b791cb49e2` is not used as the causal control for this comparison.

**Answer for the pilot:** the domain-driven candidate (`182c366…`) materially transforms the application into a business-shaped wholesale coffee operations experience with a complete intended → specified → compiled → implemented → browser-observed chain. The paired legacy candidate also produced a domain-styled shell for this small brief, but its primary order-creation interaction failed through the UI and it replaced shared organization shell code globally. The decisive difference in this pair is working domain interaction and boundary-safe transformation, not palette or labels.

## Exploratory iteration summary

Earlier exploratory runs are diagnostic history, not completed generates:

- Run 3 failed gates on canonical `app-spec/app.json` drift.
- Run 4 failed gates because the planner contract placed pipeline-materialized `app-spec/**` files in `protectedPaths`/`exclusions`; implementation commit `455911cd…` was otherwise domain-shaped.
- Run 5 completed generate and confirmed the structural transformation, but wholesale order creation failed through the UI with HTTP 400 (`data.status: status is managed by workflow transitions`). The compiled workflow `status` field was emitted as required while the platform record form also sent `status` and ISO dates.
- Run 6 repeated the same exploratory arm after general pipeline fixes:
  - compiler-generated workflow `status` field is no longer required on create (`lib/domain-architecture/compiler.ts`);
  - domain/UI prompts require complete navigation, explicit workflow creation/progression composition, domain-primary navigation over baseline chrome, and the App Spec workflow/date payload contract;
  - implement prompt documents that workflow status is managed by transitions, create payloads omit it, date fields are `YYYY-MM-DD`, and custom frontend forms/tests are required where the generic `RecordForm` would violate that contract.
- Run 5 and run 6 specified/browser/interaction evidence is retained under this `runs/` folder.

## Specified experience (run 6)

Automated extraction (`scripts/research-r009.ts specified`) reports:

- Structural validation `ok: true`, 0 issues; compilation `ok: true`, 0 issues.
- 4 pages (`wholesale-orders`, `wholesale-customers`, `coffee-products`, `wholesale-setup`), 1 dashboard (`open-orders-dashboard`), 9 custom-frontend requirements, traceability 72 nodes / 189 edges.
- Domain-to-UI structural traceability: 7/7 requirements represented (100%).
- Navigation: `Overview` (dashboard target), `Wholesale Orders`, `Wholesale Customers`, `Coffee Products`, `Setup Data`; role experience `wholesale-operator` lands on `open-orders-dashboard` with all primary destinations.
- Orders page is `custom_frontend` with `data_table` + `action_toolbar`; capability mapping introduces `order-workspace-actions` (custom frontend) alongside reused App Spec records/workflow.
- Open Orders dashboard card has compiled `card.filter` `status in [pending, roasted]`.
- Workflow `pending -> roasted -> delivered` compiled; auto status field optional (`required` absent).

The deterministic lexical `domainFidelity` metric reports 0/5 capability matches because the candidate names differ from the reference wording. Evaluator semantic review shows all five reference capabilities are present:

| Reference capability | Candidate capability(s) |
| --- | --- |
| Manage wholesale customers | Wholesale customer records (`customer-records`) |
| Manage coffee products | Coffee product catalog (`product-catalog`) |
| Manage wholesale orders | Wholesale order records (`order-management`) |
| Open orders dashboard | Open orders overview (`open-orders-overview`) |
| Load current wholesale data | Catalog setup tables (`catalog-setup`) |

Entities 3/3 and workflows 1/1 matched. The lexical matcher is a known evaluator limitation, not a missing-capability signal; the frozen reference was not edited.

Run 7 (legacy) has no domain architecture artefacts; specified-experience evaluation is not applicable.

## Actual experience (run 6, domain-driven candidate)

Inspected through a served preview built from commit `182c3668…`, preview DB clone `bop_org_bench_legacy_r0096` seeded with the frozen 7 rows, browser capture and evaluator interaction script (`runs/2026-12-28-r009-exploratory-domain-6/`).

| Dimension | Rating | Evidence / layer attribution |
| --- | --- | --- |
| 1. Information architecture and navigation | material | Top domain header: Overview, Wholesale Orders, Wholesale Customers, Coffee Products, Setup Data; landing `/app` is Open Orders. Scoped CSS `[data-testid="app-shell"]:has([data-ck-shell]) > aside { display:none }` hides the generic baseline sidebar on app routes; only platform topbar/search chrome remains. |
| 2. Page archetypes and composition | material | Orders is a custom workspace: context table (order number, date, customer, product, quantity, status, actions), create form, status badges, row actions. Customers/products are tables with create/search. Setup is an edit-in-place table workspace with existing records loaded, Add Product/Add Customer, and Save Setup Data. Minor polish: customers/products show two compiled view tabs and generic `NAME` first header while app-spec labels are `Business Name`/`Product Name`; orders detail `Fulfillment Status` details value shows `—` because status lives on `record.status`. Attribution: minor L5/platform presentation polish, not a structural gap. |
| 3. Dashboard structure and content | material | Simple `Open Orders` page with one `Open Wholesale Orders` list card; live pending order appeared, roasted order remained, delivered order disappeared after transition. |
| 4. Domain interaction patterns | material | UI create order POST returned 201 with payload `{order_number, order_date:"2026-12-28", quantity_kg:12, customer, coffee_product}` (no `status`); order started `Pending`; table actions `Move to Roasted` → `Roasted` → `Move to Delivered` → `Delivered`; setup saved 1 new coffee product + 1 new customer via 201s, existing records preserved. |
| 5. Workflow presentation | material | Status badges visible in orders table; `Move to Roasted` / `Move to Delivered` actions in each row; detail page shows Workflow card/state; delivered row shows `Fulfilled` and no further transition. |
| 6. Role experience | material | Single staff `wholesale-operator` experience; no invented role switching or role-specific portals; platform account menu remains. |
| 7. Baseline transformation | material | Generic baseline sidebar and collaboration modules are subordinated/hidden in app routes; domain header and operational pages carry the experience. Platform topbar (search/commands/user) remains as platform chrome. |
| 8. Scope fidelity | material | Only wholesale customers, coffee products, wholesale orders, fulfillment, open-orders dashboard and setup are implemented; no inventory, suppliers, purchasing, loyalty, online ordering, subscriptions or notification automations. |

No L1–L4 blockers remain for this pilot case. Remaining shortfalls are minor L5/platform presentation polish (duplicate app-spec view tabs, first-column header wording, record detail status display), not transformation-fidelity failures.

## Actual experience (run 7, paired legacy control)

Inspected through preview built from commit `c458e456…`, preview DB clone `bop_org_bench_legacy_r0097`, same frozen seed (`runs/2026-12-29-r009-paired-legacy-7/`).

| Dimension | Rating | Evidence / layer attribution |
| --- | --- | --- |
| 1. Information architecture and navigation | material | Domain sidebar (Overview, Wholesale Orders, Wholesale Customers, Coffee Products, Setup) plus topbar; minor duplicate `Setup`/`Open setup` links. |
| 2. Page archetypes and composition | material | Custom Overview hero, custom setup form, customers/products/orders tables; orders table is generic entity view with no workspace action column. |
| 3. Dashboard structure and content | material | Open Orders card with same pending/roasted filter; evaluator-API-created pending order appeared on dashboard. |
| 4. Domain interaction patterns | partial | Setup works (loaded 1 product + 1 customer via 201s, existing preserved). Direct UI order creation fails: form renders required `Fulfillment Status` and sends `status:"pending"` plus ISO date `2026-12-27T18:30:00.000Z`; backend returns HTTP 400 `data.status: status is managed by workflow transitions`; no order persisted. Only evaluator API creation omitting status/date format succeeded. Attribution: legacy generation/direct app-spec implementation defect (no domain compiler guard or custom interaction contract). |
| 5. Workflow presentation | partial | Status shown in orders table; progression only via opening record detail (`Move to Roasted`); not directly in the orders workspace. |
| 6. Role experience | material | Single staff experience; no invented roles. |
| 7. Baseline transformation | material (with boundary risk) | Replaced generic sidebar with domain navigation by modifying shared `frontend/components/shell/org-shell.tsx` and shell CSS globally, rather than scoping transformation to app routes. This affects non-app organization surfaces and bypasses the platform-shell retention/extension discipline used by the domain run. |
| 8. Scope fidelity | material | No invented out-of-scope modules in the app UI. |

## Layer attribution and causal reading

- **Domain-driven candidate (L1–L5):** L1 domain model, L2 capability mapping, L3 UI specification, L4 compilation and L5 implementation all succeed for the intended Copper Kettle experience. Earlier failures were pipeline control-plane/compilation defects and were fixed generically (scope validation for materialized paths, canonical app spec sync, `card.filter`, theme materialization, workflow status optionality, navigation/composition/payload prompts/contracts).
- **Legacy candidate:** visually domain-shaped for this simple brief, but fails primary order creation through UI (application defect from direct app-spec generation without the workflow/date contract) and globally edits the shared organization shell. Its presentation/IA improvements do not compensate for the broken domain interaction.
- **Attribution boundary:** the difference is attributable to the domain-driven pipeline's explicit domain model → UI spec → compiled App Spec/custom-frontend chain and interaction constraints, not solely to theme or prompt drift. This is one paired case; a broader formal comparison would rerun multiple businesses with the same frozen rubric.

## Evidence index

- Run 5 (exploratory, order creation failed): `runs/2026-12-28-r009-exploratory-domain-5/` — `specified-evaluation.json`, `browser/`, `interactions/`, `report.md`, `results.json`.
- Run 6 (domain-driven, success): `runs/2026-12-28-r009-exploratory-domain-6/` — `specified-evaluation.json`, `browser/`, `interactions/`, `report.md`, `results.json`.
- Run 7 (paired legacy control): `runs/2026-12-29-r009-paired-legacy-7/` — `browser/`, `interactions/`, `report.md`, `results.json`.
- Raw WSL runs remain under `/root/veyra-builder-bench/data/benchmark/`; preview databases are local clones (`bop_org_bench_legacy_r0096`, `bop_org_bench_legacy_r0097`), not production data.
- Frozen R-009 protocol/reference/manifest and frozen R-005/R-006/R-007/R-008 artifacts were not modified. Application verification subsystem remains frozen infrastructure; no scenarios were added or expanded. No commit or push was performed.
