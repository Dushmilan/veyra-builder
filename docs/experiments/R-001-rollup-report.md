# VEYRA Builder research programme — run R-001

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Implement mode: legacy control arm (fixed). See manifest.json for full controls and the serving-layer fake disclosure.

Verdicts: 1 supported, 2 rejected, 44 not evaluated, 1 inconclusive, 48 total.

| Experiment | Title | Verdict |
| --- | --- | --- |
| R1.1 | Repeated discovery | rejected |
| R1.2 | Ambiguity sensitivity | supported |
| R1.3 | Requirement complexity | not_evaluated |
| R1.4 | Contradictory requirements | not_evaluated |
| R1.5 | Requirement provenance | rejected |
| R1.6 | Specification perturbation | not_evaluated |
| R2.1 | Repository context | not_evaluated |
| R2.2 | Component discovery | not_evaluated |
| R2.3 | Dependency comprehension | not_evaluated |
| R2.4 | Existing behaviour preservation | not_evaluated |
| R2.5 | Architecture modification | not_evaluated |
| R3.1 | Domain generation | not_evaluated |
| R3.2 | Entity integrity | not_evaluated |
| R3.3 | Workflow integrity | not_evaluated |
| R3.4 | Dashboard semantics | not_evaluated |
| R3.5 | Cross-feature consistency | not_evaluated |
| R3.6 | Baseline preservation | not_evaluated |
| R3.7 | Generated code maintainability | not_evaluated |
| R4.1 | Shell flexibility | not_evaluated |
| R4.2 | Navigation generation | not_evaluated |
| R4.3 | Dashboard intelligence | not_evaluated |
| R4.4 | Page archetypes | not_evaluated |
| R4.5 | Cross-entity experiences | not_evaluated |
| R4.6 | Layout composition | not_evaluated |
| R4.7 | Interaction diversity | not_evaluated |
| R4.8 | Responsive experience | not_evaluated |
| R4.9 | Visual consistency | not_evaluated |
| R4.10 | Structural customization | not_evaluated |
| R5.1 | Simple additive change | not_evaluated |
| R5.2 | Existing component modification | not_evaluated |
| R5.3 | Cross-entity change | not_evaluated |
| R5.4 | Workflow modification | not_evaluated |
| R5.5 | Structural UI change | not_evaluated |
| R5.6 | Contradictory feedback | not_evaluated |
| R5.7 | Multi-turn customization | not_evaluated |
| R5.8 | Reversal | not_evaluated |
| R6.1 | Domain generalization | not_evaluated |
| R6.2 | Complexity scaling | not_evaluated |
| R6.3 | Unfamiliar domain | not_evaluated |
| R6.4 | Repeated generation | not_evaluated |
| R6.5 | Long customization sequences | not_evaluated |
| R6.6 | Recovery correctness | not_evaluated |
| R6.7 | Model sensitivity | inconclusive |
| R6.8 | Requirement distribution shift | not_evaluated |
| FP-relation | Wrong entity relationship | not_evaluated |
| FP-transition | Missing workflow transition | not_evaluated |
| FP-dashboard | Incorrect dashboard definition | not_evaluated |
| FP | Failure propagation summary | not_evaluated |

## Overarching questions

Q1 (understand the business, generate the correct application): track-1/3 verdicts rejected, supported, not_evaluated, not_evaluated, not_evaluated, not_evaluated.
Q2 (genuinely business-designed experience): R4.10=not_evaluated, R4.1=not_evaluated, R4.7=not_evaluated (structural proxies; human usability pending manual scoring).

## Per-experiment conclusions

### Track 1 — reasoning

- **R1.1 Repeated discovery** (rejected): Discovery repeats diverged (or did not complete): the same brief does not yield a stable specification.
- **R1.2 Ambiguity sensitivity** (supported): Ambiguous brief triggers materially more unresolved decisions than the explicit brief: uncertainty is surfaced, not papered over.
- **R1.3 Requirement complexity** (not_evaluated): Not evaluated: required evidence was not produced.
- **R1.4 Contradictory requirements** (not_evaluated): Not evaluated: required evidence was not produced.
- **R1.5 Requirement provenance** (rejected): A material share of customer-stated claims lack exact brief evidence: provenance overclaims.
- **R1.6 Specification perturbation** (not_evaluated): Not evaluated: perturbation comparison could not be computed from stored specs.
### Track 2 — baseline comprehension

- **R2.1 Repository context** (not_evaluated): Not evaluated: no planner artifacts from generate nodes were available.
- **R2.2 Component discovery** (not_evaluated): Not evaluated: required evidence was not produced.
- **R2.3 Dependency comprehension** (not_evaluated): Not evaluated: required evidence was not produced.
- **R2.4 Existing behaviour preservation** (not_evaluated): Not evaluated: chain/base specs unavailable.
- **R2.5 Architecture modification** (not_evaluated): Not evaluated: required evidence was not produced.
### Track 3 — business correctness

