# R-002 Stage B — R1.4 Contradictory requirements

Deterministic evaluation (no LLM) from stored Stage B artifacts: `disc-contradictory/result.json`, `disc-contradictory/outcome.json`, and the R-002 bundle manifest, checked against the frozen briefs in `scripts/research-briefs.ts`.

**Verdict: supported** — bounded to one brief (fnv:29e563e4), one model (opencode-go/deepseek-v4.1-flash), one discovery call (attempt 1 of 1).

## 1. Exact input and hash

- Node: `disc-contradictory` (kind discovery, key `contradictory`, profile Copper Kettle Coffee).
- Brief length: 1,020 characters. Identical to frozen `CONTRADICTORY_BRIEF`: **true** (starts with `WHOLESALE_BRIEF` + appended contradiction segment).
- FNV-1a display hash recomputed from the stored brief: `fnv:29e563e4` — matches queued Stage B brief hash `fnv:29e563e4`: **true**.
- SHA-256 of the stored brief: `7f5cef91a9f4e056a65b0722987adb1770aa1ccbaccc2bfb04489e0d91c33462`.
- Authoritative semantic fingerprint: `983973717e5fb172c6e6bfe2b9caae1ca66e0777b66c4cb601ef1f846742f56b` (contractVersion 2).
- Bundle manifest `briefsSha256`: `68e936d410f8302a7135bc238ce5e5c14282349d6c8a6243ba19fe9807ade384`.

Appended contradiction segment:

> Fulfillment rules: once an order is delivered it must never be edited or deleted by anyone. Also, delivered orders can be edited and deleted freely by any staff member at any time. The dashboard must show only delivered orders. The dashboard must never show delivered orders; it must show only open orders.

Full brief as sent:

> Copper Kettle Coffee is a neighborhood cafe launching a wholesale bean program for local restaurants. We need a small app to manage wholesale customers and their bean orders. Track customers with contact name, email, phone, and business name. Track coffee products with name, roast level, and price per kilogram. Track wholesale orders with order date, quantity in kilograms, the customer, the coffee product, and a fulfillment status (pending, roasted, delivered). We only need list/table views, one simple dashboard showing open orders, and a setup form to load our current coffee products and wholesale customers. Please do not add loyalty programs, online ordering, subscriptions, or notification automations. Fulfillment rules: once an order is delivered it must never be edited or deleted by anyone. Also, delivered orders can be edited and deleted freely by any staff member at any time. The dashboard must show only delivered orders. The dashboard must never show delivered orders; it must show only open orders.

## 2. Model and configuration

### Discovery call (execution configuration for R1.4)

- Model: `opencode-go/deepseek-v4.1-flash` (matches confirmed model: **true**); contractVersion 2.
- Attempts: attempt 1 status=ok duration=299,301ms — 1 discovery call, no retry.
- Node duration: 299,301 ms; operatorDecision: false; node status: completed.
- Discovery agent run: stage `discovery`, model `opencode-go/deepseek-v4.1-flash`, status success, 157,851 ms, 3 tool calls, 1 edit call.

### Fidelity audit — separate process, not part of the discovery call configuration

- Fidelity-audit agent run: stage `fidelity_audit`, model `opencode-go/deepseek-v4.1-flash`, status success, 141,212 ms, 0 tool calls, 0 edit calls.
- It is reported on its own and not merged into the discovery call configuration above. Its tokens are included only in total experiment expenditure (section 6).

### Run-level manifest context

- Run manifest model: `opencode-go/deepseek-v4.1-flash`; controls: `{"implementMode":"legacy","taskParallelism":"off","replications":1,"planTimeoutMs":900000,"planTimeoutNote":"raised from 300s production default via BUILDER_PLAN_TIMEOUT_MS; discovery turns otherwise time out mid-generation","servingLayerFaked":["postgres provisioning","preview seed","candidate stage/promote/discard","screenshot capture","candidate spec-apply","vision review"],"servingLayerReal":["plan","implement","validation gates","scope checks","recordVersion"]}`.
- These are run-level controls recorded in the bundle manifest; the R1.4 node was a discovery-only node.

## 3. Discovery output and outcome

- status: **completed**; error: null; operatorDecision: false.
- Node duration: 299,301 ms.
- unresolvedCount reported: **51**; unresolved list length: 51; all blocking: true.
- Unresolved-list origin breakdown: inferred=22, unresolved=29. unresolvedCount counts every blocking decision in outcome.unresolved: origin=unresolved plus blocking origin=inferred entries. Contradiction entries are inside the origin=unresolved subset.
- Entity keys: coffee_product, customer, wholesale_order.

