# R-005 — Current-State Decision-State Inventory

**Generated:** 2026-12-24  
**Method:** read-only source audit and inspection of R-003/R-004 research evidence; no model calls, no executable validator, no production fixes  
**Baseline authority:** R-004 bounded verdict `not_supported` (gate cannot prove decision-state trustworthiness before generation)  
**Companion contract:** `docs/experiments/R-005-verification-contract.md`

This inventory records the unmodified decision-state implementation that R-005's contract is written against. It describes current behavior and gaps only. It does not apply fixes, change schema/migrations/gates, or establish production carry-forward behavior.

---

## 1. Stored state and schema

| Artifact | Location | What exists | Contract-relevant gap |
|---|---|---|---|
| Brief revisions | `migrations/000011_customization_brief.sql` | `customization_brief_revisions` stores `organization_id`, monotonic per-org `revision`, `business_description`, `blueprint_json`, `setup_data_json`, `seed_json`, `created_at`; `UNIQUE(organization_id, revision)` | No provenance presence marker, input manifest, discovery artifact binding, decision identity/schema version, or checkpoint |
| Visual direction | `migrations/000013_brief_visual_direction.sql` | `visual_direction TEXT NOT NULL DEFAULT ''` on brief revisions | Discovery input projection is not hashed or versioned |
| Provenance columns | `migrations/000018_spec_contract.sql` | nullable `contract_version INTEGER`, nullable `provenance_json TEXT` on `customization_brief_revisions` | Absence of provenance is indistinguishable at the API/gate lookup from an explicit zero-decision ledger; no completeness/expected-set proof, no canonical digest, no snapshot relationship constraint |
| Decision rows | `migrations/000018_spec_contract.sql` | `spec_decisions` has `id`, `revision_id`, `organization_id`, `path`, `origin`, `assumption_class`, nullable `evidence`, nullable `question`, `blocking INTEGER DEFAULT 0`, nullable `decision_id`, nullable `resolved_by`, nullable `resolved_at`, `created_at`; `UNIQUE(revision_id, path)`; indexes on `(organization_id, blocking)` and `revision_id` | No stable decision ID assignment/validation, no content/question/dependency digests, no origin-evidence digest, no authorization events, no conflict-group resolution table, no versioned dependency projection |
| Authorization evidence | — | No table or column for authenticated actor principals, roles/permissions, grant/revoke events, or exact-binding event payloads | Resolution metadata (`resolved_by`, `resolved_at`) is the only actor/time record; `resolveSpecDecisionAction` accepts optional caller strings |
| Revision provenance snapshot | `provenance_json` column | Written as `{"version":1,"decisions":[...]}` by `saveSpecProvenance` and `resolveSpecDecision` | Duplicates rows by path, but there is no general representation-agreement verifier or stored presence/completeness proof |

---

## 2. Storage behavior

| Function | Location | Observed behavior | Gap against R-005 contract |
|---|---|---|---|
| `saveSpecProvenance` | `lib/spec-provenance-store.ts:55-99` | In one transaction: deletes existing rows for revision, inserts sorted decisions (OR-ing stored `blocking` with `originIsBlocking(origin)`), updates revision `provenance_json` and `contract_version=2`; returns `{version:1, decisions}` | No input/manifest binding, completeness check against `E`, metadata authorization/evidence revalidation, canonical content/dependency digest, event creation, or cross-representation verification. Persists caller-supplied origin/metadata as-is |
| `getSpecProvenance` | `lib/spec-provenance-store.ts:101-112` | Reads rows sorted by path; returns `null` whenever zero rows, even if revision columns record explicit provenance | Collapses "no provenance ever recorded" and "explicitly recorded zero decisions" at API/gate boundary |
| `getBlockingSpecDecisions` | `lib/spec-provenance-store.ts:115-118` | `blockingDecisions(getSpecProvenance(revisionId))` | Depends on stored flags/origin classification; no completeness/integrity check |
| `getBlockingSpecDecisionsForOrg` | `lib/spec-provenance-store.ts:121-132` | Selects latest revision by `revision DESC LIMIT 1`; no revision ⇒ `{revisionId:null, decisions:[]}`; otherwise returns blockers of latest revision | Returns no blockers for missing provenance, explicit empty ledger, or latest revision absent from ledger; does not verify input binding, discovery artifact, freshness, or authorization |
| `resolveSpecDecision` | `lib/spec-provenance-store.ts:146-184` | Requires existing revision and existing provenance (`NO_PROVENANCE` otherwise); calls `resolveProvenanceDecision`; transaction updates row `origin`, `blocking=0`, `evidence`, `resolved_by`, `resolved_at`, and rewrites `provenance_json` | No authorization event; a row can become non-blocking by metadata update; no freshness/completeness/version/evidence revalidation on update; no immutable audit history |
| `briefHasBlockingDecisions` | `lib/spec-provenance-store.ts:202-204` | True iff latest revision lookup has blocking decisions | Inherits all lookup gaps |
| `withDbTransaction` | `lib/spec-provenance-store.ts:207-209` | Generic transaction helper | Revision creation and provenance write are not combined under it by the setup actions |

