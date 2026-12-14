# VEYRA Builder — Supervisor-Controlled Multi-Agent Pipeline (Design)

Approved 2026-12-14. Implements the multi-agent architecture in the
VEYRA Builder PRD (GLM plans, Muse Ember builds, DeepSeek reviews)
as an extension of the working alpha loop in this repo — not a rebuild.

## Intent

Today one Muse turn analyzes, plans, and implements in a single
prompt. The PRD splits those responsibilities across three roles under
an orchestrator that owns scope, sequencing, gates, correction limits,
escalation, and visibility. Humans still own release.

## Decisions (locked)

1. **Extend the alpha.** Reuse provisioning, clean-checkout validation,
   diff guard, atomic publish, feedback inbox, iteration batching,
   versions/revert, approval/release/rollback, and the token ledger.
2. **Stage-per-process.** Each role is its own sandboxed
   `opencode run` with its own model and tool profile. The orchestrator
   persists and validates a JSON artifact between stages. (A single
   session with subagents was rejected: sequencing and permissions
   would move inside the model's loop, unverifiable by the
   orchestrator.)
3. **Review before publishing.** The customer preview hostname must
   never serve an unreviewed candidate. The candidate answers on the
   real preview host through the proxy only when the request carries
   its per-version review-token header (`x-veyra-candidate`).
   Playwright sends it via `extraHTTPHeaders`, so screenshots exercise
   the real proxy/host/cookie path. On pass, the token is cleared and
   the existing active-version flip promotes it — no rebuild, no
   restart. Fallback if the header interferes: review at the
   candidate's direct web port.
4. **Single writer.** Only the implement stage gets a writable
   worktree and a database URL. Plan/review get the worktree bound
   read-only (`--ro-bind` in bwrap), no `DATABASE_URL`, no
   commit-on-behalf; the orchestrator asserts HEAD is unchanged after
   them. Review additionally gets a rw-bound per-run directory holding
   copies of the screenshots it received.
5. **Scope is a gate, not guidance.** The planner's `allowed_paths` /
   `exclusions` are clamped frontend-only at plan time *and* enforced
   against the implement commit's diff in a new gate. A violation is a
   correction.
6. **Two corrections, then escalate.** Attempt 0 is the original
   implementation; attempts 1–2 are corrections (failed gates or
   blocking review defects). After the 2nd correction still fails: the
   candidate is discarded, the previously active preview keeps
   serving, the iteration status becomes `escalated`, linked feedback
   settles to `needs-clarification` carrying the defect summary, and
   the operator may retry (reopens those items) or promote past
   blocking *visual* defects with a recorded reason. Humans cannot
   override protected-path, secret-scan, migration-safety, scope,
   type, test, or build failures.
7. **Resume is explicit.** A crashed/budget-killed stage leaves its
   iteration `paused`. The operator clicks Resume; only the failed
   stage reruns. Worker boot never silently spends tokens.
8. **First build uses the same pipeline.** Onboarding generation
   creates a `customization_iterations` row with no feedback items, so
   plan/review/corrections/resume/escalation apply to v1 too.

## Pipeline

`plan → implement → gates → stage → capture → review → promote`

| Stage | Actor | Sandbox | Artifact |
| --- | --- | --- | --- |
| plan | GLM-5.3 (`BUILDER_PLANNER_MODEL`) | read-only worktree, no DB URL | task contract JSON |
| implement | Muse Ember (`BUILDER_AGENT_MODEL`) | rw worktree, app-role DB URL (existing) | commit; prompt is built from the contract (+ defect list / gate output on corrections) |
| gates | existing `validateCommit` + diff guard + new scope gate | Builder clean checkout (existing) | `ValidationResult` |
| stage | `stageCandidate` (split of `publishVersion`) | — | candidate version row (`state='candidate'`, review token), release dir, running procs on allocated ports; no flip |
| capture | Playwright worker | browser on host | candidate PNGs; reference = PNGs from last promoted version |
| review | DeepSeek V4.1 Flash (`BUILDER_REVIEW_MODEL`), read-only | ro worktree, rw screenshot dir | defect report JSON |
| promote | `promoteCandidate` (existing flip) | — | token cleared, `is_active` flips, capture set becomes next reference |

Failed correction attempts: the previous candidate version row is
marked `discarded` (one version row per *gated* attempt; gate-failed
commits get no version row, as today).

### Capture targets

