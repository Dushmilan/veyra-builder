# R-006 Implementation Authorization Proposal

**Status:** AUTHORIZED — Option C (M0–M6 implementation authorized by owner Dushmilan on 2026-12-25; deployment/activation/migration/backfill remain separate)  
**Date:** 2026-12-25  
**Decision owner:** Dushmilan  
**Policy baseline:** PD-01–PD-06 version `1.0.0` frozen in `docs/experiments/R-006-policy-versions/` (freeze digest `sha256:13344db4edc5657bcf53d5a1a31f0f39501c4e30b91a870d400c910e0e8b9300`)  
**Architecture baseline:** `docs/experiments/R-006-target-architecture.md`, `docs/experiments/R-006-architecture-review-package.md` (§1, §2.8, §4)  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)

**Authorization boundary:** this document was prepared as a decision proposal. On 2026-12-25 owner Dushmilan recorded the decision in §5: **Option C — authorize implementation of M0–M6**. That record authorizes implementation of the proposed milestone sequence under the locked constraints in §2; it does not by itself authorize production deployment, enforcement activation, migration/backfill of existing data, shadow-to-enforce promotion, commits, pushes, or model calls. M0–M6 were implemented on 2026-12-25 with test evidence pending consolidated independent conformance review (`docs/experiments/R-006-M0-implementation-report.md`); no milestone is independently validated yet.

## 1. Decision requested

Owner Dushmilan was asked to choose one option below and record it as the implementation authorization decision. On 2026-12-25 the owner selected **Option C — authorize M0–M6** (recorded in §5). The options remain listed for audit; the selected option is marked below.

| Option | Authorization scope | Rationale | Principal risk |
|---|---|---|---|
| **A — M0 only** (smallest first tranche) | Implement canonical representation/digest/identity primitives and explicit version identifiers (C1), plus unit/vector tests only. No production enforcement, schema, migration, or gate changes. | Matches M0 exit criteria and has no policy dependency; smallest reversible step; establishes verifiable canonicalization/version foundation for later milestones. | Does not yet change production behavior; later milestones still need separate authorization. |
| **B — M0–M1** | Option A plus versioned identity, projection, derivation, conflict-group, and discovery-allowlist model (C1/C2) with pure deterministic tests. | Validates the derivation/identity model before persistence or authorization work. | Larger surface; M1 depends on PD-02/PD-03/PD-04 frozen policies. |
| **C — M0–M6 — SELECTED 2026-12-25** | Full proposed milestone sequence through remediation and activation readiness. | Single authorization for the whole target architecture. | Highest blast radius; legacy/remediation and activation risk should not be authorized before earlier conformance evidence exists. |
| **D — Defer / request revision** | No implementation authorized; keep M0–M6 unauthorized. | Owner may require changes to scope, milestones, or policy versions before any code work. | No progress toward implementation. |

**Recommendation (as originally proposed):** Option A as the minimal first authorization, with each later milestone requiring a new explicit decision after the previous milestone's exit criteria and independent conformance evidence are reviewed. The owner instead selected Option C on 2026-12-25; each milestone still must meet its own exit criteria and independent conformance evidence before being treated as complete.

## 2. Locked constraints for any authorization

These constraints come from the frozen policy versions and remain binding on every authorized implementation activity:

1. **R-005 remains normative and unchanged.** Implementation must satisfy its verification contract; policies do not relax canonicalization, completeness, freshness, authorization, persistence, or enforcement requirements.
2. **Frozen policy versions remain pinned.** PD-01–PD-06 `1.0.0` artifacts and digests are the policy baseline. A change requires a new explicit policy version and owner approval, not in-place edits.
3. **Origin and authorization remain separate.** Only server-verified authenticated permitted human operators may authorize consequential decisions through immutable exact-binding events (PD-01). Self-declared roles/headers, caller `resolvedBy`, literal `"operator"`, and `operator_confirmed` as an origin are not authentication or authorization.
4. **No grandfathering and no self-created legacy state.** Normal write paths must produce complete, identified, versioned state or explicit blocking/unverified state; legacy rows remain read-only evidence requiring remediation (PD-05). Prevention over remediation is binding.
5. **Discovery classification is fail-closed.** Only the versioned narrow allowlist is discovery-relevant; unlisted/new fields fail closed (PD-02). Rename/move without equivalence fails closed, recomputes `E`, and requires fresh resolution/authorization (PD-04).
6. **Shadow is diagnostic only.** Shadow evaluation must never write `verified_complete`, mutate decisions/authorizations, or let an operation start generation (PD-06). Enforcement is staged per organization and entry point; rollback stops admissions without marking legacy state verified.
7. **Production census is NOT APPLICABLE — NO PRODUCTION DATASET.** No production migration readiness or production backlog estimate may be claimed. Production carry-forward remains `not_evaluated`; R-004 remains `not_supported`; discovery understanding remains bounded to R-002 Stage B R1.4.
8. **Execution is staged by evidence.** The owner's 2026-12-25 decision authorizes implementation of M0–M6 as a sequence; each milestone still has its own exit criteria and requires independent conformance evidence before it is treated as complete or relied on by later milestones.
9. **Conformance evidence is separate from policy approval.** C1–C6 require independent conformance evidence after implementation; policy approval/freeze is not validation.

