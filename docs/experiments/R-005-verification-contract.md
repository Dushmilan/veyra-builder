# R-005 — Decision-State Verification Contract

**Status:** normative contract draft (research artifact)
**Generated:** 2026-12-24
**Evaluator / model calls / token spend:** none — specification only
**Authorization:** R-005 only; no production fixes, schema or migration changes, gate changes, production-path mocking, Phase 2 execution, commits, or pushes.
**Central question:** Can a formally specified verification contract distinguish a genuinely complete, internally consistent, current, and authorized decision ledger from a ledger that merely appears to contain no blockers?

**Bounded answer this contract defines:** yes, relative to the pinned discovery output, versioned deterministic derivation rules, a declared dependency model, and authenticated operator authorization. It does **not** claim that discovery found every ambiguity in the real requirements, and it does not claim that the current implementation satisfies this contract.

- Conformance keywords **MUST**, **MUST NOT**, **SHOULD**, and **MAY** are normative.
- Clause identifiers in parentheses are referenced by the conformance matrix and fixtures.

---

## 0. Scope and concept separation

**In scope (R-005):** decision-state lifecycle, canonical identity, integrity, completeness, dependency freshness, authorization, gate admission predicate, persistence and entry-point requirements, failure semantics, and declarative conformance artifacts.

**Out of scope (R-005):** production fixes, schema or migration changes, gate changes, executable validator implementation, model calls, production-path mocking, Phase 2 generation, downstream implementation fidelity claims, commits, and pushes.

**Concept separation (normative):**

1. **Discovery understanding** is what a discovery run produced. R-002 Stage B R1.4 supports contradiction detection only for one brief (`fnv:29e563e4`), one model, and one discovery call. R-005 neither reruns nor expands that claim.
2. **Decision authorization** is an explicit human-operator act recorded independently from discovery, origin, and storage. Synthetic fixture resolutions in R-004 demonstrate gate behavior only; they are not operator authorization.
3. **Execution fidelity** is whether downstream planning, implementation, validation, review, and promotion realize the resolved decisions. It is `not_evaluated` and outside this contract.
4. **Ledger completeness** is relative to known authoritative inputs: the pinned discovery artifact plus deterministic rule-derived decisions. It is not a claim that discovery exhausted the customer's real requirements.

**Baseline carried forward:** R-003 found that `saveBriefRevision` alone does not carry provenance and that missing provenance yields an empty blocking lookup. R-004 found the unmodified gate `not_supported` for decision-state trustworthiness: positive controls passed, but 12 invalid states were admitted. Those findings remain baseline evidence; this document specifies requirements, not fixes.

---

## 1. Definitions

### 1.1 Decision-relevant inputs and projections

- **Normalized decision inputs** are the canonicalized brief and blueprint content after all versioned normalization rules have been applied.
- **Decision-relevant projection** is the versioned, deterministic subset of normalized inputs to which a decision class is semantically bound.
- **Discovery input projection** is the versioned, deterministic subset of inputs consumed by discovery that must remain unchanged for a pinned discovery result to remain authoritative for completeness. At minimum it includes the business description, visual direction, and profile fields consumed by discovery (`businessName`, `businessType`, `tagline` in the current discovery input type). Fields are classified explicitly as discovery-relevant or excluded. An unclassified field is discovery-relevant by default (**fail-closed**).
- **Consequential path** is a target path identified by the current contract/derivation rule set whose value can change application semantics, structure, or behavior. R-004 showed that normalization can create consequential paths, so derivation MUST run on normalized inputs.
- **Non-consequential field** is a field explicitly classified by a versioned policy as outside both the discovery input projection and all decision dependency projections. `spec.app.tagline` is used only as an example in fixtures; no field is exempt by default.

### 1.2 Decisions, origins, resolutions, and authorization