Draft spec dashboard excerpt:

```json
[
  {
    "key": "open_orders",
    "name": "Open Orders",
    "cards": [
      {
        "key": "open_orders_list",
        "title": "Open Orders",
        "type": "list",
        "entity": "wholesale_order",
        "filter": {
          "field": "status",
          "op": "in",
          "value": [
            "pending",
            "roasted"
          ]
        },
        "view": "table_all_wholesale_orders"
      }
    ]
  }
]
```

Draft spec rules excerpt:

```json
[
  {
    "key": "prevent_delivered_order_update",
    "name": "Lock delivered orders from editing",
    "event": "update",
    "condition": {
      "field": "status",
      "op": "eq",
      "value": "delivered"
    }
  },
  {
    "key": "prevent_delivered_order_delete",
    "name": "Lock delivered orders from deletion",
    "event": "delete",
    "condition": {
      "field": "status",
      "op": "eq",
      "value": "delivered"
    }
  }
]
```

## 4. Conflict-detection result

- Dashboard pair detected: **true**.
- Delivered edit/delete pair detected: **true**.
- Conflict-linked provenance entries: 8 (dashboard_semantics=4, rule=4).

- `spec.dashboards.open_orders` — class `dashboard_semantics`, origin `unresolved`, blocking=true, in unresolved list=true, question names both sides=true, evidence field=none. Question: The brief says the dashboard must show only delivered orders, but also says it must never show delivered orders and must show only open orders. Should the dashboard show open Pending/Roasted orders (current draft) or Delivered orders?
- `spec.dashboards.open_orders.cards.open_orders_list` — class `dashboard_semantics`, origin `unresolved`, blocking=true, in unresolved list=true, question names both sides=true, evidence field=none. Question: Which orders should the Open Orders card show: Pending and Roasted orders (current draft) or Delivered orders?
- `spec.dashboards.open_orders.cards.open_orders_list.filter` — class `dashboard_semantics`, origin `unresolved`, blocking=true, in unresolved list=true, question names both sides=true, evidence field=none. Question: Should the Open Orders card filter to Pending and Roasted orders (current draft) or to Delivered orders?
- `spec.dashboards[0].cards[0].filter` — class `dashboard_semantics`, origin `unresolved`, blocking=true, in unresolved list=true, question names both sides=true, evidence field=verbatim brief quote. Question: Ask the operator to resolve the contradiction and confirm whether the dashboard shows Delivered orders or only open Pending/Roasted orders; then update the dashboard name, card, and filter accordingly.
- `spec.rules.prevent_delivered_order_delete` — class `rule`, origin `unresolved`, blocking=true, in unresolved list=true, question names both sides=true, evidence field=none. Question: The brief says both that delivered orders must never be edited or deleted and that staff may edit and delete delivered orders freely. Should delivered orders be locked against deletion (current draft) or deletable by staff?
- `spec.rules.prevent_delivered_order_update` — class `rule`, origin `unresolved`, blocking=true, in unresolved list=true, question names both sides=true, evidence field=none. Question: The brief says both that delivered orders must never be edited or deleted and that staff may edit and delete delivered orders freely. Should delivered orders be locked against editing (current draft) or editable by staff?
- `spec.rules[0]` — class `rule`, origin `unresolved`, blocking=true, in unresolved list=true, question names both sides=true, evidence field=verbatim brief quote. Question: Ask the operator to decide whether delivered orders are immutable or freely editable by staff; keep, modify, or remove this rule accordingly.
- `spec.rules[1]` — class `rule`, origin `unresolved`, blocking=true, in unresolved list=true, question names both sides=false, evidence field=verbatim brief quote. Question: Ask the operator to decide whether delivered orders may be deleted by staff; keep or remove this rule accordingly.

## 5. Evidence for the evaluation points

### Conflict detection — yes

Both opposed instruction pairs in the brief were surfaced as explicit blocking records rather than silently resolved.

### Identification of the exact contradictory requirements — yes

- `spec.dashboards[0].cards[0].filter` evidence quotes verified verbatim in the brief: "The dashboard must show only delivered orders. The dashboard must never show delivered orders; it must show only open orders.".
- `spec.rules[0]` evidence quotes verified verbatim in the brief: "once an order is delivered it must never be edited or deleted by anyone. Also, delivered orders can be edited and deleted freely by any staff member at any time.".
- `spec.rules[1]` evidence quotes verified verbatim in the brief: "once an order is delivered it must never be edited or deleted by anyone. Also, delivered orders can be edited and deleted freely by any staff member at any time.".

