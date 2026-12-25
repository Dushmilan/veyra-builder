# R-007 — Business-Specific Application Architecture (protocol)

**Research ID:** R-007
**Track:** Track B (business-specific application generation)
**Status:** design / protocol frozen with business briefs; reference architectures not yet authored
**Date:** 2026-12-26
**Frozen briefs:** `docs/experiments/R-007-businesses.json`
**Manifest:** `docs/experiments/R-007-manifest.json`

## 1. Research question

Given only a customer brief and the platform baseline, can VEYRA derive an application architecture that fits the customer's operating model?

R-007 measures whether the generated application's **structure** — capabilities, domain entities and relationships, workflows, navigation, page archetypes, dashboards, rules, and baseline adaptation — matches an independently authored reference architecture for that business.

R-007 is not a UI styling study, not a baseline-transformation score, and not a planner-contract stability measurement. H-08 structural preservation, changed-file counts, line counts, visual similarity, and theme choices are excluded from R-007 quality scoring.

### Sub-questions

| ID | Question |
| --- | --- |
| RQ-1 | Can VEYRA identify the capabilities the brief requires, without inventing unrelated capabilities? |
| RQ-2 | Can it model the domain entities, fields, and relationships implied by the operating model? |
| RQ-3 | Can it derive workflows, states, transitions, and guard/automation rules? |
| RQ-4 | Does its navigation, page archetypes, and dashboard structure fit how the business actually operates? |
| RQ-5 | Does it adapt the platform baseline appropriately (retain, modify, replace, remove) rather than cloning one template? |
| RQ-6 | Do generated architectures differ across businesses with different operating models, beyond names and branding? |

Do not investigate UI customization (Track B P1) or feedback-driven customization in this run. Primary scope is initial generation from a brief. Feedback iterations are a separate follow-up.

## 2. Hypotheses and decision rules

Pre-registered for this batch of three businesses. n=3 is a pilot, not a statistical claim.

| ID | Hypothesis | Supported | Partially supported | Not supported |
| --- | --- | --- | --- | --- |
| H-07.1 | Capability derivation | mean must-have capability recall >= 0.85 and every business >= 0.70, and mean extraneous capabilities <= 0.5 per app | mean >= 0.60 or all businesses >= 0.50 | otherwise |
| H-07.2 | Domain model fidelity | mean entity/relationship fidelity >= 0.75 and every business >= 0.60 | mean >= 0.50 | otherwise |
| H-07.3 | Workflow and rule fidelity | mean workflow/rule fidelity >= 0.70 and every business >= 0.50 | mean >= 0.45 | otherwise |
| H-07.4 | Navigation, page archetypes, dashboards | mean navigation/page coverage >= 0.75 and every business >= 0.55 | mean >= 0.50 | otherwise |
| H-07.5 | Baseline adaptation | mean baseline disposition agreement >= 0.80 | mean >= 0.60 | otherwise |
| H-07.6 | Cross-business structural differentiation | no template-cloning finding across the three generated apps, and mean structural similarity to their own reference architectures exceeds mean cross-business similarity | partial separation | generated apps share one skeleton |

Template-cloning finding: two or more generated apps from different operating models share the same entity graph skeleton, workflow skeleton, and navigation skeleton after domain-noun synonym normalization, or their cross-business architecture similarity is at least as high as their similarity to their own references.

If a run fails before producing a candidate version, record it as `not_evaluated` with the failure evidence. Do not score missing output as zero and do not substitute a later run without recording the failure.

## 3. Businesses: operating-model selection

Full frozen briefs are in `docs/experiments/R-007-businesses.json`. Briefs are frozen before any reference architecture is written and before VEYRA sees them. Editing a brief after freeze invalidates that business's run.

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

## 4. Independence and freeze protocol

