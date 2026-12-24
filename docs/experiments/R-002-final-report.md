# R-002 final evaluation (deterministic, no LLM)

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Missing evidence is `not_evaluated`, never a negative finding.

Scope: only R1.4, R2.3 (offline refresh), R3.3, R4.10, R5.5, on corrected R-001/B-001 evidence. No broad rerun; R1.1 remains rejected at n=3 with no new calls.

## R1.4 Contradictory requirements — supported

Both opposed instruction pairs were surfaced as blocking unresolved decisions naming the contradiction. The draft picks a side (open-orders dashboard; delivered locked) but asks the operator to decide, so resolution is not silent.

- attempts: [{"attempt":1,"status":"ok","durationMs":299301}]; unresolved: 51.
- conflict-linked question paths: ["spec.dashboards.open_orders","spec.dashboards.open_orders.cards.open_orders_list","spec.dashboards.open_orders.cards.open_orders_list.filter","spec.dashboards[0].cards[0].filter","spec.rules.prevent_delivered_order_delete","spec.rules.prevent_delivered_order_update","spec.rules[0]"].

## R2.3 Planner dependency accounting — offline refresh

- Stage A verdict stands; no Stage B plan-only call was spent.
- pet planPresent=false; retail planPresent=false. Plan artifacts from Stage C generations are reported verbatim for offline dependency review; no additional plan-only call was spent.

## R3.3 Workflow integrity — not_evaluated

Not evaluated: no pet/retail specs stored.


## R4.10 Structural customization — not_evaluated (generated-structure level only)

Not evaluated: pet/retail generated specs are unavailable because both Stage C discovery nodes failed blueprint validation (groupBy on a relation field) and generation nodes never started. This is missing evidence, not a negative finding on structural customization. Business suitability remains pending human evaluation.

- signatures: not_evaluated (no generated specs).
- discovery-level structures: disc-pet status=failed; disc-retail status=failed.
- stage C failures: disc-pet error=discovery agent returned an invalid blueprint: invalid blueprint contract: invalid blueprint: blueprint.spec.entities[0].views[0].groupBy: groupBy field "groomer" must be a workflow/select field; disc-retail error=discovery agent returned an invalid blueprint: invalid blueprint contract: invalid blueprint: blueprint.spec.entities[0].views[0].groupBy: groupBy field "store" must be a workflow/select field.
- gen-pet/gen-retail: [research] failed: Error: missing discovery outcome for pet at /root/veyra-builder-bench/data/research/R-002/disc-pet/outcome.json / [research] failed: Error: missing discovery outcome for retail at /root/veyra-builder-bench/data/research/R-002/disc-retail/outcome.json (no generation model calls spent).
- business suitability: pending independent human evaluation (not_evaluated).

## R5.5 Structural UI change — rejected

No structural board change was realised in final spec or diff (HEAD unchanged at baseline; order view types after: ["table"]). The single valid feedback step failed at requirement enrichment before plan/implement/gates: requirement enrichment failed: enrichment response failed schema validation: requirement.scope.pages[0] must be an object. This rejects the end-to-end single-step outcome as run; it does not test whether the planner/implementer could build a board if enrichment succeeded.

- iterationStatus=failed; error=requirement enrichment failed: enrichment response failed schema validation: requirement.scope.pages[0] must be an object; headSha=4a94171c15daf86789dd72924afd2a4273377561; baselineHead=4a94171c15daf86789dd72924afd2a4273377561; changedPaths=[].
- modelEnv={"planner":"opencode-go/deepseek-v4.1-flash","agent":"opencode-go/deepseek-v4.1-flash","review":"opencode-go/deepseek-v4.1-flash"}; stages=0; agentRuns=0.
- orderViewTypesAfter=["table"]; boardInSpec=false; boardInDiff=false; gatesOk=null.
- valid enrichment call: model=opencode-go/deepseek-v4.1-flash; status=success; durationMs=144945; usage={"input":1283,"output":1845,"total":3128}; error=none.
- void attempt 1 (harness misconfiguration): status=failed; error=requirement enrichment failed: evidence is not grounded in the collected context: "business.businessDescription"; headSha=4a94171c15daf86789dd72924afd2a4273377561. VOID: launcher omitted role model env, so enrichment ran default glm-5.3 instead of the confirmed DeepSeek model; no plan/implement/gates ran.
- void attempt 1 enrichment call: model=opencode-go/glm-5.3; status=success; durationMs=117301; usage={"input":4570,"output":1712,"total":6282}.

## Human evaluation

- Status: pending availability. No scores are fabricated; blinded packets are built only from actual generated applications (none were generated in Stage C).