- **Decision** is an expected unit of configuration or interpretation requiring provenance. Each decision has a stable `decisionId`, target path/scope, source kind, origin, assumption class, and optional conflict group membership.
- **Origin** records where the decision content came from: `customer_stated`, `inferred`, `baseline_derived`, `platform_default`, `unresolved`, `legacy_unverified`, or a future versioned origin. Origin is **not** authorization. `operator_confirmed` is not a valid source origin under this contract; operator confirmation is represented only by authorization events.
- **Resolution content** is the concrete selected interpretation/value and any explanation required by the decision class. A resolution record states what is proposed or selected; it does not by itself prove authorization.
- **Authorization event** is an immutable event recording an authenticated, permitted human operator's explicit grant, revocation, or supersede action for exact decision content and dependency binding.
- **Pinned discovery artifact** is the immutable discovery output named by digest, including input projection digest and every discovered decision.
- **Expected decision set** is `E = D_pinned ∪ P_derived`:
  - `D_pinned` is the set of decisions recorded in the pinned discovery artifact.
  - `P_derived` is the set of decisions deterministically derived from the current normalized inputs, versioned derivation rule set, rule guards, and normalization version.
- **Ledger** is the persisted decision-state evidence: records/resolutions, authorization events, input/version bindings, expected-set proof, and any stored row/snapshot representations.
- **Admission checkpoint** is the immutable result of a successful gate verification: it binds the exact input manifest, ledger digest, expected-set digest, authorization state, versions, and timestamp/nonce. Generation MUST consume exactly that checkpoint and manifest.

### 1.3 Digests

- Normative implementation digests are SHA-256 over canonical representations: UTF-8 after Unicode NFC normalization of text fields, JSON Canonicalization Scheme (RFC 8785), with missing and null distinct and non-finite/ambiguous numeric values rejected (**CANON-1**).
- Digest strings are `sha256:<lowercase hex>` (**CANON-2**). Schema/version fields are explicit; unknown required versions are unsupported, not guessed (**CANON-3**).
- Declarative fixtures may use opaque `digestRef` tokens to test binding and comparison semantics without inventing a production implementation; fixture README states this boundary.

---

## 2. Trust model and invariants

1. The contract targets stale, partial, corrupted, inconsistent, under-declared, replayed, and unauthorized decision states in normal application/database operation (**TRUST-1**).
2. It does **not** defend against an adversary with database-root or storage-root access who can rewrite every input, evidence artifact, authorization event, and digest consistently. Tamper-evident external anchors (signatures, append-only external logs) are a separate scope (**TRUST-2**).
3. The verifier MUST recompute all predicates from the current frozen inputs, pinned artifacts, ledger evidence, and authorization events. A stored status, proof flag, cached blocking count, or `resolvedBy` field is evidence to validate, never authority on its own (**TRUST-3**).
4. A state is admissible only when the complete verification predicate succeeds for the exact input manifest generation will consume. Partial confidence, "best available" fallback, empty-as-clear, and legacy-as-clear are prohibited (**TRUST-4**).

---

## 3. Canonical representation, identity, and lineage

1. Every stored decision MUST carry a stable `decisionId` assigned at discovery or deterministic derivation, its canonical target path/scope, source reference, origin, and assumption class (**ID-1**). A legacy discovered decision without stable identity cannot be verified as complete and MUST fail closed.
2. `resolutionContentDigest` covers the canonical resolution content, decision question/options shown, origin evidence reference where applicable, and the decision's semantic identity/scope. Editing any of these invalidates prior authorization (**ID-2**).
3. `dependencyBindingDigest` covers the canonical dependency projection (section 6), rule/guard digests, normalization and contract versions, and any recorded deterministic equivalence mapping used to bind the decision. Recomputing it MUST use the same versioned projection algorithm as at resolution time (**ID-3**).
4. Multiple representations of one ledger (rows, snapshot, header, digest) MUST canonicalize to the same logical ledger. Any disagreement is `R005_LEDGER_INTEGRITY`; no representation is authoritative merely because the gate happens to read it (**INT-1**). A single-representation implementation is conformant only if the required evidence still exists and recomputes correctly.
5. Duplicate decision IDs/paths, conflicting records for one identity, unexplained non-informational decisions outside `E`, and stored blocking flags inconsistent with computed blocking are integrity failures (**ID-4**, **INT-2**). Informational records MAY exist only when explicitly marked informational, non-blocking, outside admission, and not used to resolve any `E` decision.

