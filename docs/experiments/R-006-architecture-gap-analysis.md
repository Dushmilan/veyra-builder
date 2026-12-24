# R-006 — Decision-State Architecture Gap Analysis

**Run:** R-006  
**Status:** draft for review; read-only analysis  
**Date:** 2026-12-24  
**Normative input:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Baseline:** R-004 decision-state verification verdict `not_supported` (unchanged)  
**Machine-readable traceability:** `docs/experiments/R-006-traceability.json`

## 1. Scope and Authorization

R-006 was authorized only as a read-only architectural analysis. No production code, schema, migration, gate, test, or fixture was changed. No executable validator was implemented, no production path was mocked, no model calls were made, no token spend occurred, no commit or push was performed, and Phase 2 was not executed.

R-006 does not modify the R-005 contract. It uses the R-005 clauses as the normative source and traces each clause into atomic obligations before classifying the current implementation. R-004 remains the decision-state verification baseline: the current gate cannot prove decision-state trustworthiness before generation. R-006 explains why at the architecture level and proposes candidate remedies for later review; it does not authorize implementation.

Two prior findings keep their original boundaries:

- R-004 synthetic resolutions and positive controls establish gate behavior only. They are not operator authorization and not production carry-forward evidence.
- Production carry-forward through `saveBlueprintAction` and `saveSetupAction` remains `not_evaluated` (the faithful attempts hit `Invariant: static generation store missing in revalidatePath(...)`).
- Discovery understanding remains bounded to R-002 Stage B R1.4 (one brief, one model, one call). R-006 makes no new claim about discovery completeness.

## 2. Method

### 2.1 Decomposition

All 59 R-005 clauses were decomposed into 128 atomic normative obligations. Each atom in `R-006-traceability.json` records:

- `atomId` and `parentClauseId`
- `normativeObligation`
- `evidence` with tier and exact file/line location
- `classification`
- `fixtureCoverage` (`status`, `fixtureIds`, `explanation`)
- `requiredFutureValidation`
- `rootCauseIds`
- `targetArchitectureComponent` (proposed, C1–C6 or `N/A` for boundary-only atoms)
- `implementationMilestone` (proposed, M0–M6 or `N/A`)
- `policyDecisionIds`

### 2.2 Evidence hierarchy

Every evidence item carries one of four tiers:

| Tier | Meaning |
| --- | --- |
| `direct_source` | Read directly from current source, schema, contract, or artifact with exact location. |
| `existing_test` | Existing repository test; not newly executed in R-006. |
| `previous_experiment` | R-003/R-004 or earlier bounded research evidence; not rerun in R-006. |
| `architectural_inference` | Reasoned consequence used to frame questions/unverified items; never alone sufficient to confirm a defect. |

### 2.3 Classification rubric

| Classification | Meaning |
| --- | --- |
| `confirmed_defect` | Direct code/runtime/prior-experiment evidence shows current behavior violates a normative obligation for a supported path. |
| `missing_capability` | No representation or mechanism exists in the inspected system to satisfy the obligation; nearest existing mechanisms are recorded. |
| `unverified` | A mechanism exists or may exist, but compliance cannot be established from read-only static evidence; the needed future test is named. |
| `satisfied` | Direct evidence demonstrates the obligation within a stated narrow scope; this is not a global compliance claim. |

### 2.4 Fixture coverage status

| Status | Meaning |
| --- | --- |
| `direct_fixture` | R-005 fixture case(s) directly reference the parent clause and exercise the obligation; fixtures remain declarative until a later executable validator. |
| `indirect_fixture` | Fixture(s) exercise the surrounding clause/state but do not directly assert this atom. |
| `requires_later_test` | No R-005 fixture directly covers this obligation; a future executable test is required. |
| `boundary_constraint` | Scope/process boundary; no runtime fixture is appropriate. |
| `other_justified` | Conditional/other case with justification; future applicability review required. |

Direct fixture coverage is recorded per atom, not inferred only from the parent clause. Every `direct_fixture` atom's fixture IDs were validated to be a subset of the parent clause's documented direct fixture references.