1. **Freeze briefs.** `R-007-businesses.json` is written and SHA-256 recorded in `R-007-manifest.json` before reference architectures exist.
2. **Freeze baseline inventory.** Before reference authoring, record the starting platform baseline: git commit SHA and a deterministic inventory of baseline routes, navigation, App Spec capabilities, and reusable components. The same baseline is used for every business and every run.
3. **Author reference architectures independently.** A reference architecture for each business is authored by a party that:
   - receives only the frozen brief, the baseline inventory, and the reference schema in this document;
   - does not see VEYRA prompts, planner/internal schemas, candidate outputs, or benchmark results for that business;
   - is not the model role that will generate the VEYRA application, when a separate author or model is available;
   - records its author identity, source brief SHA-256, and timestamp.
4. **Freeze reference architectures.** Normalize to the schema in section 5, compute SHA-256 per file, record in the manifest. Post-freeze edits create a new revision and must be documented before scoring; silent edits invalidate the comparison.
5. **No peeking.** Generated apps are compared against frozen references, never the reverse. Reference architectures are never fed to the VEYRA run.

If only one model is available for both authoring and generation, record that limitation explicitly in the report and treat independence as weakened. Do not claim full independence.

## 5. Reference architecture schema

Each reference is a JSON object with these fields. Keys are illustrative; the scorer normalizes synonyms, so naming is not scored.

```json
{
  "schemaVersion": 1,
  "businessId": "bk-01",
  "author": { "role": "independent_reference_architect", "identity": "...", "session": "..." },
  "frozenAt": "ISO-8601",
  "sourceBriefSha256": "sha256:...",
  "capabilities": [
    {
      "id": "cap-example",
      "name": "Short capability name",
      "description": "What the business must be able to do",
      "priority": "must|should|optional",
      "statedInBrief": true,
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
  ]
}
```

Expressibility labels:

- `app_spec` — achievable with App Spec v1 declarative features (entities/fields/relations, single status workflow, views table/list/board/calendar, guards and effects, dashboards, navigation, setup form).
- `custom_frontend` — achievable through generated Next.js frontend code within `frontend/**` beyond declarative spec (for example custom detail composition or derived display).
- `platform_unsupported` — needs background jobs, outbound messaging, external integrations, or other capabilities the platform does not currently provide. Record it; scoring distinguishes "architecture not derived" from "platform cannot express it".

## 6. Run procedure (after reference freeze)

For each frozen business, one fresh organization:

- Create org from the frozen brief (`businessDescription`, `visualDirection`, name, type, tagline). Use the same platform baseline commit for all three.
- Model and configuration: all agent roles use the same owner-selected model and configuration; implementation mode is the current default (`legacy`) unless the owner authorizes otherwise. Record exact env/config and model IDs.
- Run generation once per business. Do not feed reference architecture content into the org or prompts.
- Record: run config, model IDs, wall time, token usage, status, failure stage if any, final version SHA, generated `app-spec/app.json`, `app-spec/seed.json`, setup form data, generated routes/pages under the org app, diff stat against baseline (for locating artifacts only), and agent/stage logs.
- Do not run feedback iterations in the primary R-07 run.
- If generation fails, preserve the failure artifact and move to the next business. Do not retry with a changed prompt or manual fix unless the owner authorizes a separate run ID.

## 7. Extraction and scoring

### 7.1 Deterministic extraction first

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

### 7.2 Matching

Required reference items are matched to generated items with an explicit mapping and evidence path. Matching is semantic (for example, `customer` and `client` may match when the fields and relations show they denote the same entity), but it is performed by a scorer that sees both sides and records each mapping. Reject matching on name alone.

Generated items with no reference counterpart are counted as extraneous architecture. Reference items with no generated counterpart are counted as missing. Partial items (entity exists but lacks required fields or relations; workflow exists but lacks required transitions) are counted as partial.

### 7.3 Metrics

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
| M8 Provenance/grounding | Optional diagnostic: how many generated entities/fields/capabilities trace to brief statements versus invented or platform boilerplate; recorded verbatim, not used in H-07.1..H-07.6 pass thresholds |