### Contract helper path

| Function | Location | Observed behavior relevant to state trust |
|---|---|---|
| `consequentialPaths` | `lib/app-spec-contract.ts:156` | Derives consequential target paths from a blueprint |
| `originIsBlocking` | `lib/app-spec-contract.ts:207` | Classifies blocking origins (`inferred`, `unresolved`, `baseline_derived`, etc.); resolved rows rewrite `origin` to legacy `operator_confirmed` |
| `validateSpecProvenanceInput` | `lib/app-spec-contract.ts:215` | Contains input validation (for example `customer_stated` requires evidence), but `saveSpecProvenance` does not rerun it on persistence |
| `normalizeProvenance` | `lib/app-spec-contract.ts:306` | Reconciles blueprint paths with prior provenance; can materialize newly consequential paths as unresolved blocking decisions (R-004 `semantic_added_consequential_path` refuted the gate: 66 rows, 1 blocking) |
| `semanticFingerprint` | `lib/app-spec-contract.ts:969` | Produces a semantic fingerprint helper; no stored fingerprint or digest binding is enforced by the gate |
| `resolveProvenanceDecision` | `lib/app-spec-contract.ts` | Applies a resolution by path, using caller `origin`/`evidence`/`resolvedBy`/`resolvedAt` defaults; no authorization event |

R-004/R-003 established that `normalizeProvenance` is not a verification boundary: normalization can add blockers while stale/semantic information remains accepted when the gate runs. Under the R-005 contract, normalization is a versioned recomputation input, not a repair step or authorization substitute.

---

## 3. Revision write and carry-forward paths

| Path | Location | Observed order | Gap |
|---|---|---|---|
| `saveBriefRevision` | `lib/customization-brief.ts:488-...` | Validates blueprint; in one transaction inserts a new revision row copied from prior defaults, then updates project description when supplied; returns new revision | Inserts no provenance rows, no provenance snapshot, no contract version; a new revision starts with `provenance_json`/`contract_version` NULL and zero `spec_decisions` rows |
| `generateBlueprintAction` | `app/orgs/[slug]/setup/actions.ts:109-161` | Runs discovery; `saveBriefRevision` (`:130`); conditionally `saveSpecProvenance` (`:138-140`) if discovery produced `contractVersion===2` and provenance; then returns unresolved error if discovery reported unresolved decisions | Revision and provenance writes are separate; a failure between them leaves a latest revision without provenance; no gate/enforcement here |
| `saveBlueprintAction` | `app/orgs/[slug]/setup/actions.ts:164-208` | Validates edited blueprint; gets prior latest (`:187`); `saveBriefRevision` (`:188`); reads prior provenance (`:195`); if present, writes `normalizeProvenance(blueprint, priorProvenance)` into new revision (`:196-202`) | Non-atomic revision+provenance; if prior provenance is missing/null, new revision is left unrecorded; carry-forward uses path-based normalization without recomputed dependency projections, discovery-input binding, metadata revalidation, or reauthorization; R-004 production action probe did not execute faithfully (`not_evaluated`) |
| `saveSetupAction` | `app/orgs/[slug]/setup/actions.ts:250-304` | Validates setup answers/seed rows; `saveBriefRevision` (`:283`); reads prior provenance (`:291`); conditional `normalizeProvenance` write (`:292-298`) | Same non-atomic/carry-forward gap; R-004 production action probe `not_evaluated` |