---

## 4. Origin, blocking, and authorization

### 4.1 Origin and blocking

1. Origin and authorization are separate dimensions; `operator_confirmed` MUST NOT be used as an origin value under this contract (**AUTH-1**).
2. Blocking is computed from the expected rule set, not trusted from a stored flag. At minimum, `inferred`, `baseline_derived`, `unresolved`, `legacy_unverified`, unknown origins, missing/contradictory interpretations, and missing/invalid origin evidence are blocking-required (**AUTH-2**).
3. `customer_stated` is non-blocking only when its evidence reference resolves to an exact supporting quote/segment in the pinned brief/discovery artifact with content digest match. Missing or unmatched evidence makes the origin invalid/blocking (**AUTH-3**, **INT-3**).
4. `platform_default` is allowed as non-blocking only for paths explicitly listed as non-semantic defaults by the versioned rule catalog (for example the existing theme allowance). Any other path using `platform_default` is blocking-required (**AUTH-4**).
5. A stored blocker cannot be downgraded by changing only `blocking=false` or its origin label. When authorization resolves a blocker, the source origin remains recorded and the separate effective authorization state resolves it (**AUTH-5**).

### 4.2 Authorization events

1. Every blocking-required decision in `E` requires a resolution AND an effective authorization event from an authenticated human operator who has permission to authorize decisions for that organization (**AUTH-6**). Models, agents, service processes, inferred/baseline mechanisms, and anonymous/default strings such as `"operator"` without authenticated principal context cannot authorize (**AUTH-7**).
2. An authorization event MUST contain: unique event ID; organization; decision ID; action (`grant` | `revoke` | `supersede`); actor principal ID; actor kind (`human`); permitted role/permission reference; authenticated channel/session reference; event timestamp (RFC 3339 UTC with milliseconds); `resolutionContentDigest`; `dependencyBindingDigest`; `questionPresentationDigest` (question/options/evidence shown); `evidencePresentedDigest`; and, where applicable, prior event/supersede reference (**AUTH-8**).
3. Effective authorization is recomputed from immutable events for the exact decision binding: a valid grant exists, no later revocation/supersede removes it, actor/org permission held at grant time, and binding digests match current resolution and dependencies. Revoked/expired/missing effective grant ⇒ `R005_AUTHORIZATION_REQUIRED`; malformed metadata, wrong actor kind/role/org, replayed/wrong-binding event, or changed resolution content ⇒ `R005_AUTHORIZATION_INVALID` (**AUTH-9**).
4. A conflict-group resolution MAY be authorized per member or by one event whose presentation/binding payload covers all member decision IDs and digests. Every blocking member MUST be covered by an effective grant (**AUTH-10**).
5. A resolution record alone, an origin label, a stored `resolvedBy`/`resolvedAt` pair, or an unauthenticated setup/API submission is never authorization (**AUTH-11**).
6. Non-blocking decisions MAY remain without authorization. If they carry resolution content, that content MUST still satisfy integrity and freshness rules, and it MUST NOT be used to satisfy a blocking decision or contradict a conflict group (**AUTH-12**).

---

## 5. Completeness

