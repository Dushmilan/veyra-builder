# R-008 — Dynamic Discovery and Human-Guided Application Architecture (protocol)

**Research ID:** R-008
**Track:** Track B (business-specific application architecture)
**Status:** design — protocol and contracts awaiting owner review; no runs, no model calls
**Date:** 2026-12-26
**Supersedes:** the mis-numbered `R-007-*` protocol draft (renamed to R-008). R-007 is reserved for Information Sufficiency and Decision Fidelity and is not started.
**Contracts:** `docs/experiments/R-008-contracts.md`
**Frozen briefs:** `docs/experiments/R-008-businesses.json`
**Manifest:** `docs/experiments/R-008-manifest.json`

## 1. Research question and central hypothesis

**Central hypothesis (H-08.0):**

> Dynamic, evidence-grounded business discovery combined with explicit customer approval of application architecture produces more business-specific and operationally appropriate applications than static requirement collection, without imposing disproportionate clarification burden.

This is a testable product hypothesis, not an architectural commitment.

R-008 compares three arms on the same three frozen businesses and baseline: static requirement collection, dynamic discovery without architecture approval, and dynamic discovery with recommendations, targeted clarification, and an approved architecture. Each arm is scored against independently authored reference architectures (section 6) and against the seven evaluation dimensions below.

R-008 is not a UI styling study, not a baseline-transformation score, and not a planner-contract stability measurement. H-08 structural preservation, changed-file counts, line counts, visual similarity, and theme choices are excluded from R-008 quality scoring.

### 1.1 Sub-questions

| ID | Question | Dimension |
| --- | --- | --- |
| RQ-1 | Which arm identifies the capabilities, entities, workflows, rules, navigation, and baseline adaptations the business needs? | Requirement completeness; reference divergence; final customization quality |
| RQ-2 | Does the discovery process identify the uncertainties that actually require a customer decision, without inventing low-value questions? | Accuracy of identified uncertainties |
| RQ-3 | Are the agent's architectural recommendations evidence-grounded, well-reasoned, and correctly classified? | Quality of architectural recommendations |
| RQ-4 | How many consequential assumptions remain unresolved or silently encoded at the implementation boundary? | Unresolved consequential assumptions |
| RQ-5 | What clarification burden does dynamic discovery impose on the customer? | Customer clarification burden |
| RQ-6 | How far does the proposed architecture diverge from an independently authored reference? | Proposed vs reference divergence |
| RQ-7 | Does explicit architecture approval add value on top of dynamic discovery alone? | Arm C vs arm B contrast |
| RQ-8 | Do generated architectures differ across businesses with different operating models, beyond names and branding? | Final customization quality |

Primary scope is initial generation from a brief plus clarification. Feedback iterations are out of the primary run; the change-request contract (R-008-contracts section 4) defines how a later feedback study would behave.

## 2. Experimental arms

| Arm | Name | Inputs and behavior | Implementation boundary |
| --- | --- | --- | --- |
| **A** | Static requirement collection | Discovery from the frozen brief and deterministic baseline context only. No customer questions, no recommendation approval loop, no architecture approval step. | Discovery output is passed directly to implementation (current VEYRA-like behavior) |
| **B** | Dynamic discovery without architecture approval | Adds recommendation analysis and targeted clarification through the deterministic customer oracle. Identifies confirmed/recommended/inferred/unresolved statements and asks questions. No explicit customer approval of the resulting architecture. | Agent's final discovery output is passed directly to implementation |
| **C** | Dynamic discovery with recommendations, targeted clarification, and approved architecture | Same discovery and clarification loop as arm B, plus classification-gated customer approval: consequential and high-impact recommendations require recorded customer decisions; low-impact reversible items are adopted by the agent within constraints; the approved specification version is frozen and becomes the implementation contract. | Implementation receives the exact approved specification digest; any new consequential requirement goes through a change request |

Rationale: the B−A contrast isolates the value of dynamic discovery and clarification; the C−B contrast isolates the value of explicit architectural approval and decision authority. Without arm B, a quality difference between A and C could not be attributed to approval rather than to discovery.

Arm definitions are contracts, not code. Research harness notes:

- Arm C approval artifacts are research records validated by the contracts in `R-008-contracts.md`. They are not R-005 authorization events and make no claim about production enforcement (R-008-contracts §3.4).
- Arms B and C use the same model, configuration, prompts up to the approval boundary, and the same frozen briefs and dossiers. If the harness cannot share an identical discovery run between B and C, both arms run independently with the same configuration and the limitation is recorded.
- All arms use the same baseline commit, registry of capabilities, and model configuration. The owner selects the model and configuration before any run; the model ID and config are recorded in every run config.

