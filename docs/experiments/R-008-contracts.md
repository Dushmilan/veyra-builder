# R-008 — Recommendation, Approval, and Change-Request Contracts

**Research ID:** R-008
**Track:** Track B (business-specific application architecture)
**Status:** design contracts, awaiting owner review; nothing implemented
**Date:** 2026-12-26
**Protocol:** `docs/experiments/R-008-protocol.md`
**Frozen briefs:** `docs/experiments/R-008-businesses.json`
**Manifest:** `docs/experiments/R-008-manifest.json`

## 0. Scope and standing

This document defines the four contracts required before any R-008 implementation or experiment work:

1. Recommendation and decision-state contract
2. Decision-impact classification contract
3. Approved application specification contract
4. Change-request lifecycle contract

These are proposed research contracts. No production code, schema, migration, gate, fixture, or model call is part of this stage. The R-005 verification contract remains the normative decision-state oracle. R-006 remains the target architecture; its M0–M6 code is implemented and independently conformance-reviewed, but default enforcement scopes are `inactive` and no deployment, activation, migration, or backfill has been authorized. Nothing in this document may assume those runtime guarantees exist.

R-008 sits on top of that architecture without creating a second decision-state truth store. Where an R-008 artifact corresponds to an R-005/R-006 construct, section 3.4 records the mapping and its enforcement status.

### 0.1 Normative language and versions

- `MUST`, `MUST NOT`, `SHOULD` carry their usual meaning within R-008 research artifacts.
- Contract version: `r008-contracts-1`.
- Decision-classification rules version: `r008-class-1`.
- Provenance schema version in the research harness: `r008-prov-1`.
- Any change to these rule versions invalidates stored recommendations, classifications, and approvals until re-evaluated under the new version (matching R-005 FRESH-6 fail-closed version handling).

### 0.2 Standing invariants

| ID | Invariant |
| --- | --- |
| `R008-1` | An AI recommendation MUST NOT become a confirmed requirement without a recorded resolution action. Model output alone is never confirmation. |
| `R008-2` | Every architecture-relevant statement is one of four kinds: `confirmed`, `recommended`, `inferred`, `unresolved`. Untyped statements are invalid. |
| `R008-3` | `confirmed` requires evidence: a frozen input quote (brief or customer dossier) or a recorded customer/approval action. A model reason alone is not evidence. |
| `R008-4` | When a statement conflicts with a confirmed statement or with another confirmed statement, it MUST be `unresolved` (blocking) or part of a blocking conflict group. It MUST NOT silently override. |
| `R008-5` | Consequential and high-impact items block approval and freezing until resolved. Low-impact reversible items may be adopted by the agent within the limits of the classification contract and MUST be recorded as recommendations with their adoption rationale. |
| `R008-6` | An approved application specification is immutable. Any later change creates a new version through an approved change request. |
| `R008-7` | Implementation MUST consume the exact approved specification version (by digest). It MUST NOT silently encode a change that modifies the approved specification. |
| `R008-8` | Unclassifiable, ambiguous, or conflicting impact falls safe to asking the customer. It is never treated as low-impact. |
| `R008-9` | Research approval records produced with the deterministic customer oracle are experiment evidence only. They are not production authorization events and do not satisfy R-005 operator-authentication requirements. |

---

## 1. Recommendation and decision-state contract

### 1.1 Objects

**EvidenceRef**

```json
{
  "source": "brief | dossier",
  "businessId": "bk-01",
  "path": "businessDescription | entries[entry-id]",
  "quote": "verbatim text from the frozen source",
  "sourceSha256": "sha256:..."
}
```

Rules:

- `source` is one of `brief`, `dossier`. A baseline fact may cite `baselineInventory` with a path into the frozen baseline inventory JSON.
- `quote` MUST be verbatim and present in the frozen source at `path`. A quoted evidence string that does not resolve in the frozen input is invalid and fails `R008-3`.
- Evidence never points at another agent output as proof of a customer fact.

**StatementKind**