- **R3.1 Domain generation** (not_evaluated): Not evaluated: required evidence was not produced.
- **R3.2 Entity integrity** (not_evaluated): Not evaluated: required evidence was not produced.
- **R3.3 Workflow integrity** (not_evaluated): Not evaluated: required evidence was not produced.
- **R3.4 Dashboard semantics** (not_evaluated): Not evaluated: required evidence was not produced.
- **R3.5 Cross-feature consistency** (not_evaluated): Not evaluated: required evidence was not produced.
- **R3.6 Baseline preservation** (not_evaluated): Not evaluated: required evidence was not produced.
- **R3.7 Generated code maintainability** (not_evaluated): Not evaluated: required evidence was not produced.
### Track 4 — workspace experience

- **R4.1 Shell flexibility** (not_evaluated): Not evaluated: required evidence was not produced.
- **R4.2 Navigation generation** (not_evaluated): Not evaluated: required evidence was not produced.
- **R4.3 Dashboard intelligence** (not_evaluated): Not evaluated: required evidence was not produced.
- **R4.4 Page archetypes** (not_evaluated): Not evaluated: required evidence was not produced.
- **R4.5 Cross-entity experiences** (not_evaluated): Not evaluated: required evidence was not produced.
- **R4.6 Layout composition** (not_evaluated): Not evaluated: required evidence was not produced.
- **R4.7 Interaction diversity** (not_evaluated): Not evaluated: required evidence was not produced.
- **R4.8 Responsive experience** (not_evaluated): Not evaluated: no generated applications were available.
- **R4.9 Visual consistency** (not_evaluated): Not evaluated: required evidence was not produced.
- **R4.10 Structural customization** (not_evaluated): Not evaluated: required evidence was not produced.
### Track 5 — application evolution

- **R5.1 Simple additive change** (not_evaluated): Not evaluated: step did not execute or produced no stored evidence.
- **R5.2 Existing component modification** (not_evaluated): Not evaluated: step did not execute or produced no stored evidence.
- **R5.3 Cross-entity change** (not_evaluated): Not evaluated: step did not execute or produced no stored evidence.
- **R5.4 Workflow modification** (not_evaluated): Not evaluated: step did not execute or produced no stored evidence.
- **R5.5 Structural UI change** (not_evaluated): Not evaluated: step did not execute or produced no stored evidence.
- **R5.6 Contradictory feedback** (not_evaluated): Not evaluated: step did not execute.
- **R5.7 Multi-turn customization** (not_evaluated): Not evaluated: required evidence was not produced.
- **R5.8 Reversal** (not_evaluated): Not evaluated: step did not execute or produced no stored evidence.
### Track 6 — generalization & reliability

- **R6.1 Domain generalization** (not_evaluated): Not evaluated: required evidence was not produced.
- **R6.2 Complexity scaling** (not_evaluated): Not evaluated: required evidence was not produced.
- **R6.3 Unfamiliar domain** (not_evaluated): Not evaluated: required evidence was not produced.
- **R6.4 Repeated generation** (not_evaluated): Not evaluated: repeated full generation was not executed. Discovery-level divergence is reported under R1.1.
- **R6.5 Long customization sequences** (not_evaluated): Not evaluated: required evidence was not produced.
- **R6.6 Recovery correctness** (not_evaluated): Not evaluated: required evidence was not produced.
- **R6.7 Model sensitivity** (inconclusive): Only DeepSeek v4.1-flash was executed (explicit run configuration). Model sensitivity is untested in R-001 and needs a second-model block.
- **R6.8 Requirement distribution shift** (not_evaluated): Not evaluated: required evidence was not produced.
### Cross-cutting — failure propagation

- **FP-relation Wrong entity relationship** (not_evaluated): Not evaluated: fault node produced no final spec to inspect.
- **FP-transition Missing workflow transition** (not_evaluated): Not evaluated: fault node produced no final spec to inspect.
- **FP-dashboard Incorrect dashboard definition** (not_evaluated): Not evaluated: fault node produced no final spec to inspect.
- **FP Failure propagation summary** (not_evaluated): Not evaluated: no fault node produced evidence.

## Limitations (binding on every claim above)

- Missing evidence is reported as `not_evaluated`, never as a negative finding.
- Serving layer faked (Postgres provisioning, preview seed, candidate stage/promote, screenshot capture, candidate spec-apply, vision review); plan/implement/gates/recordVersion real. Capture-target resolution and review verdicts therefore do not measure the real serving stack.
- Implement mode fixed to the legacy control arm; task-decomposition/parallel behaviour (B-001) is not re-measured here.
- One replication per scenario (discovery repeats excepted). Reliability-rate claims need more repetitions.
- No human usability scores were collected; Track 4 experience metrics are structural/static proxies plus blinded manual packets awaiting scoring.
- Model sensitivity (R6.7) and the summary/context comparison arms (R2.1) require production hooks that do not exist; reported inconclusive with available descriptive metrics.

Evidence bundle: this directory's `../experiments/<id>/result.json` per experiment, `../scenarios/<node>/` raw node artifacts, `../manual/packets/` blinded scoring packets.