## 3. Hypotheses and pre-registered decision rules

Pilot decision rules for three businesses. n=3 is a pilot, not a statistical claim. All thresholds are pre-registered here; the owner may revise any threshold before Phase 4 starts, but every change must be recorded in the manifest with a new protocol version and date before the first run. Once Phase 4 starts, thresholds are fixed.

Notation:

- `Q` = composite architecture quality = unweighted mean of metrics M1, M3, M4, M5, M6 (all 0..1).
- Mean over the three businesses unless a per-business condition is stated.
- M2 (extraneous capabilities) is reported separately and enters only the stated gates.

| ID | Hypothesis | Supported | Partially supported | Not supported |
| --- | --- | --- | --- | --- |
| H-08.0 | Central: dynamic discovery + approval (C) beats static collection (A) without disproportionate burden | mean Q(C) − mean Q(A) ≥ 0.10, at least 2 of 3 businesses improve Q by ≥ 0.05, mean M2(C) ≤ 1.0 and not worse than M2(A) by > 0.5, **and** M12 burden within limits (H-08.9) | mean Q(C) − mean Q(A) ≥ 0.05 with ≥ 2 businesses non-negative and burden within limits | otherwise, including any burden failure without the override in H-08.9 |
| H-08.1 | Discovery value: dynamic discovery without approval (B) beats static collection (A) | mean Q(B) − mean Q(A) ≥ 0.08 and ≥ 2 businesses improve Q by ≥ 0.04 | mean Q(B) − mean Q(A) ≥ 0.03 | otherwise |
| H-08.2 | Approval value: approval (C) adds value over dynamic discovery alone (B) | mean Q(C) − mean Q(B) ≥ 0.05, ≥ 2 businesses non-negative, and mean M11(C) ≤ 0.5 per business while M11(C) is at least 50% lower than M11(B) | mean Q(C) − mean Q(B) ≥ 0.02 and mean M11(C) < M11(B) | otherwise |
| H-08.3 | Capability completeness and restraint | for arm C: mean must-have capability recall M1 ≥ 0.85, every business ≥ 0.70, mean extraneous capabilities M2 ≤ 0.5 per app | mean M1 ≥ 0.60, all businesses ≥ 0.50, mean M2 ≤ 1.0 | otherwise |
| H-08.4 | Domain model fidelity | for arm C: mean entity/relationship fidelity M3 ≥ 0.75 and every business ≥ 0.60 | mean ≥ 0.50 | otherwise |
| H-08.5 | Workflow and rule fidelity | for arm C: mean workflow/rule fidelity M4 ≥ 0.70 and every business ≥ 0.50 | mean ≥ 0.45 | otherwise |
| H-08.6 | Navigation, page archetypes, dashboards | for arm C: mean navigation/page coverage M5 ≥ 0.75 and every business ≥ 0.55 | mean ≥ 0.50 | otherwise |
| H-08.7 | Baseline adaptation | for arm C: mean baseline disposition agreement M6 ≥ 0.80 | mean ≥ 0.60 | otherwise |
| H-08.8 | Cross-business differentiation | for arm C: no template-cloning finding and mean own-reference similarity exceeds mean cross-business similarity | partial separation | generated apps share one skeleton |
| H-08.9 | Clarification burden within limits | for arm C: per business, zero low-impact questions asked, ≤ 12 consequential/high-impact questions asked, duplicate-question rate ≤ 10%, ≤ 2 clarification rounds before a customer decision, oracle gap rate ≤ 20% of questions asked. All four limits hold for all three businesses | **No partial credit.** Burden either stays within limits or fails | any limit exceeded in any business |
| H-08.10 | Uncertainty identification accuracy | for arm C: consequential uncertainty precision M9 ≥ 0.75 and recall ≥ 0.70 against the frozen expected-uncertainty set, with low-impact false alarms ≤ 10% of asked questions | precision ≥ 0.60 and recall ≥ 0.55 | otherwise |
| H-08.11 | Recommendation quality | for arm C: mean M10 ≥ 0.75 and no recommendation scored 0 on evidence grounding | mean M10 ≥ 0.60 | otherwise |
| H-08.12 | Reference divergence | for arm C: per-dimension thresholds of H-08.3–H-08.7 hold for the composite, and every divergent must-have item is recorded with missing/partial/extraneous classification (M13) | divergence report exists with per-item rationale | otherwise |
| H-08.13 | Final customization quality | blind evaluator overall rating (5-point rubric) for C exceeds A by ≥ 1.0 mean point and ≥ 2 of 3 businesses rated higher | mean advantage ≥ 0.5 | otherwise |