| Kind | Definition | Who creates it | May block freeze |
| --- | --- | --- | --- |
| `confirmed` | Explicitly provided in the frozen brief or dossier, or approved by a recorded customer action | Customer input or recorded customer action | No |
| `recommended` | Proposed by the agent, awaiting approval or adopted within approved constraints | Agent | Yes while `proposed` and consequential/high-impact |
| `inferred` | Derived from available information but not confirmed | Agent | Yes unless explicitly accepted as a non-blocking assumption under 1.4 |
| `unresolved` | Cannot safely be decided without more information or a conflict exists | Agent | Yes |

**RecommendationRecord**

```json
{
  "id": "rec-01",
  "statementKind": "recommended",
  "title": "Add production batch management",
  "recommendation": "Track production in batches with quality checkpoints",
  "reason": "Business roasts in separate batches with different profiles",
  "evidence": [ { "source": "dossier", "path": "entries[...]", "quote": "...", "sourceSha256": "sha256:..." } ],
  "baselineImpact": "new_capability | modify_capability | retain | replace | remove_capability | presentation_only",
  "dependencies": ["coffee_products", "inventory", "quality_checks"],
  "uncertainty": "Whether quality approval is required before a batch is released",
  "decisionClass": "consequential_clarifiable",
  "requestedUserAction": "confirm | reject | modify | none_needed",
  "status": "proposed | confirmed | modified | rejected | adopted_low_impact | deferred_assumption | superseded",
  "resolution": {
    "action": "confirm | reject | modify | auto_adopt_low_impact | defer_non_blocking",
    "resolvedBy": "customer_oracle | customer | agent_rule",
    "resolvedAt": "ISO-8601",
    "rationale": "recorded reason for modify or auto-adopt",
    "modifiedPayload": null,
    "resultingStatementKind": "confirmed | recommended | unresolved"
  },
  "updatedForSpecVersion": "spec-uuid-or-null"
}
```

Required fields: `id`, `statementKind`, `title`, `recommendation` (or `statement` for non-recommendation kinds), `reason`, `evidence`, `baselineImpact`, `dependencies`, `decisionClass`, `requestedUserAction`, `status`. `uncertainty` is required for `recommended` and `unresolved` items. An empty evidence list is allowed only when the record explicitly carries `evidenceStatus: "agent_inference"`, which forces `inferred` or `recommended` and never `confirmed`.

### 1.2 State transitions

```
proposed ──confirm─────────────► confirmed
proposed ──modify──────────────► modified ──(becomes confirmed payload with recorded provenance)
proposed ──reject──────────────► rejected
proposed ──auto_adopt_low_impact──► adopted_low_impact   (decisionClass MUST be low_impact_reversible)
proposed ──defer_non_blocking──► deferred_assumption     (only for inferred low-risk assumptions)
unresolved ──customer answer────► confirmed | recommended (new proposed record)
unresolved ──customer undecided──► unresolved (stays blocking)
any state ──new spec version────► superseded             (history retained)
```

Rules:

- A transition out of `proposed` or `unresolved` MUST carry a `resolution.action`, `resolvedBy`, `resolvedAt`, and `rationale`.
- The agent MAY write `proposed`, `auto_adopt_low_impact` (only if `decisionClass == low_impact_reversible` and the item is reversible without data loss and within approved constraints), and `deferred_assumption` (only if 1.4 permits). The agent MUST NOT write `confirmed`, `modified`, `rejected`, or `superseded` as a resolution of a consequential or high-impact item. Those require a recorded customer action (or the deterministic customer oracle in the R-008 experiment).
- `modified` MUST store `modifiedPayload` and the resulting statement is confirmed with the customer-modified content. The original recommendation remains in history.
- `rejected` records an explicit exclusion; the rejected item is retained in the provenance map and listed under explicit exclusions in the approved specification.
- `deferred_assumption` items MUST be non-blocking assumptions and MUST appear in the approved specification's outstanding assumptions list with a revisit condition.

### 1.3 Blocking predicate

An item is blocking for approval/freeze when:

- `statementKind` is `unresolved`, or
- `statementKind` is `inferred` and not accepted as a non-blocking assumption, or
- `statementKind` is `recommended` with `decisionClass` in `{consequential_clarifiable, high_impact_irreversible}` and `status == proposed`, or
- the item participates in a conflict group with any blocking member (R-005 conflict-group coherence semantics applied to the research artifact).

Non-blocking items: confirmed items, `adopted_low_impact` recommendations, `deferred_assumption` items, and resolved/rejected items (rejections are explicit exclusions, not blockers).

If the block is caused by missing information, the agent must ask the customer (oracle) rather than guess. If the oracle answers unknown/undecided, the item stays blocking.

### 1.4 Inferred and unresolved handling

- `inferred` items that would change capabilities, entities, workflows, rules, navigation, or money/data behavior are blocking until confirmed or rejected.
- An `inferred` item may be accepted as a non-blocking assumption only when the classification contract assigns it `low_impact_reversible`, the dependency is documented, and the specification lists it as an outstanding assumption.
- `unresolved` includes contradictions between two confirmed statements, missing facts required to choose an implementation, and platform limitations that force a behavioral choice. It stays blocking until the customer resolves it or explicitly accepts a named assumption.

### 1.5 Mapping to existing provenance model (not implemented)

| R-008 kind | Closest existing `PROVENANCE_ORIGINS` | Gap / proposed extension |
| --- | --- | --- |
| `confirmed` (brief/dossier) | `customer_stated` | Dossier evidence paths are new; provenance validator must accept dossier paths when the dossier is a frozen input |
| `confirmed` (approval action) | `operator_confirmed` | In R-008 research the customer oracle is synthetic; production approval requires an authenticated operator under PD-01 (R-006). Research records are not authorization events |
| `confirmed` (baseline fact) | `baseline_derived` | No semantic change |
| `recommended` | none | Proposed origin value `recommended` with status/lifecycle fields; not added to production code in this stage |
| `inferred` | `inferred` | Same meaning; blocking behavior now class-dependent |
| `unresolved` | `unresolved` | Same meaning |

No production type or schema is changed by this document. An implementation would extend `PROVENANCE_ORIGINS` (or an adjacent research model) under separate authorization.

---

## 2. Decision-impact classification contract

### 2.1 Classes

| Class | Behavior | Examples |
| --- | --- | --- |
| `low_impact_reversible` | Agent may decide/recommend and proceed within approved constraints; recorded as `adopted_low_impact` | Consistent card layout, label wording, default sort order, seed sample composition, equivalent field presentation |
| `consequential_clarifiable` | Ask the customer; present recommendation, reason, and consequences of alternatives | Whether orders need a cancellation workflow, adding a follow-up state, changing what an entity records, dashboard card selection |
| `high_impact_irreversible` | Explicit customer approval required; cannot be inferred or auto-adopted | Removing or replacing a baseline capability, changing pricing/payment/price adjustment rules, destructive data behavior, external integrations, access control or permissions, compliance/safety obligations |

### 2.2 Deterministic classification rules

Rules are evaluated in order; the first match wins. Declared `touches` flags come from the agent's structured output and are recomputed by the validator.

| Order | Rule | Class |
| --- | --- | --- |
| R1 | `touches` contains `capability_removal` or `capability_replace`, or removes/replaces a baseline capability or confirmed requirement | `high_impact_irreversible` |
| R2 | `touches` contains `money`, `legal_compliance`, `safety`, `access_control`, `destructive_data`, or `external_integration` | `high_impact_irreversible` |
| R3 | `touches` contains `capability_add`, `entity_model`, `workflow`, `rule`, `navigation`, or `dashboard` | `consequential_clarifiable` |
| R4 | `touches` contains only `presentation` or is empty, and the change is reversible without changing stored data, collected fields, permissions, or money behavior | `low_impact_reversible` |
| R5 | Missing/invalid `decisionClass`, invalid `touches`, contradictory flags, or the validator cannot decide | `consequential_clarifiable` (fail-safe ask) |