### 2.5 Root causes, policy, and hypotheses

Atoms were grouped by shared architectural root cause rather than by symptom or fixture family. Policy questions are recorded separately as open decisions, not resolved by design preference. The target architecture in `R-006-target-architecture.md` is presented as evaluated hypotheses, not a committed design.

## 3. Summary Results

| Measure | Count |
| --- | ---: |
| R-005 clauses traced | 59 |
| Atomic obligations | 128 |
| `confirmed_defect` atoms | 54 |
| `missing_capability` atoms | 63 |
| `unverified` atoms | 3 |
| `satisfied` atoms (narrow scope) | 8 |
| Architectural root causes | 10 |
| Confirmed-defect root causes | 5 |
| Missing-capability root causes | 5 |
| Open policy decisions | 6 |
| Clauses with direct fixture references | 47 |
| Clauses without direct fixture references | 12 |
| R-005 fixture cases | 45 |
| Fixture-referenced clause identifiers (including `FIXTURE-NOTE`) | 48 |

Atom-level fixture coverage: `direct_fixture` 91, `requires_later_test` 31, `indirect_fixture` 3, `boundary_constraint` 2, `other_justified` 1.

The 12 clauses without direct fixture references are not automatically defects. Their explicit dispositions are recorded in Section 7.

## 4. Findings by Investigation Area

### 4.1 Canonical representation, identity, digest, and versioning (C1; RC-05)

**Root cause RC-05 — No canonical identity, digest, or versioned schema protocol (`missing_capability`, 15 atoms).**

Current state:

- `migrations/000018_spec_contract.sql:10-35` stores a nullable `contract_version` and `provenance_json`; `spec_decisions` has nullable `decision_id` and no resolution-content digest, dependency-binding digest, presentation digest, or evidence digest.
- `lib/app-spec-contract.ts:953-971` (`semanticFingerprint`) uses a custom `stableStringify` + SHA-256 hex; there is no RFC 8785 canonical JSON or NFC-normalized text pipeline and no `sha256:<lowercase hex>` digest representation.
- `lib/agent-trace.ts:136-173` (`sha256Hex`/`hashJson`/`canonicalJson`) coerces non-finite numbers and non-JSON shapes to `null` rather than rejecting them.
- `CANON-1`, `CANON-2`, `CANON-3` have no direct fixture coverage because R-005 fixture `digestRef` tokens are opaque. They require later executable canonicalization and version vectors.
- `ID-1`/`ID-2`/`ID-3` are missing: identity fields are optional, no content/dependency digests exist, and no versioned algorithm is referenced or recomputed.
- `INT-1`/`INT-2` and `INT-4` depend on canonical comparison and explicit identity; duplicate IDs, unexplained extra records outside E, and stored-flag mismatches cannot be checked reliably.
- `CANON-3` has one confirmed defect atom: the current gate never reads `contract_version` or any schema version, so an unknown/unsupported required version is not rejected as unsupported at admission.

Architectural consequence: every other component (projection, ledger integrity, authorization binding, freshness, verifier, checkpoint) needs shared canonicalization and explicit version identifiers before exact-binding claims are testable.

### 4.2 Persistence, atomicity, and state representation (C3; RC-01)

**Root cause RC-01 — Non-atomic revision/ledger persistence with missing-as-empty collapse (`confirmed_defect`, 3 atoms).**

Current state:

