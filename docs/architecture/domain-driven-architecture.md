# Domain-Driven Architecture: Baseline-as-Capability-Source

VEYRA's baseline is a platform capability source, not the application template.
Layer 3 (application experience) is derived from Layer 2 (business domain),
and Layer 2 references Layer 1 (platform foundation) only through the versioned
baseline capability catalogue. App Spec v1, protected platform invariants and
frozen baseline `276c2345b4328aa6a9f7a68ebfd827f13c774acb` are unchanged.

## Layers and artifacts

| Layer | Purpose | Artifacts |
| --- | --- | --- |
| Layer 1 — Platform foundation | Protected infrastructure, baseline capability catalogue, UI composition registry | `lib/domain-architecture/catalogue.ts` (catalogue + registry pinned to baseline SHA) |
| Layer 2 — Business domain architecture | Requirements, contexts, capabilities, entities with data ownership, workflows, roles, rules, explicit unresolved decisions | `app-spec/domain.json` (`veyra-domain-model-1`) |
| Capability decisions | Explicit `reuse / extend / introduce / replace / exclude` mapping with rationale, reuse-limitation acknowledgement, protected approval references, destination | `app-spec/capability-mapping.json` (`veyra-capability-mapping-1`) |
| Layer 3 — Domain-driven application experience | Navigation, dashboards, pages, sections, role experiences, custom-frontend justifications | `app-spec/ui-spec.json` (`veyra-ui-spec-1`) |
| Derived traceability | Bidirectional requirement ↔ domain ↔ mapping ↔ UI ↔ compiled App Spec ↔ implementation ↔ evidence graph | `app-spec/traceability.json` (`veyra-traceability-1`) |

All new sidecars are pipeline-owned: they carry `owner: "pipeline"` and, once
materialized, a `sourceRevision` and detached `integrity.contentHash` seal
(computed over the artifact without `integrity`). Gates regenerate the expected
sealed files from the approved contract and reject missing, stale or modified
committed sidecars.

### Baseline capability extraction

Each capability separates identity from implementation location:

- identity: `id`, `catalogueVersion`, `baselineSha`, `contractVersion`, `responsibility`
- contract: interfaces, operations, events, permissions, data ownership, dependencies, extension points, reuse limitations
- implementation references: `path`, `kind`, optional `symbol`, `verifiedSha`
- compatibility/verification: `current | stale | incompatible`, `verified | stale | incompatible | unverified`, missing paths

Capability identity survives implementation-path moves; missing paths are
flagged `stale` deterministically. Contract-version changes or capability
removal are breaking (`diffCatalogues`). `verifyCatalogueAgainstTree` verifies
all implementation paths against a pinned baseline tree; the curated catalogue
has 13 capabilities and was verified against the real baseline repository at
`276c2345b4328aa6a9f7a68ebfd827f13c774acb` (`scripts/domain-architecture.ts
verify-catalogue --baseline-repo <checkout>`).

Protected platform capabilities are marked `protected` with protected invariant
ids; non-reuse dispositions against them require an explicit
`protectedApprovalRef` in the capability mapping.

### Domain model minimum-sufficiency

The domain model is deliberately minimal and flexible:

- requirements with stable ids and priorities; every element references declared requirements
- bounded contexts (a single context is valid; no forced microservice split)
- capabilities, entities with explicit ownership (`ownerContext`, `readableBy`, `writableBy`, `createdByWorkflows`, `transitionedByWorkflows`, `invariants`, `exposedVia`), workflows, roles, rules
- optional events (omit unless the business needs them)
- provenance (`customer_stated | brief | inferred | unresolved`); inferred/customer-stated facts need requirement references
- incomplete discovery stays explicit: `provenance.source: "unresolved"` requires an `unresolvedDecisions` entry whose `affects` names the qualified element (`entity:<id>`, `capability:<id>`, ...)

Validation rejects orphan contexts/entities/workflows/roles/capabilities,
ownership writes without a writable owning context, invalid relation targets,
workflow transitions to unknown states, and unresolved elements without an
explicit decision.

### Capability mapping

Every domain capability maps exactly once with a disposition, baseline
capability ids, rationale, requirement refs and implementation destination
(`app_spec | custom_frontend | platform_extension | unresolved | excluded`).
`reuse/extend/replace` require baseline capabilities; `introduce` requires a
new capability description/module boundary; reuse of any capability with
documented limitations requires `reuseLimitationsAcknowledged: true`; `exclude`
is limited to should/could capabilities and must use destination `excluded`.

### UI composition registry and UI spec