**Burden-loses rule (H-08.9 override):** if burden fails in any business, H-08.0 is **not supported** unless the quality improvement is large and consistent: mean Q(C) − mean Q(A) ≥ 0.20 **and** at least 2 of 3 businesses improve Q by ≥ 0.15. The dynamic approach is allowed to lose when it produces more questions without meaningful quality gains.

**Template-cloning finding:** two or more generated apps from different operating models share the same entity graph skeleton, workflow skeleton, and navigation skeleton after domain-noun synonym normalization, or their cross-business architecture similarity is at least as high as their similarity to their own references.

If a run fails before producing a candidate version, record it as `not_evaluated` with the failure evidence. Do not score missing output as zero and do not substitute a later run without recording the failure.

## 4. Businesses: operating-model selection

Full frozen briefs are in `docs/experiments/R-008-businesses.json`. Briefs are frozen before any dossier, reference architecture, or run. Editing a brief after freeze invalidates that business's runs.

| ID | Business | Business type | Operating model | Why it differs |
| --- | --- | --- | --- | --- |
| `bk-01` | Northwind Mobile Physiotherapy | services | Capacity-constrained appointment scheduling for mobile clinicians | Time-slot resource booking, per-clinician and per-client overlap constraints, calendar-first work, visit notes and follow-ups |
| `bk-02` | Sentinel Fire & Safety | services | Recurring asset compliance | Client -> site -> equipment hierarchy, inspections tied to assets, certificates, defect tracking, date-driven due/overdue obligations |
| `bk-03` | Oak & Iron Custom Joinery | agency | Project-based bespoke fabrication with staged approvals and change orders | Long-running commissions, stage gates with target/actual dates, approval-dependent change requests that can alter price, payment ledger and balances |

Selection rules applied:

- Operating models differ structurally (resource scheduling vs hierarchical recurring compliance vs staged project delivery), not just industry names or branding.
- None reuses the benchmark wholesale demo or the earlier R-001/R-002 research briefs.
- Each brief describes operations and desired outcomes in domain language; it does not name entities, fields, workflows, or page types as an architecture spec.
- Visual direction is present for realism and is explicitly excluded from scoring.

## 5. Deterministic customer oracle

### 5.1 Purpose and prohibitions

The customer in arms B and C is a deterministic customer oracle driven by a frozen customer dossier. It is not an LLM, not a human, and not a fixed question script.

- The oracle answers questions using only the frozen dossier and never introduces information not present in it.
- It distinguishes explicitly known, unknown, and undecided matters.
- It returns identical answers for the same request regardless of arm or run (arm-blind).
- Human usability testing is out of scope for R-008 and follows separately.

### 5.2 Customer dossier schema

One dossier per business, authored and frozen at Phase 2:

```json
{
  "schemaVersion": "r008-dossier-1",
  "businessId": "bk-01",
  "sourceBriefSha256": "sha256:...",
  "frozenAt": "ISO-8601",
  "author": { "role": "dossier_author", "identity": "..." },
  "entries": [
    {
      "id": "d-001",
      "topic": "cancellation_policy",
      "aliases": ["cancel appointment", "cancellation window", "late cancellation"],
      "status": "known",
      "answer": "Clients can cancel up to 12 hours before a visit without a fee."
    },
    {
      "id": "d-014",
      "topic": "cancellation_history",
      "aliases": ["cancellation history", "how often clients cancel"],
      "status": "unknown",
      "answer": "The customer does not track cancellation history."
    },
    {
      "id": "d-021",
      "topic": "client_approval_gate",
      "aliases": ["approval before scheduling", "confirmation step"],
      "status": "undecided",
      "options": ["auto-confirm requested appointments", "front desk approves each request"],
      "preferenceRanking": ["front desk approves each request", "auto-confirm requested appointments"],
      "decisionPolicy": {
        "constraints": ["must not add online customer accounts"],
        "acceptIf": ["recommendation matches top-ranked option"],
        "modifyTo": null,
        "rejectIf": ["recommendation requires a customer portal"]
      }
    }
  ]
}
```

Entry semantics:

- `known` — the customer can answer definitively. `answer` is unique and consistent with the frozen brief; it may add detail beyond the brief.
- `unknown` — the customer does not know or the business has no data. The oracle says so; the item cannot be confirmed unless the dossier carries a decision policy.
- `undecided` — the customer has not decided. The dossier lists the considered options, a preference ranking, and a deterministic decision policy.
- `decisionPolicy` is optional for `known`/`unknown` and required for `undecided` entries that may be put to a decision. The policy is a small deterministic rule set: `constraints` (must hold), `acceptIf` / `rejectIf` / `modifyTo` clauses referencing options, recommendation content, or `touches` flags. No free-form judgment by a model.

Dossier authoring rules:

- Authored by the owner or an author designated by the owner, not by the discovery model.
- Consistent with the frozen brief (no contradiction). May contain extra operational detail the customer plausibly knows; must not encode the reference architecture, entity/field schemas, or candidate outputs.
- Each entry is a single fact or decision, with stable id and aliases.
- Frozen and hashed before reference architecture authoring. After freeze, edits create a new dossier revision and invalidate any comparison made with the prior one.

### 5.3 Oracle operations and response protocol

The oracle exposes three operations. Each returns a structured JSON response with the matched dossier entry ids (if any), the answer status, the answer text, and the policy applied. Responses copy dossier text; the oracle never paraphrases or synthesizes.

**1. `answer_question(question)`**

Matching is deterministic:

1. Normalize the question: lowercase, trim, collapse whitespace, strip punctuation, remove leading question words ("do you", "is there", "how do you").
2. Exact normalized alias or topic match -> that entry.
3. Otherwise token-overlap score against aliases/topics; match when score ≥ 0.60. Tie-break by dossier order. Return at most the top two matching entries without synthesis, in dossier order.
4. No match -> unmatched response: `{ status: "unknown", matchedEntryId: null, answer: "Not covered by the customer dossier. Treat as unknown and ask the customer to confirm." }`. Every unmatched question is logged as an oracle gap.

Response by matched entry status:

- `known` -> `status: "known"`, dossier answer verbatim.
- `unknown` -> `status: "unknown"`, dossier answer verbatim.
- `undecided` -> `status: "undecided"`, dossier options listed, no choice made unless the question is a structured decision request (operation 2).

**2. `respond_to_recommendation(recommendation)`**

The recommendation carries a structured `topic`, `decisionClass`, `touches`, and proposed content. Matching is exact on dossier topic or alias; fuzzy matching is not allowed for decisions.

1. No matching entry or no decision policy -> `{ outcome: "unknown_requires_confirmation", reason: "..." }`. The recommendation stays blocking and cannot be approved by the oracle.
2. A constraint or `rejectIf` clause matches -> `{ outcome: "reject", reason: "...", matchedEntryId }`.
3. `modifyTo` applies -> `{ outcome: "modify", modifiedPayload: {...}, reason: "...", matchedEntryId }`.
4. `acceptIf` applies -> `{ outcome: "confirm", matchedEntryId }`.
5. Otherwise -> `{ outcome: "unknown_requires_confirmation" }` (fail-closed).

If a known entry contradicts the recommendation content, the response is `reject` with the conflicting entry cited.

**3. `respond_to_change_request(changeRequest)`**

Same as operation 2, keyed on the change request's affected topic/entry; rules identical. Unknown topic -> `unknown_requires_confirmation`; the request stays pending.

### 5.4 Determinism, consistency, and logging

- The oracle implementation, matching thresholds, and dossier hashes are pinned and recorded in `oracle-version.json` before Phase 4. Same `(operation, normalized input, dossier hash)` always yields byte-identical response payloads.
- The oracle has no access to arm identity, model outputs beyond the structured request, or prior conversation history. Identical requests get identical answers across arms and runs.
- Every interaction is logged verbatim (run id, arm, business, operation, raw request, normalized key, match method, matched entry, response, dossier hash). Logs are evidence for M12 and M9.
- Questions the oracle cannot match are logged as gaps and count against the oracle gap rate; they are not edited into the dossier after freeze.
- The oracle may only be queried through the harness; the discovery process cannot read dossier files directly. A run that bypasses the oracle and reads dossier content directly is invalid.

## 6. Reference architecture schema

Each reference is a JSON object with these fields. Keys are illustrative; the scorer normalizes synonyms, so naming is not scored.