- `lib/customization-brief.ts:488-550` (`saveBriefRevision`) validates and inserts a brief revision in its own transaction but writes no `spec_decisions`, `provenance_json`, manifest, or discovery artifact binding.
- `lib/spec-provenance-store.ts:55-98` (`saveSpecProvenance`) deletes/reinserts rows and rewrites `provenance_json`; it runs as a separate operation and removes the prior ledger before validation/completeness checks.
- `app/orgs/[slug]/setup/actions.ts` writes the revision first and calls provenance persistence separately (`saveBlueprintAction` at 164-208, `saveSetupAction` at 250-304, `generateBlueprintAction` at 109-161). A failure or omission between writes leaves the latest revision with no ledger.
- `lib/spec-provenance-store.ts:101-111` (`getSpecProvenance`) returns `null` whenever the decision row count is zero; `getBlockingSpecDecisionsForOrg` (121-132) returns no blockers when no revision exists or the latest revision has no rows. Missing provenance and an explicit empty ledger collapse at the lookup boundary.
- R-003 reproduced the missing-provenance silent-empty path on fresh isolated bundles. R-004 admitted missing provenance, explicit empty ledgers, and incomplete ledgers (`admitted_invalidly` outcomes).
- `PERSIST-1`, `PERSIST-2`, and `PERSIST-3` are confirmed defects; `STATE-2` is a confirmed defect; `STATE-1` cannot return `admissible` only for `verified_complete` because no such state exists.
- A reusable pattern exists at the database level: `withDbTransaction` (`lib/spec-provenance-store.ts:206-209`) and `BEFORE UPDATE/DELETE` abort triggers in `migrations/000001_init.sql:44-54`.

### 4.3 Origin, blocking, evidence, and authorization semantics (C4/C5; RC-03, RC-04)

**Root cause RC-03 — Origin, blocking, and resolution semantics contradict the contract (`confirmed_defect`, 13 atoms).**

Current state:

- `lib/app-spec-contract.ts:19-29` lists `operator_confirmed` and `legacy_unverified` as origins, whereas `AUTH-1` says origin and authorization are separate and `operator_confirmed` is not a valid origin.
- `lib/app-spec-contract.ts:207-209` (`originIsBlocking`) returns true only for `inferred` and `unresolved`. `baseline_derived`, `legacy_unverified`, `platform_default`, and unknown/future origins are not forced blocking; `AUTH-2`, `INT-2`, `SET-1` semantics are violated or unimplemented.
- `lib/app-spec-contract.ts:211-297` (`validateSpecProvenanceInput`) checks shapes/duplicate paths, non-empty customer evidence, and unresolved questions, but not exact quote/segment content-digest matching, duplicate decision IDs, canonicalization, versions, dependency bindings, or authorization. R-004 admitted customer-stated metadata without supporting evidence.
- `lib/app-spec-contract.ts:303-304` has a static unversioned `PLATFORM_DEFAULT_ALLOWED_PATHS = { "spec.app.theme" }`; `AUTH-4` requires a versioned rule catalog.
- `lib/app-spec-contract.ts:306-344` (`normalizeProvenance`) synthesizes blocking unresolved decisions for missing consequential paths, but retains model-supplied extra decisions outside the standard path set and carries no version/digest/projection/authorization.
- `lib/app-spec-contract.ts:989-1018` and `lib/spec-provenance-store.ts:146-183` (`resolveProvenanceDecision`/`resolveSpecDecision`) rewrite the row to `operator_confirmed` or `customer_stated`, set `blocking=0`, accept caller-supplied `resolvedBy`/`resolvedAt`/evidence, and default the timestamp. The spec-decisions API (`app/api/orgs/[slug]/spec-decisions/route.ts`) and setup action (`resolveSpecDecisionAction`) accept those caller fields with no auth/session/permission check. Existing test `lib/spec-provenance-store.test.ts:96-114` codifies this legacy clearing behavior.
- `AUTH-6.1` (every blocking decision in E has a recorded resolution) is satisfied only in the narrow store-geometry sense; authorization is not present.

**Root cause RC-04 — No authenticated human principal, permission source, or immutable authorization event substrate (`missing_capability`, 13 atoms).**

Current state:

- `lib/roles.ts:1-62` explicitly has no sessions, cookies, teams, or invitations; role is self-declared via JSON/header under loopback trust. `app/api/specs/route.ts:122-149` enforces owner-only transitions from a self-declared body/header role. These are not authentication.
- There is no organization permission model, session/channel verification, or immutable authorization-event table (`AUTH-8`).
- No effective-grant evaluator recomputes valid grant, revoke, supersede, expiry, permission-at-grant-time, or current binding digests (`AUTH-9`).
- No conflict-group authorization coverage model (`AUTH-10`).
- `AUTH-7` and `AUTH-11` are confirmed defects: caller-supplied actor strings or a resolution row alone can settle decisions; models/agents/services are not independently prevented from authorizing.
- `AUTH-12` non-blocking behavior is partly satisfied in narrow scope (`AUTH-12.1` and `AUTH-12.3` split), but resolution content is not integrity/freshness checked and conflicting non-blocking resolution is not checked.

