# R-009 — Domain-Driven UI Transformation Fidelity

Status: protocol frozen for the Copper Kettle pilot. Evaluator-owned; not shown to generation agents.

## Question

Does `BUILDER_DOMAIN_DRIVEN_MODE=on` produce an application whose information architecture, navigation, page composition, dashboard structure, interaction patterns and workflow presentation are materially shaped by the business domain, rather than a themed baseline shell?

The immediate engineering objective is to make domain-driven UI generation work. R-009 is the evidence frame that tells us which layer of the chain is failing.

## Two separate results

1. The legacy candidate `863a161ef990a2277c5fee3ff68894b791cb49e2` (benchmark `2026-12-26-deepseek-demo-legacy-scope-fix`) is a historical reference, not a causal control. It predates the domain-driven architecture pipeline and other changes.
2. A causal comparison uses paired runs from the same worktree commit, baseline SHA, frozen brief, model, token budget and implement mode (`legacy`, task parallelism `off`), differing only in `BUILDER_DOMAIN_DRIVEN_MODE`.

The first R-009 run is exploratory. It is diagnostic and is not a formal effect estimate. The paired legacy/domain-driven run is the formal comparison after the rubric and intended-experience reference are frozen.

## Case

Pilot case: `copper-kettle-wholesale`, frozen brief `scripts/research-briefs.ts#WHOLESALE_BRIEF` (`d53c221b…cba47`) and visual direction `WHOLESALE_VISUAL` (`2229dabb…bc94`). The brief is deliberately small: customers, coffee products, wholesale orders, list/table views, one open-orders dashboard, a setup form, and explicit exclusions. The intended-experience reference is grounded strictly in that brief; features from other business examples (inventory depth, suppliers, purchasing, role-specific portals) are not required here.

Model for all roles: `opencode-go/deepseek-v4.1-flash`. Implement mode: `legacy`; task parallelism: `off`. Feedback/evolution fidelity is out of scope for this first milestone; runs are generate-only.

## Three artefacts

### 1. Intended experience

Evaluator-owned expectations in `docs/experiments/R-009/copper-kettle-intended-experience.json`. It is authored from the frozen brief before evaluation, never included in generation prompts, and frozen by file hash. It defines required operational structure, page purposes, workflow presentation, scope exclusions, non-requirements and anti-cosmetic disqualifiers.

### 2. Specified experience

The generated domain architecture artefacts, extracted from the candidate worktree and plan stage:

- `app-spec/domain.json` (`veyra-domain-model-1`)
- `app-spec/capability-mapping.json` (`veyra-capability-mapping-1`)
- `app-spec/ui-spec.json` (`veyra-ui-spec-1`)
- `app-spec/traceability.json` (`veyra-traceability-1`)
- compiled `app-spec/app.json`
- generated architecture decisions and source diff

Questions at this boundary:

- **Domain modelling:** does the domain model capture the brief's operational entities, fields, relationships, open-orders definition and status workflow without inventing scope?
- **Capability mapping:** do dispositions/destinations fit the domain, or is generic baseline capability reused where business-specific UI is needed?
- **UI specification:** does the UI spec describe navigation, page purposes, page composition, dashboard content, roles and interactions with enough specificity that a competent implementer could build the intended experience from it?
- **Compilation:** does compilation preserve the specified structure and semantics, or flatten custom pages into generic entity lists or prose requirements?

Reuse `lib/domain-architecture/evaluation.ts` structural checks where useful; those checks are necessary but not sufficient for transformation fidelity.

### 3. Actual experience

The running generated application inspected independently of the generator's own claims:

- candidate revision, built app and reachable routes;
- navigation hierarchy, labels and landing surface;
- page composition, dashboard content and presentation;
- browser interaction for order creation, status progression, customer/product lists and setup;
- source mapping from UI spec onto implemented routes/components;
- baseline residual inventory (generic baseline shell, objects or navigation still dominant).

## Failure attribution

Every observed gap against the intended experience is attributed to the earliest layer that fails:

| Code | Layer | Test |
| --- | --- | --- |
| L1 | Domain modelling | Intended operational structure or necessary entity/workflow/rule is missing, distorted or invented at the domain model. |
| L2 | Capability mapping | Domain model has it, but disposition or implementation destination is unfit (for example, authorized reuse of a generic baseline shell for a domain workspace). |
| L3 | UI specification | Mapping is fit, but the UI spec omits or under-specifies information architecture, page composition, interactions or workflow presentation. |
| L4 | Compilation | UI spec specifies it, but compiled App Spec/custom-frontend requirements lose or flatten the structure/semantics. |
| L5 | Implementation | Compiled artefacts and spec carry it, but the implemented application omits it or falls back to baseline patterns. |

If an environment/tooling problem prevents evaluation, record it as not attributable to the architecture.

## Evaluation dimensions and ratings

Each dimension is rated `material`, `partial` or `absent` with evidence (artifact path/route/DOM/browser observation), plus a layer attribution for every shortfall:

1. **Information architecture and navigation** — domain operational destinations exist and are reachable; order workspace is primary; navigation targets are domain objects, not generic project-management objects; baseline navigation is replaced or subordinated.
2. **Page archetypes and composition** — orders workspace, customers, coffee products, setup and dashboard pages exist with the composition and fields needed for their operational purpose; not bare renamed generic pages.
3. **Dashboard structure and content** — the open-orders dashboard shows pending and roasted orders (not delivered) with useful order context; it is not a generic metrics shell.
4. **Domain interaction patterns** — order creation linked to customer/product with required fields; fulfillment status progression presented and operable; setup load; list operations.
5. **Workflow presentation** — pending/roasted/delivered states are visible and progression is discoverable; not hidden in generic record editing.
6. **Role experience** — single staff workflow as stated in the brief; no invented role-switching or permission surface required.
7. **Baseline transformation** — generic baseline shell/objects are not the dominant application frame; domain shell and navigation carry the experience.
8. **Scope fidelity** — excluded features (loyalty, online ordering, subscriptions, notification automations) are absent; no invented inventory/supplier/purchasing modules.

## Anti-cosmetic rules

Transformation is not established by:

- palette, typography or component-style changes;
- renamed generic pages whose content remains generic;
- unreachable pages or pages with no data/action behind them;
- a few domain labels added to a baseline project-management shell;
- extra domain tables that are not part of the intended operational experience.

Dimensions 1 and 2 require real structural evidence (routes/components/composition/interactions), not screenshots alone.

## Procedure

1. Freeze this protocol and `copper-kettle-intended-experience.json` by hash in `docs/experiments/R-009/manifest.json`.
2. Exploratory run: `legacy-domain` arm with `BUILDER_DOMAIN_DRIVEN_MODE=on`, generate only, fresh org/worktree, DeepSeek all roles.
3. Extract specified artefacts; inspect actual application through browser; record layer attribution and finding severity.
4. Fix the earliest failing layer with general pipeline changes (no Copper Kettle-specific templates).
5. Repeat until the exploratory candidate demonstrates business-shaped UI transformation or the limiting layer is clearly documented.
6. Formal comparison: paired `legacy` and `legacy-domain` arms on the same commit with identical brief, budget and model; evaluate with the frozen reference. Record the legacy result separately from the historical `863a` reference.
7. Retain raw runs outside docs; copy only compact evidence and reports into `docs/experiments/R-009/runs/`.

## Success for this milestone

A domain-driven candidate exists whose actual experience materially realizes the intended business-shaped architecture across the dimensions above, with a traceable chain:

`intended experience → specified domain/mapping/UI → compiled App Spec/custom requirements → implemented routes/components → browser-observed behavior`

The paired legacy control does not satisfy those dimensions on the same commit, and the observed difference is attributable to the domain artefacts rather than theme or incidental prompt drift.

If the candidate fails, the result is a specific layer diagnosis with evidence, not a vague verdict. Fixes must target that layer and be re-evaluated.

## Boundaries

- Application verification remains frozen infrastructure; its scenarios may be run against the candidate as secondary actual-experience evidence, but no expansion is in scope.
- Do not modify frozen R-005/R-006/R-007/R-008 artefacts or baseline `276c2345…74acb`.
- Do not commit or push without owner authorization.
