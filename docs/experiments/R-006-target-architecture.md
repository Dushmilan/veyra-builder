# R-006 — Target Architecture Proposal

**Run:** R-006  
**Status:** proposed target architecture; implementation authorized for M0–M6 on 2026-12-25 (Option C; see proposal and review package §4.6); M0–M6 implemented 2026-12-25 with evidence pending consolidated independent conformance review  
**Date:** 2026-12-24  
**Companion artifacts:** `docs/experiments/R-006-architecture-gap-analysis.md`, `docs/experiments/R-006-traceability.json`, `docs/experiments/R-006-manifest.json`
**Policy and authorization update (2026-12-25):** PD-01–PD-06 are approved with option selections and frozen as policy versions in `docs/experiments/R-006-architecture-review-package.md` §2.8 and `docs/experiments/R-006-policy-versions/`. Owner Dushmilan separately authorized implementation of M0–M6 (Option C) in `docs/experiments/R-006-implementation-authorization-proposal.md` and package §4.6; M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M0-implementation-report.md`); M1–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`), and deployment/activation remain separate. References below to open policies describe the 2026-12-24 proposal.

## 1. Purpose and Status

This document proposes a smallest defensible target architecture for decision-state trustworthiness under the R-005 contract. It is a hypothesis set for evaluation against existing mechanisms, not a committed design, implementation plan, or authorization to change production code. No existing production code, schema, migration, gate, test, or fixture was changed by the read-only R-006 analysis; the separately authorized M0–M6 implementation adds the C1–C6 modules, migrations `000022`–`000025`, tests, and entry-point barrier wiring recorded in `docs/experiments/R-006-M0-implementation-report.md` and `R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md` (pending consolidated independent conformance review; deployment/activation remain unauthorized).

The proposal must remain consistent with the R-005 boundaries:

- Verification is recomputation from frozen inputs, pinned discovery artifacts, ledger evidence, and immutable authorization events. Stored status/flags/proofs are evidence only.
- Origin and authorization are separate dimensions.
- Fail-closed behavior is required; missing provenance and verified-empty ledgers are distinct states.
- Discovery understanding, decision authorization, and execution fidelity are separate claims. R-006 makes no new discovery-completeness claim and keeps production carry-forward `not_evaluated`.
- Policy decisions PD-01 through PD-06 were open at proposal time; they are now approved with option selections and frozen as policy versions (2026-12-25), and continue to gate the milestones listed below. Implementation of M0–M6 was separately authorized on 2026-12-25 (Option C; package §4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`); deployment/activation remain separately unauthorized.

## 2. Design Goals Derived from R-005

1. **Recompute, don't trust flags.** The admission predicate is a pure, deterministic verification over a frozen exact input manifest and the complete expected decision set E.
2. **Exact binding.** Resolutions and authorization bind to canonical resolution content, dependency projections, presentation/question evidence, and versions via explicit digests.
3. **Atomic and explicit state.** Revisions and ledgers commit together; absence is explicit (`unrecorded`/invalid), never collapsed into "no blockers".
4. **Authenticated human authorization.** Only a server-verified permitted human principal can authorize a blocking decision, through immutable exact-binding events with recomputed effective grants.
5. **Fail-closed enforcement everywhere.** Every generation/regeneration/enrichment/planning/retry/resume/override/promotion path passes one non-bypassable barrier before model calls or state changes, with a frozen manifest to prevent TOCTOU drift.
6. **Structured, stable diagnostics.** Reason classes are API-stable and emitted in precedence order with safe, structured details; downstream branches on classes, never messages.

## 3. Capability Components (Proposed)

| ID | Component | Responsibility | Reuses | Milestone(s) |
| --- | --- | --- | --- | --- |
| C1 | Canonical representation, digest, and identity primitives | Pure versioned primitives for UTF-8/NFC normalization, RFC 8785 canonical JSON, SHA-256 `sha256:<lowercase hex>` digests, stable decision IDs, and explicit version identifiers shared everywhere. M0 implemented canonical JSON/NFC/SHA-256/digest/version primitives in `lib/decision-state-primitives.ts` (24 unit tests; independent conformance review pending); stable decision IDs and M1 work remain. | Existing helper API shapes; `semanticFingerprint`/`hashJson` ideas only (not compliant). | M0, M1 |
| C2 | Versioned projection, derivation, and freshness engine | Deterministically computes discovery input projection, normalized inputs, expected set `E = D_pinned ∪ P_derived`, decision-class dependency projections, conflict-group predicates, equivalence mappings, and version compatibility. | `consequentialPaths`, `normalizeProvenance` path enumeration as starting point; existing path remap map as input-only. | M1 |
| C3 | Atomic decision ledger and revision binding | Durable revision-bound ledger with explicit presence/state, canonical logical content, lineage, and atomic commit with the brief revision; no competing mutable representation is authoritative. | SQLite WAL transactions, `withDbTransaction`, append-only trigger pattern. | M2 |
| C4 | Authenticated operator authorization and event store | Authenticated human principal/session/permission context and immutable grant/revoke/supersede events bound to exact resolution/dependency/presentation/evidence digests; effective-grant evaluation. | Existing `roles.ts` only as UI role convention, never authentication; no existing auth substrate. | M3 |
| C5 | Decision-state verifier and reason engine | Recomputes all R-005 predicates from frozen inputs, pinned discovery artifact, ledger evidence, and events; emits all detected reason classes in precedence order with safe diagnostics and no trusted cached proof. | R-005 fixture matrix as oracle; gate refusals as baseline behavior. | M4 |
| C6 | Admission checkpoint and entry-point barrier | Freezes the exact input manifest for an operation, issues/consumes an immutable admission checkpoint atomically, and places a non-bypassable barrier before every entry point and before side effects/model calls. | Existing entry-point boundaries and DB transitions; `runPipeline` is not sufficient as the barrier. | M5 |

Components are logical responsibilities, not a requirement for six separate packages or services. The smallest implementation may keep them as modules behind one server-side admission boundary.

## 4. Evaluated Hypotheses (Not Commitments)

All hypotheses and alternatives are recorded in `R-006-traceability.json` under `architectureHypotheses`.

### H-01 — Ledger representation

**Question:** Should the target ledger extend mutable existing tables in place or introduce a dedicated canonical ledger with revision binding?

**Alternatives:**
1. Extend `spec_decisions`/`provenance_json` in place with more columns, retaining dual mutable representations.
2. Introduce dedicated immutable canonical decision-ledger and binding tables linked to the brief revision; keep legacy tables as read-only remediation evidence.
3. Use an external append-only ledger/event store as authority.

**Provisional recommendation:** Option 2 — dedicated canonical ledger/revision binding reusing SQLite transactions and append-only trigger patterns; legacy rows are evidence, not verified authority. External tamper-evident logs remain out of scope (`TRUST-2`).

**Rationale:** Current mutable rows plus `provenance_json` duplicate the same logical state without agreement checks, lack identity/digest/version columns, and overwrite resolutions in place. Extending them still requires all integrity constraints and deprecation of one representation; a canonical ledger gives one checked logical state with minimal new infrastructure. Status: proposed for review, not implemented.

### H-02 — Admission boundary placement

**Question:** Where should admission enforcement live so generation, iteration, resume, retry, override, and promotion cannot bypass verification or suffer TOCTOU drift?

**Alternatives:**
1. Add verifier calls at app/worker C3 boundaries and inside `runPipeline` only.
2. Create one server-side admission service evaluated at each operation's pre-mutation transaction boundary, with an immutable checkpoint claimed in the same transaction as the state transition that permits work.
3. Enforce solely with database triggers or stored procedures.

**Provisional recommendation:** Option 2 — shared server-side verifier/admission boundary whose checkpoint is persisted/claimed transactionally with the operation's pre-generation state transition; all entry points call this boundary before side effects. Pure pipeline/app call-site checks are insufficient; trigger-only computation does not fit complex cross-artifact recomputation.

**Rationale:** Current gate is late, skipped when org lookup fails, and bypassed on resume/override/retry; side effects and async model stages happen before it. A transactional admission claim makes manifest freeze and non-bypassability testable without moving canonicalization/verification logic into SQL. Status: proposed for review, not implemented.

### H-03 — Authenticated principal/permission substrate

**Question:** Which authenticated operator substrate should supply verified principals, sessions/channels, and permission facts?

**Alternatives:**
1. Local operator credential/session mechanism and explicit org permission mapping.
2. External identity provider with verified groups/roles mapped to org decision-authorization permissions.
3. Keep current self-declared role/header convention.

**Provisional recommendation:** Do not select yet; PD-01 must decide permitted roles. Keep current self-declared roles only as a customer/owner UI convention and do not treat them as authentication. Any selected substrate must expose server-verified principal ID, session/channel proof, and permission-at-grant-time to C4.

**Rationale:** `lib/roles.ts` explicitly has no sessions/cookies and trusts a self-declared claim under loopback; spec-decisions/setup actions accept caller actor strings. No local patch can make these authenticated human authorization evidence. Status: blocked by policy PD-01.

### H-04 — Pinned discovery artifact source

**Question:** Can existing agent traces serve as the pinned discovery artifact?

**Alternatives:**
1. Reuse `pipeline_traces`/`agent_executions` as the pinned discovery authority.
2. Store a dedicated content-addressed pinned discovery artifact and link it by digest to the brief revision/ledger; keep traces as optional observability.

**Provisional recommendation:** Option 2 — dedicated pinned discovery artifact linked to the revision/ledger; reuse trace hashing/schema ideas only as optional observability, not authority.

**Rationale:** Traces have `finalBlueprintSha256`/`semanticFingerprint` metadata and raw-response blobs, but no revision binding, no append-only triggers, optional/truncating blob persistence, and do not store the full normalized discovery input projection/dependency evidence required for verification. Status: proposed for review, not implemented.

### H-05 — Rule/conflict-predicate expression

**Question:** Should derivation rules and conflict-group predicates be a generic declarative engine/DSL or a small versioned deterministic registry?

**Alternatives:**
1. Versioned code-defined deterministic registry of rules/projections/conflict predicates.
2. Generic data-driven rule/DSL catalog.

**Provisional recommendation:** Start with a small versioned registry of pure deterministic definitions and explicit version compatibility; do not introduce a generic DSL unless PD-03 selects a catalog-owner model that demonstrably requires it.

**Rationale:** The required known decision classes/paths and conflict predicates are bounded; a generic engine expands versioning, validation, migration, and test surface before need is shown. Ownership remains PD-03. Status: proposed for review, not implemented.

## 5. Proposed Verification Flow

```
pinned discovery inputs ──► C2 projection/derivation ──► E, dependency projections,
                                                        conflict groups, versions
        │                                                       │
        ▼                                                       ▼
brief revision ──► C3 atomic ledger binding ◄── C4 authorization events (exact digests)
        │                                                       │
        └──────────────────────────┬────────────────────────────┘
                                   ▼
                    C5 verifier: recompute all predicates from
                    frozen manifest + pinned artifact + ledger + events
                                   │
                    reason classes in precedence order
                                   │
                                   ▼
              C6 admission checkpoint / barrier before any entry point
              (freeze manifest → verify → checkpoint; drift fails closed)
```

The exact manifest consumed by C5 and the operation's start state must be the same frozen manifest. If inputs change between verification and operation start, the operation refuses with `R005_INPUT_CHANGED` (or atomically re-verifies before any model/state-changing turn) per `GATE-2`, `GATE-5`, `PERSIST-4`.

## 6. Migration and Compatibility Implications

- **Legacy decision rows are not silently upgraded.** Existing `spec_decisions`/`provenance_json` rows lack manifests, canonical identity, dependency projections, versions, and authorization events. Under PD-05 they must remain unrecorded/unverified or require explicit remediation/re-authorization; grandfathering as `verified_complete` is forbidden.
- **Missing vs explicit empty.** Any new ledger must distinguish absent/unrecorded state, an explicitly recorded ledger with empty E, and incomplete/invalid state at the authoritative boundary (`STATE-2`).
- **Existing behavior tests.** `lib/spec-provenance-store.test.ts:96-114` expects caller-string resolution to set `operator_confirmed` and clear blocking. Future implementation must replace those expectations with authorization-event semantics rather than preserve them.
- **Version compatibility.** Contract, schema, normalization, derivation, projection, and equivalence versions become explicit checked inputs. Unknown required versions fail closed (`CANON-3`, `FRESH-6`); incompatible version changes invalidate affected state.
- **Discovery inputs.** Current discovery consumes `description`, `visualDirection`, and profile `{businessName, businessType, tagline}`; blueprint `spec.app.tagline` is output-only. PD-02 decides the versioned classification/projection; unclassified fields must fail closed as discovery-relevant.
- **Reuse boundaries.** Generation lineage (`000020_generation_lineage.sql`) and generation/execution identity can be preserved. `pipeline_traces` remain observability. Existing hash helpers cannot be treated as RFC 8785/NFC compliant without replacement or a compliant layer.
- **Rollout.** PD-06 decides activation. Before activation, nonconforming existing paths must never be reported as verified. Within any enabled scope every entry point must use the full barrier with no bypass. A flag/rollback must not leave state labeled `verified_complete` that was not verified.
- **Production carry-forward harness.** A faithful production carry-forward harness remains a prerequisite for later evidence; R-006's `not_evaluated` status is unchanged and not resolved by this proposal.

## 7. Open Policy Decisions and Architectural Impact

| ID | Decision | Architectural impact |
| --- | --- | --- |
| PD-01 | Permitted operator roles | Selects C4 permission source/role mapping and event role references; blocks M3/M4/M5. No option permits self-declared role/header or caller actor strings. |
| PD-02 | Discovery-relevant field classification | Selects C2 discovery projection/exclusion catalog and policy version; affects M1/M4 and fixture expectations for excluded fields. |
| PD-03 | Ownership of derivation rules/conflict groups | Decides code registry vs declarative catalog/DSL for C2; affects M1/M4. |
| PD-04 | Rename-equivalence requirements | Decides whether C1/C2 need versioned content-addressed equivalence mapping/proof in the first release; affects M1/M4. |
| PD-05 | Existing revision remediation | Decides remediation/exporter/read-surface scope for C3/C4/C5/C6 and activation readiness; affects M2/M6. |
| PD-06 | Fail-closed activation policy | Decides rollout/flag/observability shape for C6 while preserving non-bypassable enabled scope; affects M5/M6. |

No default is selected by R-006. Milestones that depend on a policy decision should not freeze that policy implicitly in implementation.

## 8. Technical Risks and Unresolved Design Decisions

1. **SQLite transaction vs workflow boundary.** Admission checkpoint claiming must align with multi-step workflows (job enqueue, token reservation, iteration start, background execution). Long-held transactions around model calls are not viable; the design must fix what is claimed atomically before work and how retries/restarts consume checkpoints.
2. **TOCTOU and concurrent writers.** WAL allows concurrent readers; checkpoint validation and state transition must be serialized safely or conflict-detected, including background workers and future entry points.
3. **Authentication substrate absence.** No sessions/cookies/permission model exists; PD-01 and external vs local identity integration carry security and operational migration risk.
4. **Authorization event semantics.** Malformed-window/prior-supersede/expiry/time-skew/revocation race semantics need precise definitions and deterministic tests (including RFC3339 UTC ms).
5. **Canonicalization strictness.** Replacing custom stringify may change existing fingerprints/artifact comparisons; need isolation tests and explicit migration/version boundaries.
6. **Discovery completeness is inherently bounded.** Fail-closed freshness can be made precise, but deciding which fields are discovery-relevant and what "complete" means relative to a pinned artifact remains a policy/derivation responsibility; model text must never own exclusion boundaries.
7. **Evidence quote/segment normalization.** Exact `customer_stated` evidence matching needs canonical segment extraction and digest rules tolerant of harmless formatting while binding content.
8. **Conflict-group predicate ownership.** Versioned predicates must be deterministic and auditable; catalog/DSL choice can expand validation/migration surface (H-05/PD-03).
9. **Rename/move equivalence proof.** Supporting equivalence mappings requires semantic/value equivalence proof, manifest hashing, and rules for when prior authorization remains valid; otherwise fail closed on all renames.
10. **Diagnostics and secrets.** Structured reason details must include affected IDs/paths/versions/evidence refs without leaking secrets or large raw artifacts.
11. **Backward compatibility of tests and fixtures.** Existing tests encode legacy clearing; R-005 fixtures are declarative and use opaque digests/synthetic actors. A future executable validator needs real canonicalization/authorization tests without rewriting the contract.
12. **Rollout blast radius.** A hard cutover to fail-closed admission will block legacy revisions that lack manifests/authorization; remediation tooling and user communication are needed before activation.

## 9. Implementation Milestones (Proposed, Independently Testable)

No milestone was authorized by the original read-only R-006 review; implementation of M0–M6 was separately authorized on 2026-12-25 (package §4.6). Each milestone has isolated exit criteria and can be evaluated independently; policy gates must be resolved before the dependent milestone freezes behavior. M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`).