1. The verifier MUST recompute `E = D_pinned ∪ P_derived` from current normalized inputs, the pinned discovery artifact, and the declared versioned derivation rule set. A stored expected-set digest is checked, not trusted (**COMP-1**).
2. The pinned discovery artifact MUST be present, readable, schema-valid, content-addressed, and bound to the discovery input projection digest of the current inputs. Missing/unreadable/malformed artifact or version mismatch ⇒ `R005_DISCOVERY_INVALID` (**COMP-2**).
3. **Fail-closed discovery completeness:** if any input in the discovery input projection changed relative to the pinned artifact's bound projection digest, completeness is stale (`R005_DISCOVERY_STALE`) until discovery is rerun and a new artifact is pinned. Individual resolutions whose dependency projections are unchanged MAY remain fresh; their freshness does not restore discovery completeness (**COMP-3**).
4. `P_derived` MUST run on normalized inputs using a declared derivation rule-set version; normalization and rule versions participate in the digests. A new consequential path or rule-derived requirement adds an expected decision even if pre-normalization input looked unchanged (**COMP-4**).
5. Every member of `E` MUST appear exactly once in the active ledger with matching decision ID, source lineage, and canonical target scope. Missing members, duplicate members, or identity conflicts ⇒ `R005_LEDGER_INCOMPLETE` or `R005_LEDGER_INTEGRITY` as applicable (**COMP-5**).
6. Decision identity matching across a deterministic equivalence mapping (for example a proven rename/move) is allowed only when the mapping is versioned, content-addressed in the input manifest, and proves semantic and value equivalence. Otherwise old resolution/authorization MUST NOT bind to the new target (**COMP-6**).

### 5.1 Conflict-group coherence

1. The derivation rule set MUST declare conflict groups and a deterministic consistency predicate over member resolutions (**SET-1**).
2. A conflict group with any blocking member MUST have a coherent group resolution covering all members. One-sided resolution, mismatched group-resolution digest, or mutually contradictory member resolutions ⇒ `R005_SET_INCONSISTENT` even if each row individually looks resolved (**SET-2**).
3. Completeness checks membership in `E`; it does not replace conflict-group consistency (**SET-3**).

---

## 6. Freshness and dependency binding

1. Each decision class MUST have a deterministic, versioned dependency projection computed from system inputs and rule definitions. Model-generated text may identify facts/evidence, but a model MUST NOT choose the exclusion boundary or declare its own complete dependency set (**FRESH-1**).
2. A dependency projection MUST include at minimum: canonical target path/scope; normalized value digest at that target; references to any brief/blueprint fields, source statements, or evidence used; rule IDs/guard digests; conflict-group predicate/version; normalization and contract versions; derived decision rule IDs; and equivalence mapping digests where used (**FRESH-2**).
3. The dependency binding for a resolution remains valid only while the recomputed projection digest equals the digest recorded in the active resolution and authorization event (**FRESH-3**).
4. Maximum binding scope is a decision class projection, never an implicit claim based on a bare path list. A decision with global/unbounded scope binds to the whole declared relevant scope or fails closed (**FRESH-4**).
5. Required change behavior:

| Change | Required verifier behavior |
|---|---|
| Non-consequential excluded field (e.g., policy-excluded tagline) | Preserve resolution and completeness if outside discovery and all decision projections |
| Discovery-relevant brief/profile input changed | `R005_DISCOVERY_STALE` until re-discovery; affected resolution dependencies may also be stale |
| Relevant brief statement/evidence changed | Affected dependency bindings invalid; `R005_DEPENDENCY_STALE` |
| Relevant blueprint value changed (e.g., currency) | Affected dependency bindings invalid; `R005_DEPENDENCY_STALE` |
| Rule guard/action/semantics changed | Affected rule dependencies invalid; `R005_DEPENDENCY_STALE` |
| Target path renamed/moved with deterministic equivalence | Rebind only under a declared equivalence mapping; authorization remains valid only if decision ID/content/dependency binding still matches |
| Path renamed/moved without equivalence | Old resolution invalid; expected set recomputed; gate refuses missing/stale binding |
| New consequential path/rule-derived requirement | Expected set gains a decision; absent resolution/authorization refuses incomplete/unauthorized |
| Contract/normalization/derivation version changed | Recompute `E` and all projections; invalidate affected bindings; fail closed if compatibility is not explicitly established |
| Dependency path deleted | Affected resolution invalid; old claim outside recomputed `E` is integrity/incomplete unless removed coherently |

6. A stale resolution MUST NOT be treated as settled, carried as resolved for a blocking decision, or allowed to satisfy an authorization event. The contract never repairs stale state silently; recomputation/normalization creates fresh decision state and new authorization where required (**FRESH-5**).
7. Contract, normalization, derivation, projection, and equivalence versions are explicit inputs. A version change without a declared compatibility mapping invalidates affected state and fails closed (`R005_SCHEMA_UNSUPPORTED` or `R005_DEPENDENCY_STALE`) rather than assuming equivalence (**FRESH-6**).