Architectural consequence: the authorization layer cannot be built by tightening form validation. It requires a real authenticated principal/permission substrate and immutable exact-binding events. The choice of permitted roles is open decision PD-01.

### 4.4 Discovery, derivation, dependency binding, freshness, and conflict groups (C2; RC-06, RC-07)

**Root cause RC-06 — No pinned discovery/input manifest or versioned derivation, dependency, conflict, and equivalence model (`missing_capability`, 32 atoms).**

Current state:

- Discovery inputs are read from org/project/brief fields at call time (`worker/discovery.ts:71-86,138-172,879-889`); no input manifest, discovery projection digest, profile snapshot, or policy version exists (`migrations/000011_customization_brief.sql:9-19`, `000013_brief_visual_direction.sql`).
- `worker/discovery.ts:871-987` records `finalBlueprintSha256`/`semanticFingerprint`/`contractVersion`/`unresolved` count in trace metadata, but there is no revision/ledger binding, no append-only trigger, and no full normalized input projection/dependency evidence. `migrations/000014_agent_traces.sql:17-115` stores trace/blob metadata only.
- `worker/discovery.ts:180-194` lets the model emit provenance paths/content including `operator_confirmed`; deterministic normalization runs afterward against a fixed path set. `FRESH-1.2` (model must not choose exclusion boundaries or declare complete dependency set) is `unverified` pending an executable adversarial test.
- `lib/app-spec-contract.ts:156-205` has a code-defined deterministic `consequentialPaths` catalog, but it is unversioned and not a projection/dependency model.
- No expected-set derivation digest `E = D_pinned ∪ P_derived` (`COMP-1`, `COMP-3`, `COMP-4`), no pinned discovery schema/projection binding (`COMP-2`), no member/scope/lineage completeness check (`COMP-5`), no conflict-group predicate model (`SET-1..3`), no dependency projection/digests (`FRESH-1..4`, `FRESH-6`), and no versioned equivalence mapping (`COMP-6`, `FRESH-5.7`).
- `lib/app-spec-contract.ts:387-404` computes `provenancePathMap` during compilation and remaps paths by longest prefix; this map is not persisted, versioned, content-addressed, or checked for semantic/value equivalence.
- `FRESH-1.2`, `FRESH-5.7`, and `COMP-6.2` are `unverified`: static inspection shows likely nonconformance on rename/move/model-authority paths, but executable tests are required before confirming defects.

**Root cause RC-07 — Path-based carry-forward retains stale resolutions across semantic, value, rule, or version changes (`confirmed_defect`, 10 atoms).**

Current state:

- Setup actions carry forward prior provenance by path through `normalizeProvenance` without recomputing normalization, E, dependency projections, freshness, or authorization (`saveBlueprintAction`/`saveSetupAction`).
- R-004 admitted `semantic_relevant_currency_change`, `semantic_relevant_rule_change`, and `cross_revision_copied_resolved_ledger` at the gate. An added consequential path was refused only because normalization synthesized a new stored blocker.
- `PERSIST-2` and `PERSIST-3` are confirmed defects; `FRESH-5` also has confirmed-defect atoms for stale carry-forward and missing invalidation.

### 4.5 Gate admission, enforcement barrier, TOCTOU, and reasons (C5/C6; RC-02, RC-08, RC-09, RC-10)

**Root cause RC-02 — Gate is a stored-blocker lookup, not a recomputed verification predicate (`confirmed_defect`, 20 atoms).**

Current state:

- `worker/pipeline.ts:4060-4091` reads latest stored blockers through `getBlockingSpecDecisionsForOrg` only when the org lookup returns a row, and throws if that list is non-empty. If the org row is absent the check is skipped. It does not recompute E, state, schema/version, representation agreement, metadata, freshness, dependencies, or authorization.
- `lib/app-spec-contract.ts:346-351` filters on stored `blocking` flags/`originIsBlocking`.
- R-004 admitted 12 invalid states because the gate trusted stored rows/flags and never recomputed. Positive controls (`control_resolved_all`, `control_resolved_all_repro`) prove only that a fully cleared synthetic ledger can pass the current lookup.
- `TRUST-3`, `TRUST-4`, `STATE-1`, `STATE-3`, `GATE-1..5`, `INT-2`, and `AUTH-5` are confirmed defects or unimplemented in the current gate.

**Root cause RC-08 — Enforcement barrier is late, pipeline-only, skippable, and bypassed (`confirmed_defect`, 7 atoms).**

Current state:

- `worker/generate.ts:212-262` (`generateInitialVersion`) enqueues a job, checks budget, provisions a worktree, reserves tokens, creates a generation iteration, and resolves the brief before calling `runPipeline` where the only gate lives.
- `worker/iterations.ts:502-616` (`startIteration`) claims/transitions state, reserves tokens, and launches async iteration before any gate; `runIterationAsync` (294-428) can run requirement enrichment (possible model call) before `runPipeline`.
- `worker/pipeline.ts:4118-4180` (`resumeIteration`) transitions to running and calls `continueOverride`/`executePipeline` with no decision-state gate.
- `retryEscalated` (4187-4216) mutates iteration/job/feedback state then calls `runPipeline`.
- `continueOverride`/`overrideEscalation` (4264-4415) promote/respawn and complete iterations with no gate.
- `PERSIST-5`, `ENFORCE-1`, and `ENFORCE-2` confirmed-defect atoms follow from this ordering.

**Root cause RC-09 — No admission checkpoint or frozen input manifest for TOCTOU control (`missing_capability`, 4 atoms).**

Current state: verification (where present) and operation start read mutable current state at different times. No frozen exact input manifest, admission checkpoint, or atomic checkpoint consumption exists (`GATE-2`, `GATE-5`, `PERSIST-4`).

**Root cause RC-10 — No structured reason-class or safe diagnostic contract (`missing_capability`, 3 atoms).**

Current state: `worker/pipeline.ts:4060-4091` throws one free-text `Error` naming blocker paths/assumption classes. There are no precedence-ordered reason classes, `primaryReason`, structured affected IDs/paths/versions/evidence refs, or API-stable class semantics for downstream branching (`REASON-1`, `REASON-2`). R-005's 11 reason classes and precedence exist only in the contract/fixtures.

## 5. Root-Cause Register

| ID | Classification | Root cause | Atoms | Components | Milestones |
| --- | --- | --- | ---: | --- | --- |
| RC-01 | `confirmed_defect` | Non-atomic revision/ledger persistence with missing-as-empty collapse | 3 | C3 | M2 |
| RC-02 | `confirmed_defect` | Gate is a stored-blocker lookup, not a recomputed verification predicate | 20 | C5 | M4 |
| RC-03 | `confirmed_defect` | Origin, blocking, and resolution semantics contradict the contract | 13 | C4, C5 | M3, M4 |
| RC-04 | `missing_capability` | No authenticated human principal, permission source, or immutable authorization event substrate | 13 | C4 | M3 |
| RC-05 | `missing_capability` | No canonical identity, digest, or versioned schema protocol | 15 | C1 | M0, M1 |
| RC-06 | `missing_capability` | No pinned discovery/input manifest or versioned derivation, dependency, conflict, and equivalence model | 32 | C2 | M1 |
| RC-07 | `confirmed_defect` | Path-based carry-forward retains stale resolutions across semantic, value, rule, or version changes | 10 | C2, C3, C5 | M1, M2, M4 |
| RC-08 | `confirmed_defect` | Enforcement barrier is late, pipeline-only, skippable, and bypassed | 7 | C6 | M5 |
| RC-09 | `missing_capability` | No admission checkpoint or frozen input manifest for TOCTOU control | 4 | C6 | M5 |
| RC-10 | `missing_capability` | No structured reason-class or safe diagnostic contract | 3 | C5 | M4 |