| ID | Title | Depends on | Components | Policy gates | Independent exit criteria |
| --- | --- | --- | --- | --- | --- |
| M0 | Canonical primitives and explicit contract versions | — | C1 | — | RFC 8785/NFC/SHA-256 vectors pass (Unicode, key order, escaping, missing-vs-null, non-finite numeric rejection, strict digest format). Explicit version identifiers exist and unknown required versions fail closed. No production enforcement changes. |
| M1 | Versioned identity, projection, and derivation model | M0 | C1, C2 | PD-02, PD-03, PD-04 | Same inputs/versions produce identical IDs, E, projections, conflict groups. Unclassified discovery inputs fail closed; only policy-versioned exclusions avoid re-discovery. Projection/version changes and rename/move equivalence follow explicit fail-closed rules. No auth or mutation path is treated as verified. |
| M2 | Atomic ledger and representation integrity | M1 | C3 | PD-05 | Failure injection across every revision/ledger/carry-forward write boundary never yields a clear-looking latest revision. Missing provenance, explicit empty ledger, and verified-empty-E are distinguishable at the authoritative boundary. Legacy rows remain unverified evidence. |
| M3 | Authenticated operator authorization and immutable events | M1 | C4, C1 | PD-01 | No caller-supplied actor/role/timestamp field can authorize. Grant/revoke/supersede events are immutable, org/decision scoped, permission-checked, and bound to current digests. Effective grant evaluation covers revocation, supersession, expiry, wrong org/role/kind, replay, content change, and group coverage. |
| M4 | Verifier, reason precedence, and fixture conformance | M0–M3 | C5 | PD-02, PD-03, PD-04 | Verifier ignores stored proven/blocking flags as authority and recomputes from frozen inputs/evidence/events. All 45 R-005 fixture cases return expected verdict/state/primary and required reason classes when executed by a later validator. Added executable tests cover all 12 clauses without direct fixture references and remaining atom gaps. Reason classes are API-stable with safe structured diagnostics. |
| M5 | Admission checkpoint, input freeze, and entry-point barriers | M4 | C6, C5 | PD-06 | Verification and operation start share one frozen manifest; drift refuses (`INPUT_CHANGED`) or atomically re-verifies before any model/state-changing turn. Every listed entry point, resume, retry, override, promotion, and future path is guarded by a shared non-bypassable barrier. Provisioning/seeding/enrichment/capture/jobs occur after admission or roll back without a valid-looking decision state. Entry-point tests show zero model calls/state changes on refusal. |
| M6 | Legacy remediation, compatibility, and activation readiness | M2–M5 | C3, C4, C5, C6 | PD-05, PD-06 | Existing revisions handled per PD-05 with no implicit trust upgrade. Operators see why a revision is unrecorded/invalid and what re-recording/re-authorization requires. Activation follows PD-06 with no silent contract boundary satisfaction pre-activation. A faithful production carry-forward harness exists for later evaluation. |

Suggested verification independence: M0/M1 are pure-function/unit-vector tests; M2 is DB transaction/failure-injection tests; M3 is authorization/event/grant tests with a test principal provider; M4 is an executable conformance runner against R-005 fixtures plus added tests; M5 is entry-point/integration/barrier tests; M6 is remediation/activation tests. M0–M6 test suites were created and run on 2026-12-25 (68 passed across the R-006 suite as recorded in milestone reports); consolidated independent conformance review is pending.

## 10. Explicitly Out of Scope

- Read-only R-006 implementation, migrations, schema changes, gate changes, executable validator, or production-path mocking (the separately authorized M0 pure primitive module is recorded in `docs/experiments/R-006-M0-implementation-report.md`).
- Phase 2 and downstream generation (deferred and unauthorized).
- Storage-root/database-root tamper resistance and external tamper-evident anchors (`TRUST-2`).
- New model calls or discovery-completeness claims.
- Selecting PD-01 through PD-06 or treating any provisional recommendation as a final decision.