`touches` enum: `capability_add`, `capability_modify`, `capability_removal`, `capability_replace`, `entity_model`, `workflow`, `rule`, `navigation`, `dashboard`, `presentation`, `money`, `legal_compliance`, `safety`, `access_control`, `destructive_data`, `external_integration`.

Validator rules:

- The agent MUST emit `decisionClass`, `baselineImpact`, `touches`, and a one-line classification rationale with each recommendation.
- The validator recomputes the class from `baselineImpact` + `touches` using R1–R5. A mismatch between the emitted class and the recomputed class is rejected (`R008_CLASS_MISMATCH`) and the item is treated as consequential at minimum.
- An item classified `low_impact_reversible` MUST additionally assert `reversibleWithoutDataLoss: true` and `conflictsWithConfirmed: false`; the validator rejects otherwise.
- The agent MUST NOT downgrade an item it marked with any consequential/high-impact `touches` flag.
- The agent MAY escalate its own classification (ask a question even when rules would allow auto-adoption). Escalation never requires customer approval.

### 2.3 Who may decide

| Class | Agent may decide alone | Customer decision required | Approval record required |
| --- | --- | --- | --- |
| `low_impact_reversible` | Yes, within approved constraints, recorded | No | No |
| `consequential_clarifiable` | No | Yes, via recorded answer / recommendation resolution | Recorded resolution |
| `high_impact_irreversible` | No | Yes, explicit confirm/reject/modify | Explicit approval record with scope |

The agent may never: self-confirm a consequential or high-impact item; drop a blocking unresolved item to unblock freeze; reclassify downward to bypass a question; encode an unapproved change in generated code.

### 2.4 Clarification question policy

When asking, the question MUST include: the decision subject, the agent's recommendation (if any), the reason, the consequence of each alternative, and the decision class. Asking a low-impact-reversible question when no rule requires it is a burden defect (counted in M12). Repeated questions for an item already resolved in the same spec version are also burden defects.

---

## 3. Approved application specification contract

### 3.1 Definition

The approved application specification is a frozen, immutable, customer-approved architecture record produced from a discovery outcome plus recorded resolutions and approvals. It is the implementation contract for an exact specification version.

### 3.2 Fields

```json
{
  "schemaVersion": "r008-spec-1",
  "specId": "spec-uuid",
  "version": 1,
  "parentSpecId": null,
  "changeRequestId": null,
  "businessId": "bk-01",
  "createdAt": "ISO-8601",
  "status": "approved_frozen",
  "approvalRecordId": "approval-uuid",
  "inputManifest": {
    "briefSha256": "sha256:...",
    "dossierSha256": "sha256:...",
    "baselineCommit": "git-sha",
    "baselineInventorySha256": "sha256:...",
    "internalContextSha256": "sha256:...",
    "manifestDigest": "sha256:..."
  },
  "discoveryArtifact": {
    "recommendationsSha256": "sha256:...",
    "provenanceMapSha256": "sha256:...",
    "proposalArchitectureSha256": "sha256:...",
    "policyVersions": { "contracts": "r008-contracts-1", "classification": "r008-class-1", "provenance": "r008-prov-1" }
  },
  "businessProfile": { "name": "", "businessType": "", "tagline": "", "operatingModel": "", "visualDirection": "" },
  "confirmedStatements": [],
  "capabilities": [],
  "entities": [],
  "workflows": [],
  "rules": [],
  "navigation": [],
  "pageArchitecture": [],
  "uiCompositionDecisions": [],
  "baselineDispositions": [],
  "exclusions": [],
  "outstandingAssumptions": [],
  "provenanceMap": [],
  "defectsOrGaps": [],
  "approvalRecord": {
    "approvalRecordId": "approval-uuid",
    "approvedBy": "customer_oracle | operator",
    "approvedAt": "ISO-8601",
    "scope": "full_spec | change_request_delta",
    "changeRequestId": null,
    "approvedSpecDigest": "sha256:..."
  },
  "specDigest": "sha256:..."
}
```