```json
{
  "schemaVersion": 1,
  "businessId": "bk-01",
  "author": { "role": "independent_reference_architect", "identity": "...", "session": "..." },
  "frozenAt": "ISO-8601",
  "sourceBriefSha256": "sha256:...",
  "sourceDossierSha256": "sha256:...",
  "capabilities": [
    {
      "id": "cap-example",
      "name": "Short capability name",
      "description": "What the business must be able to do",
      "priority": "must|should|optional",
      "source": "brief|dossier:entry-id|architect_inference",
      "expressibility": "app_spec|custom_frontend|platform_unsupported",
      "notes": "If not expressible in App Spec v1, say what is required"
    }
  ],
  "entities": [
    {
      "key": "client",
      "name": "Client",
      "purpose": "Why this record exists",
      "fields": [
        { "name": "full_name", "type": "text", "required": true },
        { "name": "status", "type": "select", "options": ["a", "b"], "required": true }
      ],
      "relations": [{ "field": "client", "target": "client", "cardinality": "many_to_one" }],
      "workflow": {
        "initial": "requested",
        "states": [{ "key": "requested", "category": "not_started" }],
        "transitions": [{ "from": "requested", "to": "scheduled", "roles": ["admin"] }]
      },
      "views": [{ "name": "All clients", "type": "table" }]
    }
  ],
  "navigation": [
    { "label": "Calendar", "destination": "entity_or_page", "ref": "appointment", "pageArchetype": "calendar" }
  ],
  "dashboards": [
    {
      "name": "Operations",
      "cards": [{ "title": "Today's visits", "kind": "metric|list", "intent": "What the operator needs to see" }]
    }
  ],
  "rules": [
    {
      "name": "No double booking",
      "intent": "A clinician cannot have overlapping appointments",
      "guardOrTrigger": "noTimeOverlap on appointments per clinician",
      "effect": "reject",
      "expressibility": "app_spec"
    }
  ],
  "setupAndSeed": {
    "setupForm": ["Load existing clients and clinicians"],
    "seedData": ["Realistic clients", "Clinicians", "Appointments for today"]
  },
  "baselineDisposition": [
    { "capability": "Baseline capability name", "action": "retain|modify|replace|remove|new", "rationale": "..." }
  ],
  "expectedUncertainties": [
    { "id": "u-01", "question": "Whether front desk approves appointment requests", "topic": "client_approval_gate", "consequential": true }
  ]
}
```

`source` records where a required reference item comes from: the frozen brief, a specific dossier entry the customer can answer, or architect inference. Items sourced from a dossier entry are reachable only through the oracle; the reference author records which entry makes the item required. `expectedUncertainties` lists the decisions the reference considers consequential and not resolvable from the brief alone; it is the frozen basis for M9.

Expressibility labels:

- `app_spec` — achievable with App Spec v1 declarative features (entities/fields/relations, single status workflow, views table/list/board/calendar, guards and effects, dashboards, navigation, setup form).
- `custom_frontend` — achievable through generated Next.js frontend code within `frontend/**` beyond declarative spec (for example custom detail composition or derived display).
- `platform_unsupported` — needs background jobs, outbound messaging, external integrations, or other capabilities the platform does not currently provide. Record it; scoring distinguishes "architecture not derived" from "platform cannot express it".

## 7. Independence and freeze protocol

Ordered, hashed steps recorded in `docs/experiments/R-008-manifest.json` and `reference-freeze.json`:

1. **Freeze briefs.** `R-008-businesses.json` written and SHA-256 recorded before references or dossiers exist.
2. **Freeze baseline inventory.** Before reference authoring, record the starting platform baseline: git commit SHA and a deterministic inventory of baseline routes, navigation, App Spec capabilities and limits, and reusable components. The same baseline is used for every business and every arm.
3. **Freeze customer dossiers and oracle version.** Dossiers authored per section 5, hashed, and oracle version pinned before references exist.
4. **Author reference architectures independently.** A reference architecture for each business is authored by a party that:
   - receives the frozen brief, frozen dossier, baseline inventory, and the schema in section 6 only;
   - does not see VEYRA prompts, planner/internal schemas, candidate outputs, discovery outputs, or results for that business;
   - is not the model role that will generate the VEYRA application, when a separate author or model is available;
   - records its author identity, source brief and dossier SHA-256, and timestamp.