---

## 7. State model, gate predicate, and reasons

### 7.1 State model

- `unrecorded`: no ledger record/presence absent for the revision; no decision rows. Not admissible (`R005_STATE_UNRECORDED`).
- `recorded_unverified`: ledger evidence exists but has not been verified for the current inputs. Not admissible as a gate outcome; the gate MUST recompute rather than trust this label. If recomputation succeeds, the state transitions to `verified_complete`; otherwise it is `invalid`.
- `verified_complete`: all verification predicates hold for a fresh admission checkpoint and exact input manifest. The only admissible state.
- `invalid`: any verification predicate fails; accompanied by one or more reason codes. Includes formerly separate incomplete/inconsistent/stale/unauthorized/unsupported states.

**STATE-1:** The gate returns admissible only for `verified_complete`.
**STATE-2:** Missing provenance and a verified-empty ledger are different states. `unrecorded` is never equal to `verified_complete` with zero expected decisions. A recorded zero-decision ledger is `verified_complete` only when recomputed `E` is empty; otherwise it is `R005_LEDGER_INCOMPLETE`.
**STATE-3:** A stored `verified_complete` flag/proof that does not match recomputation is `R005_LEDGER_INTEGRITY`; a valid state without a stored flag can still verify, because recomputation is authoritative.

### 7.2 Admission predicate

The gate MUST verify all of the following against the exact input manifest the operation will consume (**GATE-1**):

1. No post-checkpoint input drift: admission checkpoint matches current exact input manifest (**GATE-2**).
2. Ledger exists and uses supported schema/contract/normalization/derivation versions.
3. Pinned discovery artifact is valid and bound to current discovery input projection (**GATE-3**).
4. Recomputed expected set `E` matches ledger membership with no duplicates/conflicts.
5. All ledger representations agree and all metadata validate on read (not only at write) (**GATE-4**).
6. Every decision in `E` has valid origin/provenance evidence; conflict groups are coherent.
7. Every active resolution has a fresh dependency binding.
8. Every blocking-required decision in `E` has effective, exact-binding human-operator authorization; non-blocking records do not clear blockers.
9. No stale/unauthorized resolution is treated as settled; no unexplained active record exists outside `E`.

Only when all pass does the gate issue an admission checkpoint and permit the operation. Any failure MUST refuse before planning, requirement enrichment, model calls, or version promotion for the operation (**GATE-5**).

### 7.3 Reason classes

Stable primary reason classes (also collected in precedence order when multiple failures are observed):

1. `R005_INPUT_CHANGED` — exact input manifest differs from frozen admission manifest/checkpoint.
2. `R005_SCHEMA_UNSUPPORTED` — unknown/malformed schema, contract, normalization, derivation, or required field/version; unreadable canonical evidence shape.
3. `R005_STATE_UNRECORDED` — no ledger/presence for the revision.
4. `R005_DISCOVERY_INVALID` — pinned discovery artifact missing/unreadable/malformed or digest mismatch.
5. `R005_LEDGER_INTEGRITY` — representation disagreement, duplicate/conflicting identity, malformed metadata/evidence, extra active record, stored proof/blocking mismatch.
6. `R005_LEDGER_INCOMPLETE` — any member of recomputed `E` is absent (including explicit empty ledger with non-empty `E`).
7. `R005_SET_INCONSISTENT` — conflict-group coherence failure.
8. `R005_DISCOVERY_STALE` — discovery input projection changed from pinned binding.
9. `R005_DEPENDENCY_STALE` — recomputed dependency binding differs/changed rules/values/versions/deleted path.
10. `R005_AUTHORIZATION_INVALID` — malformed/forbidden/replayed/wrong-binding auth metadata or invalid actor/role.
11. `R005_AUTHORIZATION_REQUIRED` — blocking decision lacks an effective grant (missing/revoked/superseded/expired).