The platform-owned `veyra-ui-composition-registry-1` defines page archetypes,
component contracts with `renderer: app_spec | custom_frontend`, layout
primitives, interaction patterns, design tokens, responsive and accessibility
rules, and composition rules.

UI spec pages/dashboards declare `domainContext`, purpose, roles, capabilities,
archetype, sections and explicit `expressibility` (`app_spec`,
`custom_frontend`, `platform_unsupported`, `unresolved`). Validation enforces:

- domain alignment: pages need a context, purpose, role/capability references and requirement refs
- no invented fields: section fields must exist on the referenced domain entity
- no dangling navigation: nav targets/capabilities resolve to pages/dashboards/entities/capabilities
- no direct database access from presentation components (`dataAccess` enum only; `direct_db` rejected)
- no arbitrary permission logic: roles are declared domain roles; unknown section keys rejected
- no unjustified design-system bypass: non-registry components need `customComponents` with justification/registryEquivalent; `app_spec` pages/dashboards may only use registry components with renderer `app_spec`
- accessibility requirements must be declared

### Deterministic compiler and total assignment

`compileDomainApplication` compiles domain entities/fields/relations, one
status workflow per entity (domain roles map via explicit `platformRole`),
entity views, App Spec dashboards (from `card` definitions), navigation and
rule-level `appSpecRule` entries into validated App Spec v1.

Unsupported semantics are explicit, never silently dropped:

- `custom_frontend` pages/dashboards/capabilities/roles/rules/workflows/events/navigation become `customFrontend` semantic requirements
- `platform_unsupported` items become `platformExtensions`
- `unresolved` pages/dashboards/capabilities/decisions become `unresolved`
- second workflows on one entity, custom rules, role experiences, events and non-entity navigation become explicit custom-frontend requirements
- every declared domain requirement receives at least one destination; unassigned requirements fail compilation

### Bidirectional traceability

`deriveTraceability` builds the graph deterministically from the three
artifacts, the compilation result and optional evaluation evidence. Forward
traversal answers "is this requirement represented and evidenced?"; backward
traversal (relation-aware) answers "why does this page exist?". Role visibility
and entity cross-links are excluded from requirement attribution to prevent
leaking unrelated requirements.

### Independent evaluation

`evaluateDomainArchitecture` reports:

- domain fidelity against an evaluator-owned reference domain (capability/entity/workflow recall, must-capability requirement)
- baseline capability reuse precision from evaluator judgments (unfit reuse fails)
- domain-to-UI traceability coverage: `represented / total requirements` and `validated / total requirements` (validated uses passing workflow/UI evidence; formula is `validated / applicable * 100`)
- six structural UI quality dimensions (domain alignment, information architecture, composition, consistency, usability, accessibility) + the seven explicit UI constraints; browser/behavior evidence can override structural pass/fail
- baseline integrity (protected capability references and approval boundaries; optional catalogue verification)
- evolution safety (regression evidence or `not_evaluated`)

Evaluation remains independent/evaluator-owned and non-blocking for promotion
until calibrated. Negative controls are covered by tests: unimplemented
requirement fails traceability; unacknowledged reuse fails validation; invented
field fails domain alignment; unfit reuse judgment fails mapping precision;
behavior evidence can fail a structurally passing dimension.

### Incremental regeneration

`planIncrementalRegeneration` compares two bundles and uses context ownership,
capability mapping and UI/compilation references to compute changed, impacted
and unaffected capabilities/entities/workflows/roles/rules/pages/dashboards,
plus affected App Spec entities/views/dashboards/rules and regression
requirement refs. Unchanged areas are preserved rather than rebuilt.

## Pipeline integration (opt-in)

`BUILDER_DOMAIN_DRIVEN_MODE=on` enables domain-driven planning:

- the plan prompt includes the Layer 1 catalogue, composition registry, exact domain/mapping/UI rules and the `contract.domainArchitecture` field (default prompts stay byte-identical when off)
- `TaskContract.domainArchitecture` is validated deterministically (`validateDomainArchitectureBundle`, including compilation)
- `clampTaskContract` auto-allows the canonical pipeline-owned sidecar paths unless protected/excluded
- the compiled App Spec is canonical in domain-driven mode: generate and iteration
  implement stages materialize it as `app-spec/app.json` alongside the sealed
  sidecars (`materializeAppSpecInWorktree` / `materializeDomainArchitectureInWorktree`),
  including in the P2 parallel setup commit; `contract.domainArchitecture` is
  authoritative for compilation over any `contract.appSpec`