These are grouped architectural causes, not one cause per failed fixture. For example, the currency-change, rule-change, and copied-ledger admissions are one freshness/carry-forward cause (RC-07) resting on one absent dependency/derivation model (RC-06); fixing them individually would leave the same class of failure elsewhere.

## 6. Reusable Mechanisms and Existing Assets

| Asset | Location | Reusability and limits |
| --- | --- | --- |
| SQLite transaction helper | `lib/spec-provenance-store.ts:206-209` (`withDbTransaction`) | Reusable for atomic revision+ledger writes; currently unused by the combined workflow. |
| Append-only table triggers | `migrations/000001_init.sql:44-54` (`session_token_ledger` `RAISE ABORT`) | Reusable pattern for immutable authorization events and pinned artifacts; no equivalent exists yet. |
| Generation/execution lineage | `migrations/000020_generation_lineage.sql:11-56` | Useful pattern for explicit cycle/execution identity; does not bind decision state. |
| Consequential path catalog and normalization | `lib/app-spec-contract.ts:156-205`, `306-344`, `387-404` | Deterministic starting point for path enumeration/remapping; unversioned, path-based, no dependency projections or equivalence proof. |
| Custom hash helpers | `lib/app-spec-contract.ts:953-971`, `lib/agent-trace.ts:136-173` | Reusable API shape/idea only; not RFC 8785/NFC/SHA-256 digest-string compliant and not used as admission authority. |
| Discovery traces | `worker/discovery.ts:871-987`, `migrations/000014_agent_traces.sql` | Observability candidate only; not revision-bound, not append-only, optional/truncating blobs, no pinned projection. |
| R-004 gate probe pattern | `scripts/research-r004-decision-state.ts` and report | Reusable deterministic scenario/bundle approach (synthetic resolutions marked as such); not authorization evidence. |
| R-005 declarative fixtures and matrix | `docs/experiments/R-005-fixtures/`, `R-005-conformance-matrix.json` | Ready declarative oracle for a later executable validator; opaque `digestRef` tokens and synthetic actors still need real canonicalization/authorization tests. |
| Existing tests | `lib/spec-provenance-store.test.ts:96-114` and suite | Some tests codify legacy clearing semantics; future implementation must update expectations separately, not preserve them as conformance. |

## 7. Fixture and Oracle Gap Assessment

R-005 provides 45 declarative fixture cases (3 admit, 42 refuse) referencing 48 identifiers including `FIXTURE-NOTE`. 47 of 59 contract clauses have at least one direct fixture reference. The remaining 12 have explicit dispositions:

| Clause | Disposition | Reason |
| --- | --- | --- |
| `CANON-1` | `requires_later_test` | Fixtures use opaque `digestRef`; no RFC 8785/NFC/numeric-rejection vectors. |
| `CANON-2` | `requires_later_test` | No strict `sha256:<hex>` representation test. |
| `TRUST-1` | `fixture_covered_indirectly` | Fixture families exercise stale/partial/corrupted/replayed/unauthorized states, but no case names `TRUST-1`; threat-model coverage is not implementation proof. |
| `TRUST-2` | `boundary_constraint` | Storage-root/database-root adversary and external tamper-evident anchors are out of scope. |
| `ID-1` | `requires_later_test` | No missing/legacy decision identity fixture. |
| `COMP-6` | `requires_later_test` | No rename/move equivalence mapping fixture. |
| `FRESH-4` | `requires_later_test` | No binding-scope/global-scope fixture. |
| `REASON-2` | `requires_later_test` | No API-stability/consumer branching test. |
| `PERSIST-5` | `requires_later_test` | No side-effect ordering/rollback fixture. |
| `ENFORCE-1` | `requires_later_test` | No operation-matrix entry-point fixture. |
| `ENFORCE-2` | `requires_later_test` | No production-entry-point/non-bypassability fixture. |
| `ENFORCE-3` | `boundary_constraint` | R-005/R-006 boundary; no implementation authorization claim. |