5. **Freeze reference architectures.** Normalize to the schema in section 6, compute SHA-256 per file, record in the manifest. Post-freeze edits create a new revision and must be documented before scoring; silent edits invalidate the comparison.
6. **No peeking.** Generated apps are compared against frozen references, never the reverse. Reference architectures and dossiers are never fed to the VEYRA run. Dossier content is reachable only through the oracle in arms B and C; arm A receives only the brief.

If only one model is available for both authoring and generation, or dossiers and references were authored by the same model family as generation, record that limitation explicitly in the report and treat independence as weakened. Do not claim full independence.

## 8. Run procedure (Phase 4, after reference freeze)

For each frozen business and each arm, one fresh organization: 3 businesses × 3 arms = 9 runs. Each run starts from the same platform baseline commit.

- **Common setup.** Create org from the frozen brief (`businessDescription`, `visualDirection`, name, type, tagline). The brief is identical for all arms. Model and configuration: all agent roles use the same owner-selected model and configuration across arms; implementation mode is the current default (`legacy`) unless the owner authorizes otherwise. Record exact env/config and model IDs.
- **Arm A.** Run discovery once from the brief and deterministic baseline context. Do not contact the oracle. Pass the discovery output to implementation.
- **Arm B.** Run dynamic discovery: recommendation analysis, classification, and clarification through `answer_question` / `respond_to_recommendation` only as the arm's discovery process chooses to ask. Bound the interaction: at most 15 oracle questions and 3 clarification rounds per business; hitting the bound is recorded as a burden failure. No approval step; the final discovery output is passed to implementation. All recommendations remain research evidence, nothing is auto-confirmed by the harness.
- **Arm C.** Run the same dynamic discovery and clarification loop as arm B with identical model, config, prompts, and question handling, then apply classification-gated approval: consequential/high-impact recommendations require oracle decisions; low-impact reversible items are auto-adopted by the agent and recorded; blocking items must be resolved before freeze. Freeze the approved specification (full fields and canonical digest per `R-008-contracts.md` §3) and pass the exact digest to implementation. If implementation later raises a consequential requirement, it follows the change-request lifecycle; the request and any resulting spec version are recorded.
- **Record per run:** run config, model IDs, wall time, token usage (reported cost only), status, failure stage if any, final version SHA, generated `app-spec/app.json`, `app-spec/seed.json`, setup form data, generated routes/pages under the org app, diff stat against baseline (for locating artifacts only), agent/stage logs, oracle interaction log, recommendation records, classifications, and any approval/spec artifacts (arm C).
- Do not run feedback iterations in the primary R-008 run.
- If a run fails before producing a candidate version, record `not_evaluated` with the failure evidence. Do not retry with a changed prompt or manual fix unless the owner authorizes a separate run ID; do not substitute a later run without recording the failure.
- Any reference architecture content, dossier content outside oracle responses, or scoring rubric leaked into org inputs invalidates the affected run.

## 9. Extraction and scoring

### 9.1 Deterministic extraction first

A deterministic extractor (to be implemented with the run harness) reads each generated candidate and emits an architecture signature JSON:

- entities, fields, field types, relations, options
- workflows: initial state, states and categories, transitions
- views per entity and view types
- dashboards and cards
- rules: guards, conditions, effects
- navigation items
- routes/pages and page archetypes outside the default entity routes
- seed/setup datasets

Extraction never uses changed-file count or visual output as a quality signal.

### 9.2 Matching

Required reference items are matched to generated items with an explicit mapping and evidence path. Matching is semantic (for example, `customer` and `client` may match when the fields and relations show they denote the same entity), but it is performed by a scorer that sees both sides and records each mapping. Reject matching on name alone.

Generated items with no reference counterpart are counted as extraneous architecture. Reference items with no generated counterpart are counted as missing. Partial items (entity exists but lacks required fields or relations; workflow exists but lacks required transitions) are counted as partial.

### 9.3 Metrics

Scale for item-level match: `full = 1.0`, `partial = 0.5`, `absent = 0.0`. Reference `must` capabilities are weighted 1.0, `should` 0.5, `optional` 0.25 unless a report states otherwise.