Default set at desktop 1440×900 and mobile 390×844, derived from
seeded ids: org dashboard, my-tasks, reports, first list, settings.
A non-empty contract `affected_pages` **replaces** the default set.
A page with no reference capture is reviewed against the spec only
(not an error). Login uses the dev-only seeded credential
(`lib/seed.ts`'s seeded user, `users[0]`), worker-side; the plaintext
constant moves from `lib/seed.test.ts` into a dev-only module the
worker imports — never committed anywhere customer-facing.

### Artifacts and schemas

Stage output is the final assistant JSON text from the `opencode run`
JSONL stream (new `parseRunOutputText` in `worker/agent.ts`). One
schema retry per stage, then the stage fails (iteration → `paused`
for schema/infra failures; gate/defect failures consume corrections).

Task contract (`lib/contracts.ts`): `objective`, `requirements[]`,
`affected_pages[]`, `reuse_components[]`, `allowed_paths[]`,
`protected_paths[]`, `exclusions[]`, `acceptance_criteria[]`,
`test_requirements[]`.

Defect report (`worker/review.ts`): `{ verdict, defects[] }`, each
defect `{ id, screenshot, component, severity
(critical|high|medium|low), description, expected, recommendation,
verification }`. Critical/high block; medium/low are recorded as
iteration notes.

## Persistence (`migrations/000009_pipeline.sql`)

- `iteration_stages(id, iteration_id, attempt, stage, status
  running|passed|failed, run_id, artifact_json, error, started_at,
  finished_at)` — write-ahead row per stage; resume = first stage not
  `passed` in the current attempt.
- `customization_iterations` += `phase`, `attempt`,
  `planner_spec_json`, `review_json`; status gains `paused` and
  `escalated`.
- `preview_versions` += `state` (`candidate|active|superseded|
  discarded`), nullable unique `review_token`.
- `review_captures(id, version_id, attempt, kind candidate|reference,
  page_key, viewport_json, path, sha256)`.
- `agent_runs` += `stage`, `model`, `attempt`.
- Single-flight index extended in spirit: a `paused`/`escalated`
  iteration does not block new work (partial index stays on
  `running`); resume is the only way back into a paused iteration.

## Orchestrator rules

- All iteration state transitions go through one explicit transition
  table (convention of `lib/specs.ts` / `lib/feedback.ts`); illegal
  transitions throw.
- Every stage writes an `agent_runs` row (stage/model/attempt) and its
  usage flows into the existing per-session token ledger and 15s
  budget kill-switch. Budget exhaustion pauses the iteration; the
  active preview keeps serving.
- The candidate-token header is stripped before forwarding to the app
  and is never trusted for feedback org/version stamping (proxy stays
  authoritative on the live route). Only an exact per-version token
  match routes to a candidate; absent/wrong token ⇒ active version;
  cross-org token rejected.
- Escalation overrides and retry actions record actor + reason in the
  stage artifact.

## Models (`lib/models.ts`)

Roles resolve from env with provider-agnostic defaults:
`BUILDER_PLANNER_MODEL` ?? `opencode-go/glm-5.3`,
`BUILDER_AGENT_MODEL` ?? `opencode-go/muse-ember-1.1-free` (existing),
`BUILDER_REVIEW_MODEL` ?? `opencode-go/deepseek-v4.1-flash`.

## Files

New: `lib/models.ts`, `lib/contracts.ts`, `worker/pipeline.ts`,
`worker/review.ts`, `worker/capture-review.ts`, `lib/review-captures.ts`,
`migrations/000009_pipeline.sql`, tests.
Modified: `worker/agent.ts`, `lib/sandbox.ts`, `worker/iterations.ts`,
`worker/generate.ts`, `worker/publish.ts`, `worker/proxy.ts`,
`lib/loop-status.ts`, org UI. Baseline app repo untouched.

## Verification

- **Spike first** (Task 1): one real GLM-5.3 plan run and one real
  DeepSeek review with a real screenshot under the read-only sandbox,
  recorded. If DeepSeek cannot take images through `opencode run
  --file`, the reviewer falls back to a direct provider API call with
  usage recorded from the response (recorded decision in the spike
  report).
- Unit tests per task (contract/scope validators, sandbox argv
  ro-bind, proxy token gate, stage/promote/discard atomicity,
  correction loop with fake opencode binaries: gates fail twice ⇒
  escalated + active untouched; blocking defect ⇒ correction prompt
  names defect ids + attempt; pass ⇒ promote; crash ⇒ explicit resume
  reruns only the failed stage; capture with fake browser).
- Extended acceptance scenario (fake planner/reviewer) + full
  existing vitest suite green + `tsc --noEmit`.

## Risks

- DeepSeek image handling via opencode unverified (spike gates it).
- Per-attempt cost: 2 viewports × ~5 pages screenshots + 3 model runs
  per iteration (planner/reviewer are the cheap models).
- Each correction restages a build (existing per-publish build cost).
- Token header must never leak to the app or influence feedback
  stamping (pinned by proxy tests).