Required content rules:

- Every capability, entity, workflow, rule, navigation item, page item, and baseline disposition MUST carry a provenance reference (statement kind + source record id) or be listed under `defectsOrGaps` as an explicitly unproven item. Unexplained items fail validation.
- `provenanceMap` contains the resolved record for every architecture path: kind, evidence, resolution, decision class, and resolution actor.
- `exclusions` lists explicit customer exclusions and rejected recommendations with rationale.
- `outstandingAssumptions` lists only non-blocking `deferred_assumption` items, each with a revisit condition.
- Blocking predicate: no unresolved items, no unconfirmed consequential/high-impact recommendations, no unconfirmed inferred architecture-changing items, and no unresolved conflict groups may remain at approval time.
- `specDigest` is the R-005-style canonical digest (NFC normalization, RFC 8785 canonical JSON, SHA-256 formatted as `sha256:<64 lowercase hex>`) over the specification body with `specDigest` and `approvalRecord.approvedSpecDigest` excluded from the hashed payload. The approval record then signs the digest by reference.
- All artifact digests use the same canonical digest format.

### 3.3 Immutability and lineage

- Once `status == approved_frozen`, the record MUST NOT be edited. Corrections or changes create a new version (`version + 1`, `parentSpecId` set to the prior `specId`) through the change-request lifecycle, or a new full spec if no change request applies.
- Digest recomputation for a stored version MUST match its recorded `specDigest`; mismatch is an integrity failure.
- Lineage records: prior `specId`, triggering `changeRequestId`, and the affected-element delta. Unchanged sections carry forward verbatim by digest reference.
- Implementation consumes the approved spec digest; generated applications record the `specDigest` they were built from. A build against a superseded digest is detectable and reported.

### 3.4 Integration with R-005/R-006 (target architecture, not assumed guarantees)

| R-008 construct | R-005/R-006 target construct | Current status |
| --- | --- | --- |
| Confirmed statements, resolutions, provenance map | Decision ledger and provenance rows bound to a revision (`lib/decision-state-model.ts`, decision ledger revisions) | Normative contract R-005; code exists (M0–M6), not deployed/activated |
| Customer approval action | Authorization event exact-bound to decision binding (R-005 §4.2; PD-01 S1 local session, owner authorizer) | Implemented in R-006 code, default scope `inactive`; production enforcement not activated. Oracle approvals are research records only |
| Frozen inputs (brief, dossier, baseline, internal context) | Input manifest + discovery input projection digest + pinned excluded-field policy version (PD-02) | Defined in R-005, implemented verifier checks, not active in production |
| Discovery artifact (recommendations + proposal) | Pinned discovery artifact bound to input projection (COMP-2/COMP-3) | Target semantics; no production discovery artifact store |
| Approved specification version + digest | Version manifest digest binding and immutable admission checkpoint claim/consume (R-006 M5) | Implemented in R-006 code; default scopes inactive |
| Change request approval → new spec version | Ledger revision + authorization events + new admission checkpoint; gate/barrier at entry points (R-005 §8–9) | Target architecture; entry-point barriers implemented in worker code under R-006 M5, default scopes inactive |
| Category/taxonomy extension (`recommended`) | Provenance origin ordering and blocking semantics (R-005 §4.1) | Not implemented; requires separate authorization |

R-008 MUST NOT create a parallel production decision ledger. In the research harness the contracts are validated deterministically on research artifacts; production mapping remains the R-005/R-006 target and requires separate authorization before any code change.

---

## 4. Change-request lifecycle contract

### 4.1 Triggers

A change request is required when, after a specification version is approved:

- implementation discovers a new consequential or high-impact requirement;
- implementation finds a confirmed requirement infeasible or conflicting on the platform;
- a feedback iteration requests a change to an approved capability, entity, workflow, rule, navigation item, dashboard, or baseline disposition;
- any proposed change is classified `consequential_clarifiable` or `high_impact_irreversible`;
- a customer rejects or modifies a previously approved element.