## 3. Milestone scope, deliverables, and exit evidence

Milestone definitions are in `docs/experiments/R-006-target-architecture.md` §9. For an authorized tranche, the implementation must remain within the named milestones and their listed policy gates.

| Milestone | Components | Policy gates | Minimum deliverables / evidence for review |
|---|---|---|---|
| M0 | C1 | — | Pure canonical primitives: UTF-8 NFC normalization, RFC 8785 canonical JSON, SHA-256 `sha256:<lowercase hex>` digests, missing-vs-null distinction, non-finite/ambiguous numeric rejection, strict digest format validation; explicit version identifiers with unknown required versions failing closed; test vectors for Unicode, key order, escaping, and rejection cases. No production enforcement changes. |
| M1 | C1, C2 | PD-02, PD-03, PD-04 | Deterministic identity/projection/derivation model; pinned discovery-input allowlist catalog and projection digest; expected set `E = D_pinned ∪ P_derived`; dependency projections; conflict-group coherence predicate; fail-closed unclassified inputs; rename/move without equivalence fails closed and recomputes `E`; determinism tests across same inputs/versions. |
| M2 | C3 | PD-05 | Atomic revision/ledger persistence with explicit missing/`unrecorded`, explicit empty, and invalid states; failure injection across every write boundary proving no clear-looking latest revision; legacy rows remain unverified evidence; no implicit upgrade or backfill to `verified_complete`. |
| M3 | C4, C1 | PD-01 | S1 Builder-local operator credentials/sessions, organization-owner authorizer, argon2id hashes, server-issued session, expiry/revocation; immutable authorization events with required exact-binding fields; effective-grant recomputation covering revocation, supersession, expiry, wrong org/role/kind, replay, and content change; no caller actor/role/timestamp can authorize. |
| M4 | C5 | PD-02, PD-03, PD-04 | Verifier recomputes from frozen inputs, pinned discovery artifact, ledger evidence, and authorization events; ignores stored proven/blocking flags as authority; emits all detected R-005 reason classes in precedence order with safe diagnostics; all 45 R-005 fixture cases return expected verdict/state/primary and required reason classes when executed by an executable runner; added tests cover the 12 clauses without direct fixture references and remaining atom gaps. |
| M5 | C6, C5 | PD-06 | Shared non-bypassable admission barrier at all required entry points; one frozen manifest shared by verification and operation start; transactional checkpoint claim/consume; per-turn guard before every model call and state-changing transition; drift refuses or atomically re-verifies; provisioning/token reservation/enrichment/screenshot capture/planning occur only after admission; promotion/release bind lineage and version-specific manifests; entry-point tests show zero model calls/state changes on refusal. |
| M6 | C3, C4, C5, C6 | PD-05, PD-06 | Legacy remediation tooling and operator visibility (reason classes, blocking paths/decision classes, required action) per Strategy C with no grandfathering; activation readiness per staged + shadow-first policy; faithful production carry-forward harness for later evaluation; no implicit trust upgrade; rollback/staging tests. |

## 4. Authorization and stop conditions

- Authorization must be an explicit owner record naming the option or exact milestones, authorized implementation surface, and date. A verbal or implicit assumption does not authorize M0–M6.
- Work inside an authorized milestone must stop and return to the owner if it would require changing frozen policy semantics, R-005, the production census boundary, or any non-authorized milestone.
- Any discovery of a policy/lifecycle conflict must be recorded as a new decision request; it must not be resolved by weakening verification or grandfathering legacy state.
- Production deployment, activation of enforcement, migration/backfill of existing data, and enabling shadow-to-enforce promotion require separate authorization even if earlier milestones are authorized.
- Model calls, production-path changes, commits, or pushes remain subject to the scope of whatever authorization is explicitly granted and are not granted by this proposal.

## 5. Owner decision record

**Current status:** AUTHORIZED — Option C recorded 2026-12-25; M0–M6 implemented 2026-12-25 with evidence pending consolidated independent conformance review.  
**Selected option:** Option C — authorize M0–M6.  
**Authorized milestones:** M0, M1, M2, M3, M4, M5, M6 implementation under the target architecture and §2 locked constraints.  
**Authorized implementation surface:** implementation of components C1–C6 and their schema/migrations/tests as required by the M0–M6 milestone scopes; R-005 and frozen policy versions remain normative.  
**Not authorized by this decision:** production deployment, enforcement activation, migration/backfill of existing data, shadow-to-enforce promotion, commits, pushes, or model calls; these require separate authorization.  
**Decision owner:** Dushmilan.  
**Decision date/reference:** 2026-12-25, owner response "Authorize all" recorded as Option C.

Owner decision record:

- [ ] Option A — authorize M0 only
- [ ] Option B — authorize M0–M1
- [x] **Option C — authorize M0–M6 (SELECTED 2026-12-25)**
- [ ] Option D — defer / request revision
- Selected option and constraints: Option C, subject to §2 locked constraints and per-milestone exit/conformance evidence.
- Approval date: 2026-12-25
- Authorization reference: this record and `docs/experiments/R-006-architecture-review-package.md` §4.6; recorded in `docs/experiments/R-006-manifest.json` by R-006 review bookkeeping.