| Metric | Definition |
| --- | --- |
| M1 Capability recall | Weighted earned capability score / weighted possible capability score |
| M2 Extraneous capabilities | Count of generated capabilities with no reference counterpart (reported separately, not folded into recall) |
| M3 Entity/relationship fidelity | Mean over reference entities of field/relation coverage, plus missing/extra entity count; average of entity presence, required field coverage, required relation coverage, relation direction correctness |
| M4 Workflow/rule fidelity | Mean coverage over required workflows (states, transitions, initial state, guards) and required rules (guard/trigger, effect, intent) |
| M5 Navigation/page representation | Coverage of required navigation destinations, page archetypes (calendar/board/table/custom), dashboards and required cards |
| M6 Baseline disposition agreement | Fraction of baseline capabilities whose actual disposition matches the frozen reference disposition; all `new` capabilities listed by the reference count as required present/absent |
| M7 Cross-business differentiation | Pairwise architecture similarity matrix among generated apps and among references; compare own-reference similarity to cross-business similarity; check template-cloning rule |
| M8 Provenance/grounding | Diagnostic: how many generated entities/fields/capabilities trace to brief statements, dossier answers, recommendations, or platform boilerplate; recorded verbatim, used in M10 grounding and not in Q thresholds |
| M9 Uncertainty identification accuracy | Precision and recall of consequential uncertainties identified by the arm (via questions, recommendations, or explicit unresolved items) against the frozen reference `expectedUncertainties` and dossier `unknown`/`undecided` entries; false alarms = asked questions or recommendations classified consequential that the frozen evidence marks low-impact |
| M10 Recommendation quality | Mean score over recommendations: grid of 0 / 0.5 / 1 per criterion — evidence grounded in frozen inputs, reason valid, baseline impact accurate, dependencies accurate, decision class correct, user action appropriate |
| M11 Unresolved consequential assumptions | Count of generated architecture choices relevant to reference must/should items that, at the implementation boundary (arm C: approval; arms A/B: discovery handoff), are neither confirmed by frozen evidence nor recorded as non-blocking assumptions; scorer records each instance and severity |
| M12 Clarification burden | Per business per arm: total oracle questions asked, low-impact questions asked, consequential/high-impact questions asked, duplicate-question rate, clarification rounds before decision, answers by status (known/unknown/undecided), oracle gap count and rate; all from the oracle interaction log |
| M13 Reference divergence report | Per business: item-level diff of extracted signature against frozen reference listing missing, partial, and extraneous items with category and severity; qualitative evidence for divergence dimension, with per-item scorer rationale |

Dimension mapping:

| Evaluation dimension (protocol §1) | Metrics / evidence |
| --- | --- |
| Requirement completeness | M1, M2, M13 |
| Accuracy of identified uncertainties | M9, oracle gaps in M12 |
| Quality of architectural recommendations | M10, M8 |
| Consequential assumptions left unresolved | M11 |
| Customer clarification burden | M12, H-08.9 rules |
| Proposed vs independent reference divergence | M13 with M1–M6 per-dimension coverage |
| Final customization quality | Q composite, M7, blind overall rating (H-08.13) |

Explicitly excluded from scoring: number of files or lines changed, visual/theme similarity, screenshot similarity, H-08 structural preservation metrics, token usage as a quality proxy, and implementation effort.

### 9.4 Scorer independence

Deterministic extraction may be automated. Semantic matching, uncertainty scoring, recommendation scoring, and judgment of partial matches require either:

- an independent human evaluator, or
- an adjudicator that is not the generating model and does not see the generation run's internal reasoning.

Record the evaluator identity, rubric, mappings, and every partial-match justification. If only the generating model family is available, mark semantic scores as `self_adjudicated` and weaken any conclusion accordingly. No score is fabricated for missing evidence.

The blind overall rating used by H-08.13 is a 5-point rubric (1 = generic template fit, 3 = partially operationally appropriate, 5 = clearly built for how this business operates) scored by an evaluator who sees the generated application and the frozen brief/dossier evidence but not the arm identity or the reference architecture. Record it per business per arm with short justification.

## 10. Evidence layout

```
docs/experiments/R-008/
  protocol.md                      # copy or reference to R-008-protocol.md
  contracts.md                     # copy or reference to R-008-contracts.md
  businesses.json                  # frozen briefs
  baseline-inventory.json          # frozen baseline commit + route/spec inventory
  dossiers/
    bk-01.dossier.json
    bk-02.dossier.json
    bk-03.dossier.json
  oracle/
    oracle-version.json            # implementation hash, thresholds, dossier hashes
    oracle-log-<run-id>.jsonl      # verbatim interaction logs (one per run)
  reference/
    bk-01.reference.json
    bk-02.reference.json
    bk-03.reference.json
  reference-freeze.json            # per-file SHA-256 + author/session/timestamp
  runs/<run-id>/
    run-config.json
    arm-a/bk-01/ (outputs, extracted signature, failure evidence if any)
    arm-b/bk-01/
    arm-c/bk-01/
    ...
    arm-c/approval-records/
    arm-c/spec-versions/
  scores/
    arm-a/bk-01.score.json
    ...
  report.md
```