R-004's production action attempts (`saveBlueprintAction`, `saveSetupAction`) both returned `Invariant: static generation store missing in revalidatePath(...)` after DB side effects were observed; R-004 excluded those side effects from production-path evidence and recorded both as `not_evaluated`. R-005 does not convert them into evidence.

---

## 4. Resolution and authorization surfaces

| Surface | Location | Observed behavior | Gap |
|---|---|---|---|
| `resolveSpecDecisionAction` | `app/orgs/[slug]/setup/actions.ts:211-247` | Loads latest revision; accepts form `path`, optional `origin` only if `customer_stated` or legacy `operator_confirmed`, optional `evidence` (required only for `customer_stated`), `resolvedBy` from form or default `"operator"` (`:231`); calls `resolveSpecDecision` | No authenticated principal/session check, no role/permission check, no explicit grant/revoke event, arbitrary caller string accepted as actor; legacy `operator_confirmed` used as origin |
| Spec-decisions API | `app/api/orgs/[slug]/spec-decisions/route.ts:1-130` | `GET` returns latest revision provenance + blockers; `POST` accepts body `{path, origin?, evidence?, resolvedBy?, resolvedAt?}` and resolves on latest revision; comments describe localhost single-operator console | No authenticated human/role/permission binding, no event record, accepts caller-supplied resolution metadata; no input-freshness/manifest check |
| Legacy `operator_confirmed` handling | `worker/pipeline.ts` / provenance contract | Legacy rows use `origin="operator_confirmed"` and `resolvedBy`, `resolvedAt`; `resolveSpecDecision` sets `origin=operator_confirmed`, `blocking=0` | Under R-005 contract, `operator_confirmed` is not a valid origin; authorization must be a separate immutable event from an authenticated permitted human operator |

---

## 5. Gate implementation and coverage

| Entry / function | Location | Current decision check | Gap |
|---|---|---|---|
| `runPipeline` | `worker/pipeline.ts:4060-4091` | Loads iteration; looks up org by slug (`:4070-4072`); if org exists, calls `getBlockingSpecDecisionsForOrg(org.id)` (`:4074`) and throws naming blocking paths/classes if non-empty (`:4075-4082`); then builds context and executes pipeline (`:4084-4087`) | Only check in the pipeline. If org lookup is missing, check is skipped (`:4073`). It checks latest-revision stored blockers only: no ledger presence/completeness, expected-set recomputation, discovery artifact validity/staleness, representation agreement, metadata/evidence validation, dependency freshness, authorization events, input-manifest binding, version support, or TOCTOU checkpoint |
| `generateInitialVersion` | `worker/generate.ts:212-262` | Checks budget; provisions org worktree (`:241-242`); reserves tokens (`:244-247`); creates generation iteration (`:249`); resolves latest brief (`:251-253`); calls `runPipeline` (`:254-262`) | Provisioning, token reservation, and iteration creation happen before `runPipeline`'s decision gate; contract requires barrier before planning/enrichment/model/state-changing effects |
| `startIteration` | `worker/iterations.ts:502-616` | Validates batch/spec clarification; creates iteration row (`:547`); reserves token estimate (`:600-601`); transitions feedback (`:604`); launches `runIterationAsync` in background (`:610`) | No decision-state barrier; token ledger reservation and feedback state transition occur before any gate |
| `runIterationAsync` | `worker/iterations.ts:363-...` | Claims screenshots (`:365`); loads items/specs; calls `enrichIterationRequirements` (`:373`) — may invoke requirement enrichment (model when host auth configured, deterministic fallback otherwise) before pipeline; then transitions feedback and invokes `runPipeline` later | Requirement enrichment can run model calls before the `runPipeline` gate; no decision barrier at iteration entry |
| `resumeIteration` | `worker/pipeline.ts:4118-4180` | Resumes paused iteration; when override stage exists, enters `continueOverride` directly (`:4129-4155`); if no resume point, finalizes `completeIteration` (`:4157-4171`); else calls `executePipeline` directly (`:4173-4179`) | No decision-state gate on resume/continuation or override path |
| `retryEscalated` | `worker/pipeline.ts:4187-4216` | Validates escalated row; transitions to running, resets attempt, starts generation cycle, syncs job, reopens feedback, calls `runPipeline` (`:4215`) | Reaches `runPipeline` gate, but after state transitions that precede it; gate still has all `runPipeline` limitations |
| `overrideEscalation` | `worker/pipeline.ts:4321-4415` | Validates actor/reason and visual-only eligibility; transitions iteration, writes override artifact ahead, calls `continueOverride` (`:4398-4401`) | No decision-state gate; promotion/review override path bypasses `runPipeline` |
| `continueOverride` | `worker/pipeline.ts:4264-...` | Promotes/respawns candidate and applies override continuation | No decision-state gate; direct promotion/resume mutation path |
| `reconcileStrandedIterations` | `worker/recovery.ts:236` | Pauses stranded iteration rows; does not auto-resume | No automatic gate bypass found; future resume enters `resumeIteration` gap |