- implement prompts and task context packets include the relevant domain slice/page semantics/mappings
- gates compare committed sidecars and `app-spec/app.json` against the contract-derived
  sealed files/compiled App Spec and fail closed with actionable diagnostics
- the enforced plan-correction vocabulary treats `domainArchitecture` as a top-level decision cell

Legacy contracts without `domainArchitecture` are unchanged.

## Domain stages

`worker/domain.ts` provides the separate offline/opt-in stages (domain model,
capability mapping, UI spec) with prompt builders, JSON reply parsing,
deterministic validation and an injectable runner. Tests inject runners; no
model calls happen in deterministic test runs. `runDomainArchitectureStages`
orchestrates the three stages and returns a validated bundle/compilation. The
stages are not wired into the default pipeline; the planner emits
`contract.domainArchitecture` when the opt-in mode is enabled.

## CLI

```
npx tsx scripts/domain-architecture.ts catalogue
npx tsx scripts/domain-architecture.ts verify-catalogue --baseline-repo <checkout> [--sha <sha>] [--previous <catalogue.json>]
npx tsx scripts/domain-architecture.ts fixtures
npx tsx scripts/domain-architecture.ts validate-domain --fixture wholesale | --file <domain.json>
npx tsx scripts/domain-architecture.ts validate-mapping --fixture wholesale --mapping <mapping.json>
npx tsx scripts/domain-architecture.ts validate-ui --fixture wholesale --ui <ui-spec.json>
npx tsx scripts/domain-architecture.ts validate-bundle --fixture wholesale | --bundle <bundle.json>
npx tsx scripts/domain-architecture.ts compile --fixture wholesale [--out <file>]
npx tsx scripts/domain-architecture.ts trace --fixture wholesale [--out <file>]
npx tsx scripts/domain-architecture.ts materialize --fixture wholesale [--revision <tag>] [--out <file>]
npx tsx scripts/domain-architecture.ts evaluate --fixture wholesale [--reference <ref.json>] [--evidence <evidence.json>] [--out <file>]
npx tsx scripts/domain-architecture.ts impact --before <bundle.json> --after <bundle.json> [--out <file>]
```

Frozen business fixtures (`lib/domain-architecture/fixtures.ts`) for wholesale
distribution, mobile physiotherapy and bespoke joinery differ in entities,
workflows, roles, capabilities and UI architecture and cover App Spec
compilation, custom-frontend pages, reuse with acknowledged limitations,
role experiences and incremental impact.

## Verification

Deterministic verification (Node v22.24.0 PATH, `--no-file-parallelism`, model
selection: DeepSeek; no model/API calls executed):

- `npx tsc --noEmit` clean
- new/updated suites: `lib/domain-architecture/domain-architecture.test.ts` (25),
  `lib/domain-architecture/materialize.test.ts` (6), `worker/domain.test.ts` (7);
  combined 9-file targeted suite (adds `app-spec-materialize`, `contracts`,
  `plan-contract-repair`, `plan-contract-stability`, `task-context`,
  `task-plan`) **107 passed**
- `worker/pipeline.test.ts`: **111 passed / 1 failed** — the pre-existing
  Windows path-split assertion (`.split("/")` on a backslash path) only; the
  three new domain pipeline tests (materialization/gates, tamper rejection,
  opt-in planning mode) pass
- `worker/iterations.test.ts`, `worker/generate.test.ts`,
  `tests/generation.test.ts`, `lib/architecture-policy.test.ts`,
  `lib/app-spec.test.ts`: **78 passed**
- `scripts/domain-architecture.ts verify-catalogue --baseline-repo <Modern-Clickup checkout>`:
  **13/13 capabilities verified** against baseline
  `276c2345b4328aa6a9f7a68ebfd827f13c774acb`, 0 missing paths, 0 issues
- CLI smoke (`fixtures`, `validate-bundle --fixture wholesale`, `evaluate`,
  `compile`, `trace`) exited 0; evaluation report for wholesale is `ok: true`

## Boundaries and limitations

- The UI composition registry is a contract/seed, not a visual generator; browser rendering and workflow behavior remain the frontend implementation and independent workflow evaluator's responsibility.
- Structural UI quality evaluation covers structure/traceability; browser-level accessibility/usability behavior requires separate evaluator evidence.
- Domain stages use the planner role when called without an injected runner; no live-model evaluation was run for this implementation.
- Domain-driven mode is opt-in; default legacy pipeline behavior, App Spec v1 runtime, protected invariants, benchmark arms and R-008 artifacts are untouched.
- Evaluation remains evaluation-only and non-blocking for promotion.