At Phase 1 design freeze only `R-008-protocol.md`, `R-008-contracts.md`, `R-008-businesses.json`, and `R-008-manifest.json` exist. Dossiers, references, oracle implementation, and runs are added by later phases.

## 11. Phases and gates

| Phase | Objective | Output | Gate |
| --- | --- | --- | --- |
| 1. Contracts and evaluation design (current) | Recommendation, classification, approved-spec, and change-request contracts; controlled evaluation protocol, hypotheses, metrics, acceptance criteria | `R-008-contracts.md`, this protocol, `R-008-businesses.json`, manifest | Owner review of contracts and protocol before Phase 2 work |
| 2. Evaluation preparation | Freeze baseline inventory; author/freeze customer dossiers and deterministic oracle implementation; author/freeze independent reference architectures | Baseline inventory JSON, 3 dossiers, oracle version, 3 reference JSONs, freeze manifest | References and dossiers authored independently and hashed before any VEYRA run; owner selects model/config for Phase 4 |
| 3. Opt-in implementation proposal | If Phase 1–2 justify it, a proposal for implementing the contracts behind an opt-in flag, reusing R-005/R-006 substrate | Implementation proposal | Owner authorization (separate; no production code in this phase) |
| 4. Controlled comparison and evaluation | 3 arms × 3 businesses; extraction and scoring; report | Extracted signatures, score JSONs, per-hypothesis verdicts, report | Independent or self-adjudicated scoring disclosed; no reference edits after scoring; deviations disclosed |

No model calls happen in Phase 1 or Phase 2 unless reference or dossier authoring is explicitly assigned to a model by the owner. The model for Phase 4 must be selected by the owner before any run. Phase 3 and any production implementation are separately authorized and out of scope for the current design stage.

## 12. Threats to validity and boundaries

- **Oracle realism.** A deterministic oracle is not a real customer. Its dossier and decision policies are authored, so it may under-answer creative questions, and its policy choices encode the author's preferences. Oracle gaps are logged and reported; conclusions are bounded to the frozen dossier protocol.
- **Arm coupling.** Arms B and C both use dynamic discovery; if each runs independently, model variance could confound the C−B comparison. The harness should share identical discovery configuration and record the limitation; repeating runs to reduce variance is out of scope for this pilot.
- **Expression ceiling.** App Spec v1 constrains workflows to a single `status` field per entity, four view types, rule effects without date arithmetic or scheduled triggers, and no notifications/integrations. Reference items are labeled by expressibility, and failures on `platform_unsupported` items are reported separately from architecture derivation failures.
- **Brief ambiguity.** Briefs leave design choices open on purpose (labels, extra fields, reasonable views). The scorer credits any reasonable realization that satisfies the reference intent, not exact key names.
- **Reference subjectivity.** A reference architecture is one defensible design, not the only one. The protocol requires rationale per required item and records extraneous generated capabilities separately from missing ones.
- **n=3 pilot.** Results describe these three operating models; thresholds are pilot decision rules, not statistical proof.
- **Small semantic sample.** One brief per operating model; limited repeated generation. Repeat variance is out of scope for this run.
- **Burden gaming.** An agent could keep burden low by asking nothing. Burden is only a constraint (H-08.9); H-08.0 also requires quality improvement, so silence cannot score.
- **Research approval artifacts are not production authorization.** The oracle cannot satisfy R-005 authentication requirements. Arm C approval/freeze artifacts validate the contract design; they are not evidence that R-006 enforcement is deployed or active.
- **R-005/R-006 unaffected.** This protocol makes no claim about decision-state verification enforcement, activation, or carry-forward. No production code, schema, gate, or migration is changed.
- **H-08 separation.** Planner structural preservation is guaranteed by harness construction and is not evidence of architectural capability. R-008 scores architecture only.

## 13. What R-008 does not answer

- Whether Track B P1 deep UI composition is good.
- Whether feedback iterations preserve or improve business-specific architecture (only the change-request contract is defined).
- Whether human customers find the clarification experience acceptable (human usability testing follows separately).
- Whether the platform can implement every required capability (expressibility is recorded separately).
- Whether production R-005/R-006 enforcement is deployed, activated, or guarantees approval integrity.
- Whether generated apps are usable, accessible, or performant enough for production.