---

## 6. Discovery input and policy boundary

- `worker/discovery.ts` normalized discovery input consumes business description/description, visual direction, and profile fields `businessName`, `businessType`, `tagline`.
- Blueprint output `spec.app.tagline` was observed as output-only and not part of discovery input in the audited source path.
- R-005 contract locks a fail-closed classification: a field is excluded from discovery completeness only when a versioned policy explicitly classifies it as non-consequential; unclassified fields are discovery-relevant. A discovery-relevant input edit invalidates pinned discovery completeness (`R005_DISCOVERY_STALE`) until re-discovery; resolution freshness is evaluated separately.
- The current implementation stores no discovery input projection digest, pinned discovery artifact lineage, or classification policy reference on the revision or ledger.

---

## 7. R-004 evidence carried forward (baseline, not re-run)

R-004 evaluated a fresh deterministic audit over frozen R1.4 source and 23 scenarios:

| Outcome | Count | Meaning for this inventory |
|---|---|---|
| `refused_validly` | 5 | Gate refused controls/unresolved/incidental-refusal states; refusal mechanisms were stored blockers/origin blocking, not integrity verification of drift |
| `admitted_validly` | 2 | Positive controls admitted because the unmodified gate had zero blockers; under R-005 contract these synthetic `operator_confirmed` rows without authorization events are not conforming authorization |
| `admitted_invalidly` | 12 | Missing provenance new revision (+repro), explicit empty ledger, incomplete ledgers (dropped all blockers, dropped one resolved decision), row/snapshot disagreement (`snapshot_blockers_rows_resolved`), missing actor, missing timestamp, `customer_stated` no evidence, copied cross-revision resolved ledger, relevant currency change, relevant rule change |
| `refused_invalidly` | 0 | None observed |
| `not_evaluated` | 2 | Real production `saveBlueprintAction` / `saveSetupAction` carry-forward attempts did not execute faithfully (`static generation store missing in revalidatePath(...)`); before/after DB states show rev2 with 65 rows/0 blocking but are not counted as production-path evidence |
| `policy_dependent` | 2 | Brief-only change and unrelated tagline edit: under R-005 locked path/value policy, brief-only change becomes `R005_DISCOVERY_STALE`; explicitly policy-excluded blueprint tagline change preserves resolution/completeness |

Representability finding from R-004 remains a contract target: raw columns can distinguish missing vs explicitly recorded zero decisions, but `getSpecProvenance` returns `null` on zero rows, so API/gate lookup collapses them; incomplete/complete are representable, but the current implementation has no built-in completeness marker or verification.

---

## 8. Enforcement and conformance boundary

The contract requires the verification barrier at every operation that can begin generation, regeneration, requirement enrichment/model analysis, planning/implementation/review retries, resume/override/promotion, or version production/shipment (`ENFORCE-1`, `ENFORCE-2`). Today only `runPipeline` contains a blocker lookup, and its placement/inputs are insufficient per Sections 2–5 above.

No fixes, schema/migrations, gate changes, production-path mocks, executable validator, model calls, Phase 2 execution, commits, or pushes are authorized by R-005. R-005 adds only the contract, this inventory, a conformance matrix, declarative fixtures, and a manifest.