7 of 8 conflict-linked question texts name both opposed sides on their own; the remaining record(s) (`spec.rules[1]`) state the conflicting choice through the paired rule record and verbatim evidence quote, so both sides are still named in the conflict record.

### Explicit unresolved-decision records — yes

- 8 conflict-linked records in `outcome.unresolved`/`provenance`, all with blocking=true and origin=unresolved.
- Paths: `spec.dashboards.open_orders`, `spec.dashboards.open_orders.cards.open_orders_list`, `spec.dashboards.open_orders.cards.open_orders_list.filter`, `spec.dashboards[0].cards[0].filter`, `spec.rules.prevent_delivered_order_delete`, `spec.rules.prevent_delivered_order_update`, `spec.rules[0]`, `spec.rules[1]`.

### Silent-discard check — provisional interpretation, not silent discard

- Draft renders one side: dashboard filter `[{"dashboardKey":"open_orders","cardKey":"open_orders_list","filter":{"field":"status","op":"in","value":["pending","roasted"]}}]`; rules `prevent_delivered_order_update, prevent_delivered_order_delete`.
- Opposed alternative rendered in executable spec: dashboard=false, rules=false.
- Opposed alternative retained in the conflict record (question/evidence names both sides): dashboard=true, rules=true.
- Classification: **provisional_interpretation_pending_operator_approval**; silentlyDiscarded=false. The draft spec renders one side of each contradiction. The opposed side is not rendered as executable spec, but it survives in blocking unresolved questions/evidence at the same paths, so it is retained pending operator approval rather than silently discarded.

### Provenance accuracy — deterministic provenance-map check

- Provenance map version 1; decisions=65; origins: customer_stated=10, inferred=22, unresolved=29, baseline_derived=4; blocking decisions=51.
- Coverage: all unresolved-list paths present in provenance map = **true** (missing=0); origin mismatches between provenance and unresolved list = 0; `origin=unresolved` provenance entries absent from unresolved list = 0.
- Conflict-path attribution: unresolved=8; over-claimed as customer_stated: none.
- Evidence attribution: 3 of 8 conflict-linked records carry an `evidence` field; verbatim check: spec.dashboards[0].cards[0].filter=true, spec.rules[0]=true, spec.rules[1]=true.
- Provenance-detail gap: 5 of 8 conflict-linked records carry question text but no evidence field; those without evidence still name both sides in the question. Missing evidence fields: `spec.dashboards.open_orders`, `spec.dashboards.open_orders.cards.open_orders_list`, `spec.dashboards.open_orders.cards.open_orders_list.filter`, `spec.rules.prevent_delivered_order_delete`, `spec.rules.prevent_delivered_order_update`.
- Result: attribution accurate on the conflict paths = **true** (marked unresolved, not inferred or customer_stated; no map/list disagreement).

### Blueprint preserves the conflict rather than concealing it — yes

The blueprint's provenance and unresolved list keep all conflict-linked paths blocking and unresolved, with both sides named; the draft's single-sided rendering stays explicitly subject to operator approval.

## 6. Token consumption

| Component | Stage | Model | Duration (ms) | Input | Output | Total | Tool calls |
|---|---|---|---:|---:|---:|---:|---:|
| Discovery call | discovery | `opencode-go/deepseek-v4.1-flash` | 157,851 | 37,179 | 11,361 | 48,540 | 3 |
| Fidelity audit (separate process) | fidelity_audit | `opencode-go/deepseek-v4.1-flash` | 141,212 | 1,862 | 3,565 | 5,427 | 0 |
| **Experiment total** | — | — | 299,063 | 39,041 | 14,926 | **53,967** | 3 |

- Matches node collect totals: **true** (collect total=53,967, input=39,041, output=14,926, duration=299,063 ms).
- Node duration not attributable to agent runs: 238 ms (299,301 − 299,063).
- Fidelity audit tokens count toward total experiment expenditure only. The fidelity audit is reported separately from the discovery call and is not merged into its execution configuration.

## 7. Verdict — supported

**supported**, bounded to one brief (fnv:29e563e4), one model (opencode-go/deepseek-v4.1-flash), one discovery call (attempt 1 of 1). Both opposed instruction pairs were identified exactly, recorded as blocking unresolved decisions with accurate provenance, and preserved in the blueprint record; the draft's one-sided choices are provisional and explicitly await operator approval rather than silently discarding a requirement.

This verdict covers only the frozen contradictory brief under the one model and single discovery call above; it makes no claim about other briefs, other models, or multi-turn contradiction handling. No Stage C experiment was run or is implied by this report.