Atom-level gaps beyond clause-level fixture references: 31 atoms require later tests, 3 are indirectly covered, 1 is conditionally justified (`INT-1.3`), and 2 are boundary constraints. Key oracle gaps for future work:

1. Canonicalization/digest/version vectors (RFC 8785, NFC, missing-vs-null, non-finite numbers, strict digest format).
2. Rename/move without equivalence and versioned equivalence mapping.
3. Model authority over exclusion/dependency completeness.
4. Entry-point integration/side-effect ordering/rollback tests; production carry-forward needs a faithful Next/runtime harness.
5. API/consumer tests for reason-class stability and structured redacted diagnostics.
6. Discovery invalid-binding, scope, conflict-group, and membership tests.

## 8. Open Policy Decisions

No policy question is decided by R-006. Full options and consequences are in `R-006-traceability.json`; architectural effects are summarized here and in `R-006-target-architecture.md`.

| ID | Question | Related root causes | Blocking milestones |
| --- | --- | --- | --- |
| PD-01 | Permitted operator roles | RC-04, RC-03, RC-06 | M3, M4, M5 |
| PD-02 | Discovery-relevant field classification | RC-06, RC-07 | M1, M4 |
| PD-03 | Ownership of derivation rules and conflict groups | RC-06, RC-02, RC-07, RC-05 | M1, M4 |
| PD-04 | Rename-equivalence requirements | RC-06, RC-07, RC-05, RC-02 | M1, M4 |
| PD-05 | Existing revision remediation | RC-02, RC-01, RC-07, RC-04, RC-06, RC-09, RC-08 | M2, M6 |
| PD-06 | Fail-closed activation policy | RC-09, RC-08 | M5, M6 |

## 9. Narrow Satisfied Obligations and Unverified Atoms

The 8 `satisfied` atoms are deliberately narrow and do not imply system conformance:

- `TRUST-1.1` (indirect fixture coverage of threat categories only), `TRUST-2.1` and `ENFORCE-3.1` (scope boundaries), `INT-1.3` (conditional single-representation preservation clause), `AUTH-6.1` (recorded resolution exists, not that it is authorized), `AUTH-12.1` (non-blocking may omit authorization), `COMP-4.3`/`FRESH-5.8` (new consequential path enters E and refuses when unresolved, observed via synthetic blocker only).

The 3 `unverified` atoms require later executable tests before classification as defect or satisfied:

- `COMP-6.2` — old resolution/authorization cannot bind a new target without allowed equivalence.
- `FRESH-1.2` — model-generated text must not choose exclusion boundaries or declare its own complete dependency set.
- `FRESH-5.7` — rename/move without equivalence invalidates old resolution and refuses missing/stale binding.

## 10. Limitations and Conclusion

- R-006 is static/read-only. It did not run tests, implement a validator, call models, mock production paths, or modify any production artifact.
- R-005 fixtures are declarative with opaque `digestRef` values; they do not prove canonicalization or authorization.
- R-004 synthetic resolutions prove gate behavior only; production carry-forward remains `not_evaluated`.
- Discovery completeness claims remain bounded to R-002 Stage B R1.4.
- Every atom's evidence tier and future validation requirement is recorded in `R-006-traceability.json`; claims resting on inference are marked `unverified`/policy questions rather than confirmed defects.

**Bounded conclusion:** current implementation does not support decision-state trustworthiness as specified by R-005, consistent with the R-004 `not_supported` verdict. The gaps are architectural and cluster into five confirmed-defect root causes (non-atomic missing-as-empty persistence, stored-blocker gate replacing recomputation, origin/blocking/resolution semantics, path-based stale carry-forward, late/bypassable enforcement) and five missing-capability root causes (canonical identity/digest/version substrate, pinned discovery/derivation/dependency/conflict/equivalence model, authenticated authorization/events, admission checkpoint/TOCTOU control, structured reason classes). Individual fixture patches would not resolve these shared causes.

**Next step:** review and accept R-006, resolve PD-01 through PD-06, and only then separately authorize any target-architecture implementation milestone. Phase 2 remains deferred and unauthorized.