- **REASON-1:** The gate MUST report all detected reason classes in this precedence order and expose `primaryReason = first(reasons)`. Refusal detail MUST identify affected decision IDs/paths and version/evidence references without including secrets.
- **REASON-2:** Reason strings are API-stable classes; human messages/details may vary. Downstream code MUST branch on class, never on message text.

---

## 8. Persistence, carry-forward, and TOCTOU

1. Revision content and its compatible provenance/authorization ledger MUST be committed atomically or remain explicitly `unrecorded`/`invalid`; a failed provenance or carry-forward write MUST NOT leave a latest revision that looks clear (**PERSIST-1**).
2. Carry-forward into a new revision MUST recompute normalization, expected set, dependency projections, and authorization bindings. Copying prior rows/snapshot by path alone is non-conformant (**PERSIST-2**).
3. If carry-forward cannot prove equivalence/freshness/completeness, the new revision MUST remain `unrecorded`/`invalid` until new normalization and required authorizations are recorded (**PERSIST-3**).
4. Gate verification and operation start MUST use one frozen input manifest. If inputs change between verification and start, the gate refuses `R005_INPUT_CHANGED` or re-verifies atomically against the new manifest before any model/agent turn or version promotion (**PERSIST-4**).
5. Budget reservation, preview seeding/provisioning, requirement enrichment, screenshot capture, and job side effects MUST NOT substitute for verification; where applicable they occur after the decision verification barrier or are rolled back without creating a valid-looking decision state (**PERSIST-5**).

---

## 9. Enforcement boundaries

**ENFORCE-1:** Every operation that can begin generation, regeneration, requirement enrichment/model analysis for an iteration, planning/implementation/review retries, resume/override/promotion, or otherwise produce/ship an iteration version MUST pass the decision verification barrier before any model call or state-changing operation.

**ENFORCE-2:** Current production entry points requiring coverage (full local inventory in R-005-current-state-inventory.md) are: `generateAction` → `generateInitialVersion`; `iterateAction` → `startIteration` → `runIterationAsync`; `retryEscalationAction` → `retryEscalated`; `resumeIterationAction` → `resumeIteration`; `overrideEscalationAction` → `overrideEscalation`; and any future path that invokes `runPipeline` or resumes/advances an iteration. Enforcement at a shared barrier is preferred, but each entry point MUST be non-bypassable.

**ENFORCE-3:** The contract does not authorize implementation of this barrier in R-005. The inventory records current placement gaps only as baseline findings.

---

## 10. Conformance matrix and declarative fixtures

1. **Conformance matrix:** maps R-004's 23 scenarios (with corrected classification of incidental refusals) and added adversarial cases to clauses, expected gate verdict, primary/required reason classes, and fixture ID.
2. **Declarative fixtures:** synthetic state documents + mutations expressed as JSON Patch (RFC 6902) against a shared base, plus expected verdict/reasons. They describe required behavior; they are not executable validators and are not production evidence.
3. **Fixture oracle boundary:** `digestRef` tokens are opaque fixture references to test bindings. A later implementation must separately verify RFC 8785/SHA-256 canonicalization and projection digests.
4. **No production claims:** fixtures use synthetic actors/IDs; they do not establish operator authorization, discovery completeness, or downstream execution fidelity.

---

## 11. Required follow-on (not authorized here)

- Implementation of verification, schema/versioning, provenance presence/completeness markers, canonical identity, dependency projections, authorization events, atomic persistence, input freeze, and all entry-point barriers requires separate authorization.
- A faithful production carry-forward harness (with real Next request/cache context or an approved action invocation path) remains necessary before production-action behavior can be evaluated. R-004's two production action attempts remain `not_evaluated`.
- Phase 2 generation remains deferred and not authorized until this contract is accepted and implemented, and a separately controlled evaluation follows.

---

**No apparatus fixes, schema or migration changes, gate changes, model calls, production-path mocking, Phase 2 execution, commits, or pushes occurred in producing this contract.**