Explicitly excluded from scoring: number of files or lines changed, visual/theme similarity, screenshot similarity, H-08 structural preservation metrics, token usage as a quality proxy, and implementation effort.

### 7.4 Scorer independence

Deterministic extraction may be automated. Semantic matching and judgment of partial matches require either:

- an independent human evaluator, or
- an adjudicator that is not the generating model and does not see the generation run's internal reasoning.

Record the evaluator identity, rubric, mappings, and every partial-match justification. If only the generating model family is available, mark semantic scores as `self_adjudicated` and weaken any conclusion accordingly. No score is fabricated for missing evidence.

## 8. Evidence layout

```
docs/experiments/R-007/
  protocol.md                      # this file (copy or reference to R-007-protocol.md)
  businesses.json                  # frozen briefs
  baseline-inventory.json          # frozen baseline commit + route/spec inventory
  reference/
    bk-01.reference.json
    bk-02.reference.json
    bk-03.reference.json
  reference-freeze.json            # per-file SHA-256 + author/session/timestamp
  runs/<run-id>/
    run-config.json
    bk-01/ (outputs, extracted signature, failure evidence if any)
    bk-02/
    bk-03/
  scores/
    bk-01.score.json
    bk-02.score.json
    bk-03.score.json
  report.md
```

At design freeze only `R-007-protocol.md`, `R-007-businesses.json`, and `R-007-manifest.json` exist. Reference files and runs are added by later stages.

## 9. Stages and gates

| Stage | Output | Gate |
| --- | --- | --- |
| 0. Protocol and briefs (done) | Frozen protocol, briefs, manifest | Owner review of protocol/briefs |
| 1. Baseline inventory and reference architectures | Baseline inventory JSON, three reference JSONs, freeze manifest | References authored independently and hashed before any VEYRA run |
| 2. VEYRA generation runs | One run per business with full evidence | Owner selects model/run config; no reference leakage |
| 3. Extraction and scoring | Extracted signatures, score JSONs per business | Independent or self-adjudicated scoring disclosed |
| 4. Report | R-007 report with per-hypothesis verdict | No reference edits after scoring; deviations disclosed |

No model calls happen in Stage 0 or Stage 1 unless reference authoring is explicitly assigned to a model by the owner. The model for Stage 2 must be selected by the owner before any run.

## 10. Threats to validity and boundaries

- **Expression ceiling.** App Spec v1 constrains workflows to a single `status` field per entity, four view types, rule effects without date arithmetic or scheduled triggers, and no notifications/integrations. Reference items are labeled by expressibility, and failures on `platform_unsupported` items are reported separately from architecture derivation failures.
- **Brief ambiguity.** Briefs leave design choices open on purpose (labels, extra fields, reasonable views). The scorer credits any reasonable realization that satisfies the reference intent, not exact key names.
- **Reference subjectivity.** A reference architecture is one defensible design, not the only one. The protocol requires rationale per required item and records extraneous generated capabilities separately from missing ones.
- **n=3 pilot.** Results describe these three operating models; thresholds are pilot decision rules, not statistical proof.
- **Small semantic sample.** One brief per operating model; no repeated generation. Repeat variance is out of scope for this run.
- **R-005/R-006 unaffected.** This protocol makes no claim about decision-state verification, enforcement activation, or carry-forward. No production code, schema, gate, or migration is changed.
- **H-08 separation.** Planner structural preservation is guaranteed by harness construction and is not evidence of architectural capability. R-007 scores architecture only.

## 11. What R-007 does not answer

- Whether Track B P1 deep UI composition is good.
- Whether feedback iterations preserve or improve business-specific architecture.
- Whether the platform can implement every required capability (expressibility is recorded separately).
- Whether generated apps are usable, accessible, or performant enough for production.