Low-impact reversible choices inside an approved capability do not require a change request; they are recorded in the implementation log and MUST NOT change the approved spec artifact.

### 4.2 ChangeRequest object

```json
{
  "schemaVersion": "r008-cr-1",
  "changeRequestId": "cr-uuid",
  "specId": "spec-uuid",
  "specVersion": 1,
  "requestedBy": "implementation | feedback_iteration | customer",
  "requestedAt": "ISO-8601",
  "triggerEvidence": [ { "source": "generated_app_evidence", "path": "...", "detail": "..." } ],
  "summary": "Orders need a cancellation workflow",
  "affectedElements": ["workflows.order.status"],
  "proposedDelta": { "optional": "structured delta or null if discovery required" },
  "decisionClass": "consequential_clarifiable",
  "impactAnalysis": {
    "baselineImpact": "new_capability",
    "dependencies": ["orders", "payments"],
    "riskNotes": "Cancellation affects refunds"
  },
  "status": "drafted | classified | pending_customer | needs_clarification | approved | rejected | withdrawn | applied | superseded",
  "resolution": {
    "action": "approve | reject | modify | withdraw",
    "resolvedBy": "customer_oracle | operator",
    "resolvedAt": "ISO-8601",
    "rationale": "..."
  },
  "approvalRecordId": "approval-uuid",
  "resultingSpecId": "spec-uuid-v2",
  "resultingSpecDigest": "sha256:..."
}
```

### 4.3 States and rules

- `drafted` → `classified` (classification contract applied deterministically) → `pending_customer` for consequential/high-impact; low-impact requests are rejected as change requests and handled in the implementation log.
- `pending_customer` → `needs_clarification` if information is missing, then back to questions/answers; → `approved`, `rejected`, or `withdrawn`.
- `approved` → `applied` only after a new immutable spec version is created and validated; the new spec cites the change request. Until then the request remains `approved`, not applied.
- Each request ends in exactly one terminal state: `rejected`, `withdrawn`, or `applied`. A request invalidated by a newer spec version or changed frozen input becomes `superseded` with the reason recorded.
- While a consequential/high-impact request is open (`pending_customer`, `needs_clarification`), implementation of the affected work unit MUST pause and record the pause reason. Unaffected work may continue. Implementation MUST NOT encode the proposed change or a fallback assumption into generated code.
- `high_impact_irreversible` requests require an explicit approval record naming the request id and scope; a silent classification shortcut is invalid.

### 4.4 Scoped approval and carry-forward

- Approval scope for a change request is the delta plus directly affected elements, not the entire application. The resulting specification version carries forward every unchanged section from the prior version verbatim (by digest reference) and records which sections were reopened.
- Full re-approval is required when a change request alters a baseline capability removal/replacement, an explicit exclusion, the access-control model, or the data collected for more than one entity group; the request MUST set `requiresFullReapproval: true` with rationale.
- An approval record is valid only for the exact `approvedSpecDigest` it names. Later spec versions invalidate prior approvals for new builds.

### 4.5 Feedback iterations

A feedback iteration follows the same contract: it identifies the requested change, classifies it, clarifies via the customer oracle if needed, obtains scoped approval, produces a new specification version, and only then passes that version to implementation. An iteration MUST NOT rewrite the approved spec in place, and MUST NOT start implementation from an unapproved change request.

---

## 5. Validation and acceptance criteria for Phase 1

The Phase 1 research-design deliverable is acceptable when:

- All four contracts define required fields, state transitions, invariants, and failure behavior, and no contract depends on an R-005/R-006 guarantee that is not marked as target/not-yet-enforced.
- Every one of the seven evaluation dimensions in the R-008 protocol maps to at least one metric or recorded evidence item.
- The three experimental arms (static, dynamic without approval, dynamic with recommendations and approval) are distinguishable from these contracts, so approval benefit can be separated from discovery benefit.
- A deterministic customer oracle protocol is specified with dossier schema, response rules, consistency guarantees, and logging.
- No production code, schema, migration, fixture, or model call is made.
