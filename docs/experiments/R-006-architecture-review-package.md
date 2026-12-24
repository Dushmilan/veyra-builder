# R-006 Architecture Review Package — Worker Lifecycle and Policy Briefs

**Status:** decision owner Dushmilan; PD-01–PD-06 APPROVED with selected options by owner Dushmilan on 2026-12-25 and frozen as policy version artifacts (§2.8); M0–M6 implementation separately authorized 2026-12-25 (§4.6); M0–M6 implemented 2026-12-25 with evidence pending consolidated independent conformance review  
**Date:** 2026-12-24  
**Companion artifacts:** `docs/experiments/R-006-architecture-gap-analysis.md`, `docs/experiments/R-006-target-architecture.md`, `docs/experiments/R-006-traceability.json`, `docs/experiments/R-006-manifest.json`  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Baseline:** R-004 remains `not_supported`; production carry-forward remains `not_evaluated`; discovery understanding remains bounded to R-002 Stage B R1.4.

**Authorization boundary:** this package is a review artifact. During the architecture review it made no production code, schema, migration, gate, fixture, or test changes; it made no model calls or commits/pushes. On 2026-12-25 owner Dushmilan separately recorded **Option C — authorize implementation of M0–M6** in `docs/experiments/R-006-implementation-authorization-proposal.md` and §4.6; M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M0-implementation-report.md`), M1–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`), and production deployment, enforcement activation, migration/backfill, shadow-to-enforce promotion, commits, pushes, and model calls remain separate.

**Architectural principle (recorded in this review):** VEYRA Builder must be designed to **prevent the creation of unverified legacy states**, not merely repair them afterward. Every new revision, decision resolution, authorization, and admitted operation is born bound, identified, versioned, and either verified-complete or explicitly non-admissible. Legal legacy states are read-only quarantine evidence, never the output of a normal write path.

**Owner note:** decision owner for PD-01–PD-06 is **Dushmilan** (supplied 2026-12-25). On 2026-12-25 the owner approved all six policies, selected the concrete options recorded in §2.1–§2.7, froze them as versioned policy artifacts in §2.8, and separately authorized implementation of M0–M6 (Option C; §4.6). M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review.

---

## 1. Workstream A — Worker lifecycle and admission-checkpoint design

### 1.1 Runtime topology

- Generation and iteration work runs as detached background promises inside the Next server process, launched by server actions:
  - `generateAction` → `generateInitialVersion`
  - `iterateAction` → `startIteration` → background `runIterationAsync`
  - `resumeIterationAction` → `resumeIteration`
  - `retryEscalationAction` → `retryEscalated`
  - `overrideEscalationAction` → `overrideEscalation`
- The `jobs` table tracks status and telemetry. `worker/index.ts` has no generation dispatch handler: `runWorkerEntrypoint` claims a queued non-screenshot job, logs `no handler yet`, and marks it done.
- `reconcileOnStartup` reaps running jobs, pauses stranded running iterations, closes open stages, breaks stale fetch locks, and reports orphaned previews/interrupted publishes. It never resumes work automatically.
- SQLite runs in WAL mode with a 5s busy timeout. `idx_iterations_single_flight` enforces one running iteration per organization; `startIteration` claims batches in a DB transaction and queues overlapping batches.

### 1.2 Entry-point inventory

| Entry point | Observed state transitions, side effects, and model calls | Current decision check | Gap against R-005 |
|---|---|---|---|
| `generateAction` → `generateInitialVersion` (`worker/generate.ts:212-262`) | Enqueues `generate` job → marks running → credential check → budget check → `provisionOrg` (mirror/worktree/Postgres/ports/.env) → token estimate + reservation → creates running `customization_iterations` row → links job → resolves latest brief → `runPipeline` | Only the `runPipeline` check; reads latest revision stored blockers; skips check when org lookup fails | All provisioning, reservation, and iteration state changes happen before the gate. No manifest, completeness, freshness, authorization, or checkpoint. Violates `GATE-1/2/5`, `PERSIST-4/5`, `ENFORCE-1/2`. |
| `iterateAction` → `startIteration` → `runIterationAsync` (`worker/iterations.ts:363-428, 502-617`) | Claim transaction creates running iteration and links feedback/specs → token reservation → feedback pending→analyzing → background `runIterationAsync`: claims screenshot jobs; runs `enrichIterationRequirements` (LLM `runAgent` role `plan`, stage `enrich` when configured; deterministic fallback otherwise); persists enrichment; fails iteration on blocking clarifications; feedback analyzing→accepted; `runPipeline` | No check at iteration entry; only `runPipeline` gate after enrichment | Requirement enrichment is a model call before any decision gate. Screenshot claims, reservation, feedback transitions, and enrichment writes precede verification. |
| `retryEscalationAction` → `retryEscalated` (`worker/pipeline.ts:4187-4216`) | Transition escalated→running with resets → `startGenerationCycle` → job running → feedback walk accepted → `runPipeline` | `runPipeline` gate, reached after state transitions | Gate is late and still has stored-blocker-only limitations. |
| `resumeIterationAction` → `resumeIteration` (`worker/pipeline.ts:4118-4180`) | Sync job running → paused→running → `baseContext` resolves current latest brief/profile → either `continueOverride` (override artifact path) or `executePipeline` from `resumePoint` / `completeIteration` | No decision-state gate on resume, continuation, or override resume | Direct bypass of `GATE-1..5`, `PERSIST-4`, `ENFORCE-1`. Resume re-resolves the current latest brief rather than binding to the originally admitted manifest. |
| `overrideEscalationAction` → `overrideEscalation` (`app/orgs/actions.ts:395-432`; `worker/pipeline.ts:4321-4415`, `4264-4303`) | Reason-length and visual-only eligibility checks → enqueues override job → `overrideEscalation`: validates non-empty actor/reason, escalated status, visual blocking, version; escalated→running → job running → writes override artifact ahead → `continueOverride`: stage if needed, promote candidate, relabel captures, mark override passed, iteration completed, feedback completed, job done | No decision-state gate anywhere on this path | Promotion/override bypass with no decision verification, manifest, or authorization event. Server action hardcodes `OPERATOR_ACTOR = "operator"`. |
| `runPipeline` direct (`worker/pipeline.ts:4060-4091`) | If queued, queued→running → org lookup → `getBlockingSpecDecisionsForOrg` → `baseContext` → ensure generation cycle → `executePipeline` | Stored blocker lookup on latest revision; org missing skips check | Not a sufficient shared barrier: trusts stored flags; missing provenance and explicit empty ledger collapse (`getSpecProvenance` returns null on zero rows); no expected-set recomputation, discovery binding, dependency projections, authorization events, versions, manifest, or checkpoint. `originIsBlocking` only classifies `inferred` and `unresolved`; `legacy_unverified`, `baseline_derived`, unknown origins, and invalid evidence are not blocking-required. |
| Downstream stage/promotion/release surfaces (`worker/publish.ts`, `worker/release.ts`, `app/orgs/actions.ts`) | `stageCandidate`/`promoteCandidate` mutate preview version state, processes, and routes; `setActiveVersion`, `approveVersion`, `releaseToProduction`, `rollbackProduction` mutate approvals, production DBs, snapshots, release pointers, and processes | No decision-state gate | `ENFORCE-1` includes producing or shipping an iteration version. Promotion/release paths can run independently of `runPipeline` and are unguarded. |
| Decision-state writers (`app/orgs/[slug]/setup/actions.ts`; `app/api/orgs/[slug]/spec-decisions/route.ts`) | `generateBlueprintAction` calls discovery before persisting revision/provenance; `saveBlueprintAction`/`saveSetupAction` write revision then conditionally carry forward provenance; resolution actions/API accept caller `resolvedBy`, origin, evidence, timestamps | No authenticated actor check; no atomic revision+ledger write; no barrier | These writers can create revisions and change resolutions without manifest, version, or authorization-event binding. They must never leave a revision looking verified. |

### 1.3 Lifecycle gaps against R-005

- **Enforcement placement:** `runPipeline` is the only decision check. It runs after provisioning, reservation, enrichment, and state changes, and is absent on resume, override, promotion, and release.
- **No input freeze or checkpoint:** `baseContext` and `resolveBriefForSlug` read latest brief/profile at entry time. No frozen multi-artifact manifest is shared between verification and operation start.
- **Persistence gap:** revision and provenance are separate writes; failure between them leaves a latest revision with missing provenance that lookup treats as no blockers. Carry-forward is path-based normalization, not recomputation.
- **Authorization gap:** no sessions, principals, or role store exist behind decisions. `lib/roles.ts` is a self-declared owner/customer convention only. Resolution routes/actions accept caller actor strings; override uses literal `"operator"`.
- **Missing decision-state evidence:** no pinned discovery artifact, expected-set recomputation, dependency projections, rule/version digests, conflict-group predicate, canonical RFC 8785/NFC/SHA-256 digesting, or ledger integrity check.
- **Crash/retry behavior:** recovery pauses stranded iterations and closes stages, but there is no checkpoint or idempotency record to distinguish consumed from unconsumed admission or prevent replay.
- **Parallel/task mode:** mode branching occurs inside `runImplementStage` after shared planning and materialization. Parallel generate mode commits materialized app-spec files as a setup commit before task worktrees fork. Admission must cover the full lifecycle, not just `runPipeline`; setup-commit manifest semantics must be explicit.

### 1.4 Admission-checkpoint lifecycle semantics — finalized design proposal

These lifecycle semantics are finalized for the architecture review and implementation planning. PD-01–PD-06 are APPROVED with option selections recorded and frozen as policy versions (2026-12-25); these semantics were not themselves implementation authorization. Implementation of M0–M6 was separately authorized on 2026-12-25 (§4.6). No schema, gate, validator, or checkpoint code is added here.

**Prevention invariant:** a normal write path never produces an unverified stored state. Revision creation, provenance/ledger update, canonical identity/digest derivation, and verification outcome are committed together; missing provenance is an explicit incomplete/blocking state, never collapsed to an empty ledger; `verified_complete` is an outcome of recomputation, never a caller-asserted column. Legacy rows can exist only by historical migration and are permanently classified as non-admissible until remediated through PD-05.

#### Binding

A checkpoint binds at least:

- checkpoint ID, organization ID, entry point/operation kind, iteration ID (if any), attempt/cycle/operation key;
- exact frozen input manifest digest, ledger digest, recomputed expected-set digest, authorization effective-state digest;
- contract, normalization, derivation, projection, equivalence, and policy versions;
- issue timestamp and nonce;
- status and consumption metadata.

The manifest must name exact brief revision content, normalized blueprint content, discovery input projection and pinned discovery artifact digest, relevant versions, and policy classifications. A bare revision ID or latest pointer is insufficient.

#### Claim / consume

- The verifier recomputes from the frozen manifest and emits all reason classes in R-005 precedence order.
- Only `verified_complete` can produce a checkpoint.
- Checkpoint creation and the operation's pre-generation claim (single-flight slot, iteration creation, or running transition) should occur in one serialized SQLite transaction, preventing work claims without a valid checkpoint and preventing double consumption.
- The operation consumes the exact checkpoint and manifest. Before every model call and state-changing transition, a shared guard checks that the current manifest, ledger, and authorization still match the checkpoint; drift refuses rather than silently continuing.
- The checkpoint is evidence; the verifier recomputation remains authoritative.

#### Retry classification — finalized

- **One admission checkpoint per admitted operation.** Internal pipeline corrections (attempts 1–2 after gates/review) and individual turns inside that operation continue under the same checkpoint, with the pre-turn guard before every model call and before promotion. No per-model-call checkpoint.
- **Explicit resume, `retryEscalated`, override, override continuation, promotion, release, rollback:** new entry points → fresh recomputation, fresh verification, and a new checkpoint. A pre-crash checkpoint is never reused or replayed; resume re-verifies current inputs against the new manifest and refuses drift with `R005_INPUT_CHANGED` (or the applicable precedence reason).
- **Parallel task turns:** one shared checkpoint/manifest exists before any task worktree forks; every task turn passes the pre-turn guard; drift or revocation stops further turns and blocks merge, promotion, and release. The parallel-mode setup commit is **inside the manifest binding** through a deterministic materialization-content digest; the produced setup-commit SHA is recorded in the checkpoint and verified against that digest before task worktrees fork (additional or changed setup content is drift).
- **Crash recovery:** recovery pauses stranded work (already the `reconcileOnStartup` behavior). A checkpoint claimed by a dead process is not replayable; only an explicit new entry point may verify current state and issue a new checkpoint. Recovery never auto-resumes.

#### Revocation and invalidation — finalized

Invalidate a checkpoint when any of the following occurs; refusal is at the next guard/transition and no promotion or release may occur:

- any manifest component changes (brief, blueprint, discovery input projection, profile, pinned artifact);
- ledger representation or rows change; resolution content or dependency binding changes;
- authorization is revoked, superseded, or expires, or effective grant state changes;
- rule, policy, contract, normalization, derivation, projection, or equivalence versions change;
- operation binding mismatches.

Reason mapping: manifest drift uses `R005_INPUT_CHANGED`; other changes map to the corresponding R-005 precedence reason class. **In-flight turn response:** the contract-safe minimum is finalized — stop at the next guard/transition and never promote/release. Immediate process kill during a model turn is optional operational hardening, not a correctness requirement, and must not be the only revocation check.

#### Concurrency and TOCTOU — finalized

- Check-then-claim is a single serialized write transaction (for SQLite, an immediate transaction covering the claim/consume row and operation state). WAL allows concurrent readers but one writer; plain `db.transaction` is not automatically `BEGIN IMMEDIATE` and must be made explicit in implementation.
- Because work runs in detached server-process promises rather than a durable worker queue, checkpoints must be recoverable from SQLite alone; correctness cannot depend on in-memory state.
- The guard runs at each protected boundary: operation admission, before each model call, before each state-changing transition, merge of parallel tasks, promotion, and release. A single pre-plan stored-blocker check is insufficient.

#### Pre-admission boundary — finalized

- Before a valid checkpoint exists, only request receipt/validation and (if needed for HTTP/UX) creating a non-running queued job record that consumes no budget, reserves no tokens, claims no screenshots, mutates no business state, and can be marked refused is allowed.
- Provisioning, token reservation, iteration running-state claim, feedback state transitions, screenshot claims, requirement enrichment, planning, materialization/setup commits, and any model call occur only after the checkpoint is claimed. Refusal must leave these untouched (zero model calls, no budget consumption).
- Non-running queued work that has not yet been admitted is not an admitted operation; it must re-verify at admission rather than reuse an admission decision.

#### Promotion and release binding — finalized

- Promotion and release are separate entry points with fresh recomputation and a new checkpoint.
- Each binds **both** the lineage digest of the original admitted generation checkpoint/manifest and the version-specific manifest for the artifact being promoted/released. A drift in either refuses; a missing lineage (for example legacy/imported/unrecorded work) is inadmissible, never implicitly admitted.

#### Activation transition for existing iterations — finalized

- No running, paused, escalated, or overridden iteration is grandfathered into the checkpoint model. During PD-06 activation, in-flight work is paused/drained under explicit operator visibility; resuming requires a fresh verification/new checkpoint, or the iteration is retired. Old iterations cannot create newly "verified" state retroactively.

### 1.5 Checkpoint lifecycle — review resolution

The six lifecycle questions formerly open are resolved for this design proposal: (1) one checkpoint per admitted operation, reused across internal turns with per-turn guard; (2) revocation stops at the next guard/transition, never promotes, immediate kill optional; (3) the parallel setup commit is inside the manifest via deterministic materialization digest plus recorded commit SHA; (4) pre-admission is limited to non-consequential request/queue validation with no budget or business-state effects; (5) promotion/release bind both original-lineage and version-specific manifests with fresh verification; (6) existing iterations are paused/drained and never grandfathered. These are architecture semantics approved for implementation via the separate 2026-12-25 M0–M6 authorization (§4.6), not implementation validation.

### 1.6 Pipeline-mode invariance note — derived from Workstream A and benchmark controls

- `BUILDER_IMPLEMENT_MODE` (default `tasks`) and `BUILDER_TASK_PARALLEL` (default `off`) resolve per process via `resolveImplementMode` and `resolveTaskParallelism`; each benchmark arm runs in an isolated child process.
- Mode branching happens inside `runImplementStage`, after shared planning and after preflight/materialization. Parallel generate mode commits canonical app-spec materialization as a setup commit before task worktrees fork. The decision-state barrier must therefore execute before shared pre-generation side effects and planning, not at the mode branch. Both arms must consume the same admitted checkpoint and manifest.
- For future benchmark comparability (when implementation is authorized):
  - paired arms for the same frozen brief/feedback/contract must record identical decision-state manifest digests;
  - arm telemetry should record checkpoint status, verifier verdict/primary reason, and contract/rule/policy versions alongside existing arm telemetry;
  - refused runs must show zero model calls;
  - arm-specific setup or fallback behavior must not change decision-state inputs.
- Current `scripts/benchmark.ts` records arm, implement mode, task parallelism, baseline, usage, version, and worktree state, but no decision-state manifest or verdict. Adding such telemetry is a later M5/M6 implementation item, not part of this review package.

---

## 2. Workstream B — PD-01–PD-06 decision briefs

PD-01–PD-06 are **APPROVED** by owner **Dushmilan** on 2026-12-25: the policy directions and the concrete option selections below are recorded, and the selected options are frozen as content-addressed policy versions in §2.8. Implementation of M0–M6 was separately authorized on 2026-12-25 (§4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`).

| Policy | Approved policy direction | Selected option(s) (2026-12-25) |
|---|---|---|
| PD-01 | Only authenticated permitted human operators may authorize consequential decisions; origin and authorization remain separate. | **S1 — Builder-local operator credentials/sessions**; **single organization-owner authorizer**; immutable exact-binding authorization events required; self-declared roles/headers and caller actor strings are not authentication. |
| PD-02 | Versioned discovery-input classification with policy version/digest pinned; unlisted/new fields fail closed as discovery-relevant. | **Narrow allowlist** of discovery-relevant fields with all else fail-closed; catalog version/digest pinned in the admission manifest. |
| PD-03 | Derivation/normalization/conflict rules are versioned, content-addressed, and governed with explicit ownership and change control, separate from representation. | **Versioned code-defined deterministic registry**; **Dushmilan as policy owner** for classification/conflict-group definitions and version approval (engineering maintains implementation/tests). |
| PD-04 | Rename/move without a versioned content-addressed equivalence proof fails closed and requires fresh resolution/authorization. | **No equivalence initially** — all non-canonical rename/move cases fail closed, recompute `E`, and require fresh resolution/authorization; no prior authorization transfers. |
| PD-05 | No grandfathering: existing legacy records require remediation and are never implicitly upgraded to `verified_complete`. | **Strategy C — hybrid remediation**: preserve historical artifacts for audit, reconstruct only evidence-supported state, require rediscovery/reauthorization for everything else; production census not applicable; future data handled via the pre-production lifecycle. |
| PD-06 | Fail-closed activation preserves a non-bypassable barrier; shadow evaluation is diagnostic only and never writes `verified_complete`; rollback cannot make legacy state verified. | **Staged + shadow first**: shadow diagnostics first (never write `verified_complete`), then staged per-organization/per-entry-point enforcement; rollback stops new admissions without marking legacy verified. |

### 2.1 Shared policy summary

| Policy | Decision required | Owner | Dependencies | Blocking milestones |
|---|---|---|---|---|
| PD-01 | Which roles/principals may authorize consequential decisions, and what identity/session substrate proves them? | Dushmilan | Identity/roles inventory; security owner | M3, M4, M5, M6 |
| PD-02 | Which inputs invalidate discovery? | Dushmilan | Discovery input catalog; product policy | M1, M4 |
| PD-03 | Who owns deterministic derivation rules, and should representation be a versioned code registry or declarative DSL/catalog? | Dushmilan | Ownership and representation decisions; conflict-group owner | M1, M4 |
| PD-04 | Are semantic rename-equivalence mappings required initially? | Dushmilan | PD-03; identity/equivalence scope | M1, M4 |
| PD-05 | How are existing revisions remediated? | Dushmilan | PD-01, PD-06; read-only legacy census; faithful carry-forward harness | M2, M6 |
| PD-06 | How is fail-closed enforcement activated safely? | Dushmilan | PD-01, PD-05; deployment/flag mechanism | M5, M6 |

### 2.2 PD-01 — Who is permitted to authorize consequential decisions?

**Read-only evidence**
- `lib/roles.ts:3-40` states there are no sessions, cookies, teams, or invitations. The role is a self-declared claim carried as JSON `role` or the `x-veyra-role` header; unknown/missing values fail closed to `customer`; loopback reachability is treated as server-side owner authorization.
- `app/orgs/[slug]/setup/actions.ts:211-247` accepts `resolvedBy` from the form or defaults to `"operator"`; no principal or session check.
- `app/api/orgs/[slug]/spec-decisions/route.ts:64-112` accepts caller `resolvedBy`, origin, evidence, and `resolvedAt`; no auth check.
- `app/orgs/actions.ts:281-286` hardcodes `OPERATOR_ACTOR = "operator"`.
- `migrations/000001_init.sql` has organizations, projects, and `customization_sessions` (token-budget sessions), but no operator identity, membership, or authentication tables.
- R-005 `AUTH-1`, `AUTH-6`–`AUTH-12` require an authenticated human operator, permission at grant time, channel/session reference, and immutable exact-binding authorization events; `operator_confirmed` is not a valid origin.

**Read-only identity-substrate investigation — started 2026-12-24 (option selections recorded 2026-12-25)**
- Graph search of the tree found no authentication module, auth middleware, login/session-verification route, operator/user/membership table, or permission model beyond `lib/roles.ts`'s `owner`/`customer` claim. `migrations/000001_init.sql` defines token-budget `customization_sessions` and append-only `session_token_ledger`; neither is an authentication session.
- `lib/roles.ts:17-40`: roles are self-declared (`role` JSON field or `x-veyra-role` header); unknown values fail closed to `customer`; the comment records "loopback reachability IS the authorization check" and lists sessions, cookies, teams, and invitations as non-goals.
- `app/api/specs/route.ts:139-142`: PATCH reads the self-declared role and calls `assertRoleForTransition`; only `draft -> submitted` is customer-allowed. GET/POST are open to both roles with org-scoped lookups.
- `app/orgs/actions.ts:281-286`: the dashboard is localhost/no-auth; `OPERATOR_ACTOR = "operator"` is recorded on override artifacts. Operator actions validate org/state but perform no caller authentication.
- `app/api/orgs/[slug]/spec-decisions/route.ts:64-112` accepts caller `resolvedBy`/`origin`/`evidence`/`resolvedAt` and defaults `resolvedBy` to `"operator"`; `app/orgs/[slug]/setup/actions.ts:211-247` accepts `resolvedBy` from form data or defaults to `"operator"`.
- `migrations/000018_spec_contract.sql`: `spec_decisions.resolved_by`/`resolved_at` are nullable free-text columns; there is no authorization-event table, grant/role table, or channel/session reference.
- Identity-substrate option candidates (read-only comparison; **S1 selected 2026-12-25**):

| Option | How identity/session is proven | Advantages | Costs / constraints |
|---|---|---|---|
| S1 — Builder-local operator credentials | Operator-user table with argon2id password hashes, server-issued session cookie/token, org membership + role/permission table, session expiry/revocation | Smallest integration surface; self-contained; can enforce org membership directly | Must build password reset/lifecycle, MFA if required, session store/revocation, and secure cookie handling; local accounts are a real security surface |
| S2 — External IdP (for example OIDC) | Authoritative IdP authenticates; Builder maps issuer/subject/claims or groups to org membership and permissions; stores session/channel reference | Delegates credential lifecycle, MFA, and revocation to identity owner; SSO-ready | Needs IdP availability/configuration, claim/group mapping, org-provisioning flow, and a fallback or explicit no-auth policy |
| S3 — Hybrid IdP + local org authorization | External authentication; local org membership/role/permission mapping and authorization-event storage | Separates authentication substrate from role policy cleanly; supports least-privilege org roles | More moving parts and two ownership boundaries; still needs mapping/provisioning UI |
| S4 — Trusted platform auth / signed proxy identity | Trusted reverse proxy or platform layer supplies signed authenticated principal + org context; Builder trusts only signed material from a pinned trust boundary | No Builder credential management; integrates with internal platform | Must never accept caller headers (current `x-veyra-role` is untrusted); requires strict trust-boundary verification, replay defense, and network deployment control |

- Regardless of substrate, an authorization event must be persisted immutably with: authenticated subject, organization, decision class/path or conflict group, exact-binding digest, permission effective at grant time, channel/session reference, timestamp, and grant/revocation reference; `operator_confirmed` cannot remain a valid origin. Current surfaces fail this: no principal, no session, caller-supplied `resolvedBy`, literal `"operator"`, nullable free-text columns, no event table.
- Role-policy option candidates (separate from substrate; **(a) single org owner authorizer selected 2026-12-25**): (a) single org owner authorizer; (b) multiple org roles with least-privilege decision-class scopes; (c) per-decision/per-path/per-conflict-group authorizers; (d) separation-of-duties rules requiring two authorizers for consequential classes. Granularity determines whether conflict groups are authorized per member or by one group-covering event (`AUTH-10`).
- Post-selection implementation-planning items (not implementation authorization): organization membership/permission model, operator role/scope rows, grant/revocation/expiry semantics, authorization-event persistence shape (dedicated immutable store vs columns), and how session/channel proof reaches every writer. Identity substrate and role policy remain separate decisions.
- Dependency check: `package.json` has no authentication/identity library (no OAuth/OIDC/NextAuth/session package). `argon2` is a devDependency and `lib/dev-seed-credential.ts` / `lib/seed.ts` hold a seeded preview-app login credential/hash for worker review capture; neither is Builder operator authentication. `migrations/000007_specs.sql` stores `change_specs.created_by` as free text default `''`; there is no user, membership, role, permission, or authorization-event table in any migration. The only `sessions` table (`customization_sessions`) is token-budget state, not an authenticated session.

**Decision required**
- Role policy: which roles/principals may authorize decisions in an organization, for which decision classes/scopes, and whether any decisions require multiple authorizers or separation of duties.
- Identity/session substrate (separate decision): local operator credential/session mechanism vs external identity provider (for example OIDC) mapped to org/decision permissions, and how session/channel proof reaches the authorization-event writer.
- Permission granularity: org-wide authorizer vs per-decision, per-path, or conflict-group authorization; grant, revocation, and expiry semantics.

**Options and consequences**
- Single org owner role with local credential/session: smallest substrate, but single-owner risk and still a real authentication implementation.
- Multiple roles with least-privilege permissions and an external IdP: stronger identity lifecycle, larger integration and operational surface.
- Using self-declared roles/headers, caller `resolvedBy`, or literal `"operator"`: not acceptable as authenticated authorization under R-005; existing surfaces and tests encoding that behavior must change.
- Granularity choice affects whether conflict groups are authorized per member or by one group-covering event (`AUTH-10`).

**Approved selections (2026-12-25):** S1 Builder-local operator credentials/sessions; single organization-owner authorizer; immutable exact-binding authorization events required (identity substrate and role policy kept separate).  
**Dependencies / blocking:** M3, M4, M5, M6; PD-05 reauthorization and PD-06 activation depend on substrate and roles.  
**Owner:** Dushmilan.  
**Status:** APPROVED — direction and options selected (Dushmilan, 2026-12-25).

### 2.3 PD-02 — Which inputs invalidate discovery?

**Read-only evidence**
- `worker/discovery.ts:71-86, 138-172, 879-889`: discovery input is `description`, `visualDirection`, and profile fields `businessName`, `businessType`, `tagline`; `buildDiscoveryPrompt` includes exactly `businessDescription`, `visualDirection`, and those profile fields.
- `app/orgs/[slug]/setup/actions.ts:67-90`: `discoveryProfile` reads project profile fields with fallbacks (`org.name` for businessName, `"services"` for businessType, empty tagline); `defaultDescription` reads latest brief or project business description; visual direction reads latest brief.
- `migrations/000011_customization_brief.sql` and `000013_brief_visual_direction.sql`: brief revision stores `business_description`, `visual_direction`, `blueprint_json`, `setup_data_json`, `seed_json`.
- `lib/app-spec.ts:390-397, 453`: blueprint includes `spec.app.name`, `tagline`, `timezone`, `currency`, `theme`, entities, rules, dashboards, navigation.
- `spec.app.tagline` is the R-005 example of a policy-excluded field; it is output-only in the audited discovery path. R-005 §1.1 states unclassified fields are discovery-relevant by default; exclusion needs an explicit versioned policy.
- No discovery input projection digest, policy reference, or pinned discovery artifact is stored today.

**Discovery input surface inventory (complete for current code)**
- The discovery prompt receives exactly five business inputs: `description` (brief `businessDescription` or form value, falling back to project `businessDescription`), `visualDirection` (brief/form value, falling back to latest brief), and profile fields `businessName` (project profile, fallback `org.name`), `businessType` (project profile, fallback `"services"`), and `tagline` (project profile, fallback `""`). `slug` and `organizationId` are metadata for sandbox/trace, not prompt data.
- `visualDirection` is therefore discovery-relevant because it changes emitted `spec.app.theme`; `tagline` also changes `buildDiscoveryPrompt` input even if the audit treated `spec.app.tagline` as output-only. Any field added to `DiscoverAppBlueprintInput` or `buildDiscoveryPrompt` in the future is discovery-relevant until explicitly classified otherwise.
- Source-duplication caveat: description/visual direction exist both in brief revisions and project profile fields with fallback resolution; a catalog entry must name the resolved semantic source, not only one column, or changes to fallback order become silent discovery-input drift.
- This input catalog is separate from decision-state `consequentialPaths`: discovery-input classification determines when discovery output is stale; `consequentialPaths` determines which provenance decisions the verifier expects.

**Decision required**
- Create a versioned classification catalog with ID/digest for every brief/profile/blueprint field that is discovery-relevant vs explicitly non-consequential for discovery completeness; unlisted/new fields fail closed as discovery-relevant.
- Decide whether brief-level and project-profile copies of business fields are independently relevant, and how source moves/renames are handled.
- Decide policy versioning, migration, and approval ownership; policy version/digest must be pinned in the admission manifest and changes invalidate prior completeness.

**Options and consequences**
- Narrow allowlist of discovery-relevant fields with all else fail-closed: safer against stale discovery, but may force unnecessary re-discovery for incidental changes.
- Broad explicit catalog classifying current fields as excluded where safe: fewer stale events, but requires evidence excluded fields cannot affect discovery, and decision-dependency freshness still applies separately.
- No exemptions by default (only explicitly classified exclusions): consistent with R-005; higher up-front classification work.

**Approved selection (2026-12-25):** Narrow allowlist of discovery-relevant fields with all else fail-closed; versioned catalog pinned in the admission manifest.  
**Dependencies / blocking:** M1, M4; affects `FRESH-*`, `COMP-3`, `GATE-3`, and policy-dependent fixture outcomes; M5 manifest content.  
**Owner:** Dushmilan.  
**Status:** APPROVED — direction and options selected (Dushmilan, 2026-12-25).

### 2.4 PD-03 — Ownership and representation of deterministic derivation rules

**Read-only evidence**
- Production rule logic is code in `lib/app-spec-contract.ts`: `consequentialPaths` (`:156-205`), `assumptionClassForPath` (`:134-149`), `originIsBlocking` (`:207-209`), `PLATFORM_DEFAULT_ALLOWED_PATHS` (`:304`), `normalizeProvenance` (`:306-344`), `validateSpecProvenanceInput` (`:215-297`), compiler path remapping (`compileDiscoveredBlueprintDetailed`), and `semanticFingerprint` (`:969-971`).
- Discovery embeds provenance rules in `DISCOVERY_CONTRACT_V2_OUTPUT` (`worker/discovery.ts:180-194`).
- `contractVersion = 2` is stored, but there are no explicit rule IDs, rule-set versions/digests, normalization/derivation versions, or policy catalog references.
- No production conflict-group declarations were found. `CONFLICT_GROUPS` and `CONFLICT_GROUP_BY_PATH` exist in the research audit script `scripts/research-r003-phase01.ts`; R-005 `SET-1..3` require production-declared conflict groups and deterministic coherence predicates.

**Rule-surface inventory (complete for current code)**
- Canonicalization: `canonicalEntityKey`/`canonicalKey` singularize and normalize keys; `compileDiscoveredBlueprintDetailed` sorts entities/fields/views/rules/cards, remaps references, and emits an in-memory `provenancePathMap`. No rule ID or version is stored with that map.
- Expected-set/classification: `consequentialPaths(blueprint)` derives expected paths from the emitted blueprint; `assumptionClassForPath` maps paths to assumption classes; `originIsBlocking` defines blocking origins; `PLATFORM_DEFAULT_ALLOWED_PATHS` allows only `spec.app.theme`.
- Normalization/validation: `normalizeProvenance` downgrades missing paths to blocking unresolved, rewrites disallowed `platform_default` to unresolved, and preserves extra supplied paths; `validateSpecProvenanceInput` enforces origin/evidence/question shape; `semanticFingerprint` uses a sorted stable stringify + SHA-256.
- Prompt contract: `DISCOVERY_CONTRACT_V2_OUTPUT` embeds the same required-path/origin rules for the discovery model.
- Version markers: only `contractVersion = 2` and provenance `version: 1` are stored. There are no rule IDs, rule-set versions/digests, normalization/derivation/projection versions, or policy catalog references anywhere in the write path.
- Any representation must make each rule/rule-set content-addressable and pinned in the manifest, provide a migration/coexistence story when expected paths or assumptions change, and support deterministic recomputation of `E` without reading code implicitly at runtime.

**Decision criteria for representation**
- Who authors/approves rule changes (platform engineering vs product/policy vs security); review and test requirements; how rule-version changes invalidate checkpoints; whether conflict groups need non-code policy ownership; how many independently deployable environments must pin different versions. These criteria should drive code-registry vs declarative vs hybrid, not implementation convenience.

**Decision required (separate dimensions)**
- Ownership/change control: who owns and approves derivation rules, normalization rules, conflict-group declarations, and their version changes; what review/audit process applies.
- Representation: versioned deterministic code registry vs generic declarative catalog/DSL; who authors rules and how versions are deployed and pinned.
- Conflict-group governance: who defines conflict groups and their consistency predicates.

**Options and consequences**
- Versioned code-defined registry: matches current logic location and keeps validation/type checking in code; requires release and version coordination plus ownership process. R-006 H-05 provisionally recommended this, but it is not a decision.
- Generic declarative rule/DSL catalog: policy-authored changes without code deploys, but expands parser, validation, versioning, migration, and test surface substantially; H-05 noted the need must be demonstrated.
- Hybrid: code registry for structural/derivation rules, declarative policy for explicitly bounded classification/ownership decisions.

**Approved selections (2026-12-25):** Versioned code-defined deterministic rule registry; Dushmilan as policy owner for classification/conflict-group definitions and version approval; engineering maintains implementation/tests.  
**Dependencies / blocking:** M1, M4; PD-02 classification; PD-04 equivalence; rule/version changes participate in digests and state invalidation; affects PD-06 rollout.  
**Owner:** Dushmilan.  
**Status:** APPROVED — direction and options selected (Dushmilan, 2026-12-25).

### 2.5 PD-04 — Are semantic rename-equivalence mappings required initially?

**Read-only evidence**
- `compileDiscoveredBlueprintDetailed` produces an ephemeral `provenancePathMap` for canonicalized entity/field/view keys; `worker/discovery.ts:595-599` applies `remapProvenancePath` within one discovery parse. The map is not persisted or content-addressed.
- `normalizeProvenance` matches decisions by exact path only. `saveBlueprintAction` and `saveSetupAction` read prior provenance and call `normalizeProvenance` on the new blueprint without an equivalence proof.
- R-004 `admitted_invalidly` includes copied cross-revision resolved ledgers and relevant-value changes. R-004 production carry-forward actions remain `not_evaluated`.
- R-005 `COMP-6` permits cross-map identity matching only through a versioned, content-addressed mapping that proves semantic and value equivalence; otherwise old resolution/authorization must not bind to the new target. `FRESH-5` requires rename without equivalence to invalidate the old binding.
- Exact-path behavior on save: `saveBlueprintAction`/`saveSetupAction` call `normalizeProvenance(blueprint, priorProvenance)`. Because `normalizeProvenance` matches supplied decisions by exact path string and carries unmatched supplied decisions as extra paths, a renamed/moved consequential path receives a fresh blocking `unresolved` decision while the old resolved path can remain in the ledger as an unmatched extra. The new path therefore fails closed by default; no prior resolution or authorization transfers. A decision row has no value digest or semantic identity field beyond `path`/origin/metadata.
- The only existing mapping mechanism is the ephemeral `provenancePathMap` produced inside one `compileDiscoveredBlueprintDetailed` call. It is not persisted, content-addressed, or consulted by the setup save actions.

**Decision required**
- Decide whether semantic rename/move equivalence proof is required in the first release.
- If yes: define scope (canonicalization vs operator rename/move), proof requirements, ownership, versioning, manifest inclusion, and whether prior authorization remains valid after rebinding.
- If no: confirm all non-canonical rename/move cases fail closed, recompute `E`, and require fresh resolution/authorization; decide whether re-discovery is triggered.
- Define whether compiler canonicalization maps are the only allowed equivalence mechanism or whether deterministic structural matching is acceptable.

**Options and consequences**
- No equivalence initially: simpler identity/digest model; more stale/blocked states and operator re-authorization after edits.
- Required versioned equivalence mapping in first release: better edit ergonomics; expands proof, manifest, migration, and verifier surface; requires PD-03 ownership and proof rules.
- Limited equivalence (only canonicalization/deterministic structural moves): bounded proof surface; still requires content-addressed recording.

**Approved selection (2026-12-25):** No semantic rename/move equivalence initially; all non-canonical rename/move cases fail closed, recompute `E`, and require fresh resolution/authorization; no prior authorization transfers.  
**Dependencies / blocking:** M1, M4; PD-03; affects dependency digest and authorization validity.  
**Owner:** Dushmilan.  
**Status:** APPROVED — direction and options selected (Dushmilan, 2026-12-25).

### 2.6 PD-05 — How are existing revisions remediated?

**Read-only evidence**
- `migrations/000018_spec_contract.sql`: `contract_version` and `provenance_json` are nullable; `spec_decisions` has nullable `decision_id`, `resolved_by`, `resolved_at`, `evidence`, `question`; no authorization-event table.
- `lib/spec-provenance-store.ts:101-132`: `getSpecProvenance` returns `null` when zero rows exist; `getBlockingSpecDecisionsForOrg` returns no blockers when latest revision is absent or empty. Missing provenance and explicit empty ledger collapse at lookup.
- `lib/customization-brief.ts:488+`: `saveBriefRevision` inserts a new revision without provenance; setup actions write provenance separately.
- R-003 fresh bundle observed 65 decisions / 51 blocking with legacy `operator_confirmed` resolutions and found `saveBriefRevision` alone carries no provenance. R-004 recorded 12 invalid admitted states (missing provenance, explicit empty ledger, incomplete ledger, copied cross-revision ledger, missing metadata, ungrounded `customer_stated`, etc.).
- R-004 production carry-forward probes (`saveBlueprintAction`, `saveSetupAction`) remain `not_evaluated`; they hit `Invariant: static generation store missing in revalidatePath(...)` after DB side effects. There is no production database, so no production revision census exists to run (see "Production census — NOT APPLICABLE" below).

**Priority note:** VEYRA Builder currently has no production database and no production revision population. The production census is therefore **NOT APPLICABLE — NO PRODUCTION DATASET**, not blocked. The research, benchmark, and local-development census below is the only available empirical legacy-data evidence. PD-05 remediation evidence requirements are scoped to that evidence and to the pre-production lifecycle that will exist when deployment begins.

**Read-only census addendum — available non-production artifacts (2026-12-24)**

A bounded read-only census was run on available data files: 42 WSL `builder.db` copies under `/root/veyra-builder-bench/data` (research and benchmark artifacts) plus the local Windows `data/builder.db`. Each WSL DB was copied to a temporary directory before querying; the local DB was copied to a temporary directory and opened read-only. No source or database file was modified. These are research, benchmark, and local-development artifacts only.

| Dataset | DBs | Orgs | Brief revisions | Decision rows | Latest-revision states | Notable observed state |
|---|---:|---:|---:|---:|---|---|
| Benchmark runs (`2026-12-24T07-21-40`) | 3 | 3 | 3 | 0 | 3 `unrecorded` (0 rows, null JSON) | All three arm DBs have unrecorded latest provenance; current lookup treats that as no blockers. |
| R-003 bundles | 3 | 3 | 4 | 260 | 3 `rows_and_json` | 260/260 rows missing `decision_id`; stored blocking 204 vs origin-based blocking 220; 0 resolution metadata rows. |
| R-004 scenarios | 23 | 23 | 33 | 1,899 | 20 `rows_and_json`, 1 `json_zero_rows`, 2 `unrecorded` | 1,899/1,899 rows missing `decision_id`; 1,121 `operator_confirmed`; 61 `customer_stated` rows missing evidence; 778 rows missing `resolved_by`/`resolved_at`; stored blocking 306 vs origin-based blocking 427. |
| R-004 representability probe | 1 | 1 | 4 | 79 | 1 `rows_and_json` | 4 revisions: 1 unrecorded, 1 JSON-present zero rows, 2 rows+JSON; 51 `operator_confirmed` and 51 resolution-metadata rows; 0 stored blocking vs 8 origin-blocking. |
| R-001 research runs | 7 | 7 | 0 | 0 | — | No brief revisions in these DBs. |
| R-002 research runs | 5 | 5 | 2 | 0 | 2 `unrecorded` | Two latest revisions with no decision rows or provenance JSON. |
| Local Windows `data/builder.db` | 1 | 1 | 3 | — | n/a | Migrations only through `000014_agent_traces.sql`; `spec_decisions`, `contract_version`, and `provenance_json` not present yet. Future migration would leave all existing revisions unrecorded. |

Census implications for PD-05: the available artifacts exhibit every legacy form the policy must handle (unrecorded revisions, JSON-present zero rows, rows without stable decision IDs, legacy `operator_confirmed`, origin/stored-blocking disagreement, missing actor/timestamp/evidence metadata). The census turns remediation from a theoretical compatibility question into an evidence-backed legacy-data problem: persisted decision records are not necessarily identified, validly resolved, or authorized decisions, so legacy records cannot be migrated directly into the R-005 contract. The benchmark DBs in particular show recorded runs with `unrecorded` latest provenance, consistent with the R-003/R-004 missing-as-empty baseline; this is artifact evidence, not production carry-forward evidence and not a capability claim.

Blocking discrepancies observed: R-003 stored blocking 204 vs origin-based 220 (16 fewer stored blockers); R-004 stored blocking 306 vs origin-based 427 (121 fewer). These are discrepancies under the compared classification rules, not proof that every additional row should necessarily block under the final policy.

Production census — **NOT APPLICABLE — NO PRODUCTION DATASET.** VEYRA Builder has no production database or production revision population in this repository/deployment. The census above is the only available empirical legacy-data evidence; it covers R-001–R-004 research/benchmark DBs and the local development DB. There is no basis for estimating a production legacy backlog or claiming production migration readiness. When a pre-production or customer dataset is introduced, its revisions enter the same lifecycle below and are handled under the defined future-data policy rather than by inventing a retroactive production census.

**Prevention over remediation (architectural principle):** PD-05 exists only for already-persisted artifacts. The target design must not create new legacy states: every normal write path atomically produces a complete, identified, versioned decision state or an explicit blocking/unverified record; there is no code path that writes a revision without provenance, a resolved decision without an authorization event, or a status label that is not recomputed from evidence. Remediation tooling may classify and reauthorize old rows, but it must not become the mechanism by which new rows become admissible.

Category boundary: the census covers research, benchmark, and local-development data only. The local development database (3 revisions, migrations only through `000014_agent_traces.sql`) is a separate category and cannot establish compatibility with the later provenance architecture. The benchmark/research DBs establish the existing legacy-data forms against which remediation tooling must be evaluated.

**Pre-production lifecycle — where remediation evidence comes from instead of a production census**
1. **Pre-production dataset:** if/when a pre-production or customer-oriented data store is created, run the same bounded read-only census before it carries consequential use; record revision/provenance-state distributions and metadata gaps as the empirical baseline.
2. **At deployment (first production data):** new writes must pass through the shared admission boundary (PD-01 identity, PD-02/PD-03/PD-04 decisions, PD-06 activation) so records are born identified, bound, resolved, and authorized; no new record should be persisted in an unremediated legacy form.
3. **First deployment with pre-existing imports/copies:** any imported legacy DB (for example a promoted pre-production/customer copy) is treated under the chosen remediation strategy — classified, never grandfathered as `verified_complete`, and either reconstructed only from evidence or required to rediscover/reauthorize.
4. **Ongoing:** activation/shadow/rollback and backlog policy (PD-06) defines how unremediated existing revisions are visible, blocked, and migrated as the population grows.

This census does not itself select a strategy; the owner selected Strategy C separately on 2026-12-25 (recorded below). No implementation milestone should be authorized from this evidence alone.

**Explicit boundaries for the next review**
1. **Production census is NOT APPLICABLE — NO PRODUCTION DATASET.** Claims about production prevalence, production migration readiness, or production legacy backlog volume are out of scope for this review; PD-05 strategy justification is limited to the research/benchmark/local census and the pre-production lifecycle.
2. **Historical reconstruction must preserve uncertainty.** Reconstructed identity or provenance must not be confused with reconstructed authorization.
3. **R-005 remains normative.** Legacy compatibility must be achieved through remediation, not by relaxing verification requirements.

**Decision required**
- Choose the remediation model for existing revisions and decision rows: remain readable as degraded/unrecorded, require re-recording/re-derivation, require fresh operator authorization, quarantine/retire from generation, or create new revisions. Grandfathering as `verified_complete` is forbidden.
- Decide whether legacy `operator_confirmed` and legacy resolutions remain historical evidence only or go through an explicit remediation flow.
- Define how newly introduced production/customer data is handled at deployment: birth through the admission boundary, treatment of any imported legacy store under the chosen strategy, and how unremediated revisions are classified and blocked.
- Define operator-facing behavior and rollback/compatibility expectations.

**Options and consequences**

Three remediation strategies are now compared against the census evidence:

- **A — Reconstruct and migrate.** Reconstruct stable decision identities and historical decision states where sufficient evidence exists; anything without verifiable authorization, provenance, or freshness remains unverified. Preserves the most legacy continuity; risks inventing identity or authorization claims unless every reconstructed field is grounded in evidence, and requires identity-reconstruction tooling (C1).
- **B — Require rediscovery and reauthorization.** Treat affected legacy revisions as unverified and require a new discovery/verification cycle before generation. Strongest trust guarantee; highest operator effort and blocking impact, and discards potentially usable legacy evidence.
- **C — Hybrid remediation.** Preserve historical artifacts for audit purposes, reconstruct only what can be established from evidence, and require rediscovery or reauthorization for everything else. Avoids inventing historical authorization while preserving useful legacy evidence; requires remediation tooling and clear classification rules for what is reconstructible.

Grandfathering legacy state as `verified_complete` or automatic migration/backfill that makes unverified legacy state appear compliant is not an acceptable strategy.

**Reviewer assessment (selection made separately):** strategy C is the strongest candidate, justified only by the research/benchmark/local census evidence and its defect-class coverage. The owner selected Strategy C — hybrid remediation on 2026-12-25. No production migration readiness is claimed and no production legacy backlog is estimated.

**Production census — NOT APPLICABLE — NO PRODUCTION DATASET**

VEYRA Builder has no production database, production revision population, production datasource configuration, or production credentials. The census cannot be run because there is nothing to inspect; it is not blocked on access. The bounded census of R-001–R-004 research/benchmark DBs and the local development DB is complete and is the only available empirical legacy-data evidence. No remediation strategy is selected from the census alone; Strategy C was separately selected by the owner on 2026-12-25. When production or customer data is first introduced at deployment, handling is defined by the pre-production lifecycle above (bound at birth through the admission boundary; imported legacy stores classified under the chosen strategy; unremediated revisions blocked and visible per PD-06).

**Approved selection (2026-12-25):** Strategy C — hybrid remediation (preserve historical artifacts for audit; reconstruct only evidence-supported state; require rediscovery/reauthorization otherwise; no grandfathering).  
**Dependencies / blocking:** M2, M6; depends on PD-01 and PD-06; requires faithful production carry-forward harness before `not_evaluated` can change. Production census itself is not applicable; PD-05 is gated on the pre-production lifecycle evidence and policy decisions, not on a production dataset.  
**Owner:** Dushmilan.  
**Status:** APPROVED — direction and options selected (Dushmilan, 2026-12-25).

### 2.7 PD-06 — How is fail-closed enforcement activated safely?

**Read-only evidence**
- Activation controls found are environment variables resolved per process: `BUILDER_IMPLEMENT_MODE` (default `tasks`), `BUILDER_TASK_PARALLEL` (default `off`), `BUILDER_TOKEN_BUDGET`, model/timeout envs, and enrichment flags (`BUILDER_ENRICHMENT_OFFLINE`, `BUILDER_ENRICHMENT_LLM`).
- No feature-flag/settings system or per-organization/per-entry-point activation mechanism was found. `deploy/docker-compose.builder.yml` defines shared Postgres/Redis/S3 infra only; `package.json` runs `next dev`/`next start` or `worker` scripts.
- Current gate is unconditional in `runPipeline` but bypassable and not recomputation-based. No shadow/dry-run decision-state mode or activation telemetry exists.
- R-005 `ENFORCE-1/2` require every operation in the enabled scope to pass the shared barrier; `STATE-1` says only `verified_complete` is admissible; no unverified state may be reported as verified pre-activation.

**Activation and legacy-state mechanics (read-only evidence)**
- Migrations are forward-only SQL files applied in filename order by `runMigrations()` at worker boot (`worker/index.ts` calls `runMigrations()` before reconciliation/claim). Applied names are tracked in `schema_migrations`; there is no backfill, classification, shadow-evaluation, or verification step attached to migration. Adding nullable provenance columns leaves every pre-existing revision in an `unrecorded` state that current lookup treats as no blockers.
- Process-level env flags (for example `BUILDER_IMPLEMENT_MODE`, `BUILDER_TASK_PARALLEL`, enrichment flags) are resolved independently per process and have no central audit trail, per-organization boundary, or stored activation version. There is no settings/flag table or external flag service.
- Recovery at boot pauses stranded running iterations and closes open stages; it never resumes automatically, and there is no per-iteration enforcement-state column. No shadow-verdict table, reason-class telemetry store, or dry-run flag exists.
- Activation transitions must therefore assume: (1) old rows remain `unrecorded` or inconsistent and are inadmissible unless remediated; (2) a migration alone must never make a legacy row verified; (3) a per-entry-point/per-org enablement control must be server-evaluated and recorded in the checkpoint/manifest; (4) rollback must stop new admissions without marking previously admitted state as verified when policy/rule versions or revocations no longer satisfy recomputation.

**Legacy-data lifecycle analysis**
- Lifecycle states: `birth (new write)` → `admissible (verified_complete recomputed)` or `blocked/explicit non-admissible`; historical `legacy unverified` is a terminal read-only category until PD-05 remediation or replacement by a fresh revision.
- New-write prevention: every revision/decision/authorization write is one atomic transaction that records canonical IDs, value/projection digests, rule/policy versions, actor/session/event binding, or explicitly records an incomplete blocking state. Caller-supplied `resolvedBy`, `operator_confirmed`, missing provenance, and missing watermark/decision IDs cease to be valid persisted outcomes on the normal path.
- Shadow mode: may evaluate the verifier and record verdict/reason for diagnostics against real stored state; it must never write `verified_complete`, mutate decisions/authorizations, or let a shadow-evaluated operation start generation. Promotion from shadow to enforce is an activation event with recorded policy/rule versions.
- Rollback/turn-off: disabling enforcement stops new admissions and returns an explicit configuration state; it does not convert previously blocked/unverified state into verified or delete authorization/lineage evidence. Any already-admitted operation remains bound to its checkpoint/manifest; revocation still propagates at guards.
- Operator visibility: blocked revisions must report structured R-005 reason classes, the blocking paths/decision classes, and the required next action (resolve, rediscover, authorize, migrate) without leaking brief prose or credentials.

**Decision required**
- Choose activation shape: hard cutover; staged enablement by organization/entry point; shadow evaluation before enforcement; or another controlled rollout.
- Define scope controls and ownership (server-side config, environment variable, external flag service), rollback/turn-off semantics, and observability for verdicts and reason classes without leaking sensitive data.
- Define handling of blocked/unremediated existing revisions at activation and how operators see why a revision is refused and what is needed.
- Decide whether shadow mode is allowed only for diagnostic telemetry with no `verified_complete` labels or state.

**Options and consequences**
- Hard fail-closed cutover: strongest immediate enforcement; high risk of blocking legacy revisions lacking manifests/authorization.
- Scoped staged activation with explicit per-org/per-entry-point enforcement: contained blast radius; requires configuration and comprehensive entry-point coverage tests to avoid partial bypass.
- Shadow evaluation first: gathers verdict/reason distribution and fixture reality; must never mark unverified state as verified; adds instrumentation delay.
- Rollback must restore prior fail-closed behavior without leaving previously written `verified_complete` labels that no longer verify.

**Approved selection (2026-12-25):** Staged + shadow first (shadow diagnostics only — never `verified_complete`; then staged per-organization/per-entry-point enforcement; rollback stops new admissions without marking legacy verified).  
**Dependencies / blocking:** M5, M6; PD-01 auth availability; PD-05 legacy plan; PD-02/03/04 policy versions affect expected verdicts; deployment/operational ownership.  
**Owner:** Dushmilan.  
**Status:** APPROVED — direction and options selected (Dushmilan, 2026-12-25).

### 2.8 Frozen policy version artifacts (2026-12-25)

Owner Dushmilan's approved selections are frozen as content-addressed policy version artifacts under `docs/experiments/R-006-policy-versions/`. The freeze manifest is `docs/experiments/R-006-policy-versions/R-006-policy-versions-manifest.json` with aggregate freeze digest `sha256:13344db4edc5657bcf53d5a1a31f0f39501c4e30b91a870d400c910e0e8b9300`.

| Policy | Frozen artifact ID | Version | Artifact path | SHA-256 |
|---|---|---|---|---|
| PD-01 | `R006-POL-PD01-v1` | `1.0.0` | `docs/experiments/R-006-policy-versions/PD-01-identity-authorization-v1.json` | `c958de4e690ffeb6aa819cc58aa38be4cb50f6b642ca0eafd622d8c893fff286` |
| PD-02 | `R006-POL-PD02-v1` | `1.0.0` | `docs/experiments/R-006-policy-versions/PD-02-discovery-classification-v1.json` | `30fc9ce5f1ac99996f58ef9a5c24a7293be7b8ef457cdd28a8d9a6631ffff05d` |
| PD-03 | `R006-POL-PD03-v1` | `1.0.0` | `docs/experiments/R-006-policy-versions/PD-03-rule-registry-v1.json` | `9b354eb6e8eb4dc29af99a3ae974f173aa1cd19af8ac16635973ff1bda934bbd` |
| PD-04 | `R006-POL-PD04-v1` | `1.0.0` | `docs/experiments/R-006-policy-versions/PD-04-rename-equivalence-v1.json` | `0ec2aaf3ac734dd3f91ecd74a6c634d531d9a61c430499a3a5ba6e206a709cf2` |
| PD-05 | `R006-POL-PD05-v1` | `1.0.0` | `docs/experiments/R-006-policy-versions/PD-05-legacy-remediation-v1.json` | `10e9860b5623cdf4864ed7f4efebb187743ec0ce208691eca30adbb82511b3cf` |
| PD-06 | `R006-POL-PD06-v1` | `1.0.0` | `docs/experiments/R-006-policy-versions/PD-06-activation-shadow-v1.json` | `2b733fb76912f813c88ac1f1a972caa6fc4f36df62409961e0cbc6ce2a469746` |

Freeze record: `docs/experiments/R-006-policy-versions/README.md` (`sha256:029b49fa77452e790e93b9be9332c58834c456b5fc173c54c20a00b9fb58c41b`). Digests cover exact UTF-8 file bytes as recorded in the freeze manifest. These artifacts record policy semantics only: no authentication, projection, rule, validator, remediation, shadow, activation, schema, migration, gate, fixture, or test implementation is created by the freeze. M0–M6 implementation was separately authorized on 2026-12-25 (§4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`).

---

## 3. Convergence and next actions

- Workstream A and Workstream B are converged into this review package. Policy decisions PD-01–PD-06 are approved with selected options and frozen by owner Dushmilan (2026-12-25); M0–M6 implementation was separately authorized on 2026-12-25 (§4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`).
- Named owner for PD-01–PD-06: Dushmilan.

**Updated review state (2026-12-24)**

| Item | Status |
|---|---|
| PD-05 production census | Not applicable — no production dataset |
| Research/benchmark census | Complete |
| PD-01–PD-06 policy directions and option selections | Approved — Dushmilan (2026-12-25); concrete selections recorded in §2.1–§2.7 |
| Frozen policy versions | PD-01–PD-06 version `1.0.0` artifacts frozen 2026-12-25 (`docs/experiments/R-006-policy-versions/`; freeze digest `sha256:13344db4edc5657bcf53d5a1a31f0f39501c4e30b91a870d400c910e0e8b9300`) |
| PD-05 remediation strategy | Strategy C — hybrid remediation (selected 2026-12-25) |
| PD-01–PD-06 ownership | Assigned — Dushmilan |
| M0–M6 | Implementation authorized 2026-12-25 — Option C (M0–M6); M0–M6 implemented 2026-12-25 pending consolidated independent conformance review; deployment/activation separate |

**Review sequencing (discussion input preserved as decision rationale)**

1. **PD-05:** incorporate the research/benchmark/local census and compare the three remediation strategies (A reconstruct/migrate, B rediscover/reauthorize, C hybrid); resolve the strategy against pre-production lifecycle evidence. No production census is pending or possible.
2. **PD-01:** separate identity-substrate options from permitted operator roles. Its findings may affect the feasibility and cost of PD-05 strategies.
3. **PD-02/PD-03/PD-04:** resolve discovery inputs, derivation ownership, representation, and rename equivalence.
4. **PD-06:** evaluate activation, shadow verification, canary feasibility, rollback, and legacy backlog, including how newly introduced production/customer data is admitted at deployment.
5. **Checkpoint review:** resolve claim/consume, retry, crash recovery, revocation, and invalidation semantics, along with internal-turn checkpoint reuse and parallel setup-commit manifest membership.

**Closure criteria (architecture review policy criteria met 2026-12-25; implementation separately authorized for M0–M6 on 2026-12-25)**

| Area | Required outcome |
|---|---|
| Decision ownership | Named owner for each PD-01–PD-06 |
| PD-01 | Identity-substrate and operator-role decisions separated |
| PD-02 | Versioned discovery-input classification |
| PD-03 | Derivation ownership and representation decisions separated |
| PD-04 | Rename and move equivalence policy |
| PD-05 | Approved remediation strategy, justified by the research/benchmark/local census and pre-production lifecycle evidence (production census not applicable — no production dataset) |
| PD-06 | Activation, shadow verification, rollback, and legacy backlog policy |
| Checkpoint lifecycle | Finalized design semantics for claim/consume, retries, crashes, revocation, invalidation, pre-admission boundary, setup-commit manifest binding, promotion/release binding, and activation transition (implementation authorized for M0–M6 2026-12-25; M0 implemented pending independent conformance review; M1–M6 implemented 2026-12-25 pending consolidated independent conformance review) |

**Current closure status (2026-12-25):** decision ownership satisfied (Dushmilan); PD-01–PD-06 policy directions approved, concrete option selections recorded, and policy version/digest artifacts frozen by owner Dushmilan; architecture-review policy closure criteria met at the policy level. Implementation authorization for M0–M6 was separately granted by owner Dushmilan on 2026-12-25 (Option C; §4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review. Production deployment, enforcement activation, migration/backfill, and shadow-to-enforce promotion remain separately unauthorized.

**Three conditions remain distinct:**

1. Architecture review completed.
2. Policy decisions approved, recorded, and frozen as policy versions (PD-01–PD-06 directions and option selections recorded and version/digest artifacts frozen 2026-12-25).
3. Implementation separately authorized.

Completing the first two did not by themselves authorize M0–M6; a separate owner authorization was recorded on 2026-12-25 (§4.6).

**Boundaries the next review must keep explicit:** VEYRA Builder must prevent creation of unverified legacy states rather than rely on later repair; production census is NOT APPLICABLE — NO PRODUCTION DATASET; no production migration readiness or production backlog estimate is claimed; historical reconstruction preserves uncertainty (reconstructed identity or provenance is not reconstructed authorization); R-005 remains normative and legacy compatibility comes through remediation, not relaxed verification.

**Research conclusion to preserve:** a persisted decision is not necessarily an identified decision, a valid resolution, or an authorized decision. The legacy data contains records that look resolved under the old representation but cannot establish the guarantees required by R-005. This strengthens the R-005 verification contract and the R-006 architecture direction rather than justifying weakening either to accommodate legacy data. M0 primitive implementation evidence is recorded in `docs/experiments/R-006-M0-implementation-report.md` (2026-12-25; pending independent conformance review).

- PD-05 now includes a bounded read-only census of available research, benchmark, and local-development artifacts. That census is the only available empirical legacy-data evidence; the production census is NOT APPLICABLE — NO PRODUCTION DATASET, and PD-05 evidence requirements are scoped to the pre-production lifecycle and future data handling.
- M0–M6 implementation was separately authorized on 2026-12-25 (§4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`). Production deployment, enforcement activation, migration/backfill, and shadow-to-enforce promotion remain separately unauthorized. R-005 remains the normative oracle; R-004 remains `not_supported`; production carry-forward remains `not_evaluated`.

---

## 4. Next phase — formal architecture review (policies approved with selections; M0 implemented pending independent conformance review)

**Review framing (2026-12-24):** R-006 is approaching architecture-review completion. Do not expand its scope or run another broad research experiment. The next meaningful progress depends on obtaining real decision authority, not producing more documentation. The next phase is a structured governance review: assign an accountable owner to each policy; have each owner review its evidence, alternatives, consequences, and dependencies; record explicit approval, rejection, or requested revision; resolve cross-policy conflicts; freeze the accepted architecture and policy versions; then produce a separate implementation authorization proposal.

**Objective:** move from documenting the architecture review to freezing the selected policy versions and preparing a separate implementation authorization proposal. The proposal was prepared and, on 2026-12-25, owner Dushmilan authorized implementation of M0–M6 (Option C; §4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review.

### 4.1 Workstream 1 — Unblock review ownership

- Assign a named decision owner to PD-01 through PD-06 before treating any brief as ready for approval. One person may own multiple decisions, but ownership must be explicit.
- Define who can approve technical policy versus product/security policy.
- Record the decision authority and required evidence for each brief.
- Current status: decision owner for PD-01–PD-06 is **Dushmilan** (assigned 2026-12-25); all six policies APPROVED with option selections recorded and frozen as policy version/digest artifacts by owner 2026-12-25; implementation of M0–M6 separately authorized 2026-12-25 (§4.6); a separate approval authority was not named.

| Policy | Required evidence for approval (draft) |
|---|---|
| PD-01 | Identity/role inventory; identity-substrate options separated from operator-role policy; authorization-event persistence options |
| PD-02 | Versioned discovery-input classification catalog and invalidation semantics |
| PD-03 | Derivation-owner assignment; representation decision (versioned code registry vs declarative DSL/catalog) separated from ownership |
| PD-04 | Rename/move equivalence conditions, scope, and initial-version decision |
| PD-05 | Research/benchmark/local census evidence, pre-production lifecycle definition, and future production-data handling; remediation strategy justified only by that evidence (production census not applicable — no production dataset) |
| PD-06 | Activation, shadow verification, rollback, and legacy-backlog policy evidence |

**Owner assignment (recorded 2026-12-25)**

Evidence for PD-01–PD-06 is recorded in §2.2–§2.7. The named owner for all six policies is **Dushmilan**. On 2026-12-25 the owner approved all six policies, recorded the option selections in §2.1–§2.7, and froze them as policy versions in §2.8. Implementation of M0–M6 was separately authorized on 2026-12-25 (§4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`).

| Policy | Required authority to name owner | Owner | Decision status |
|---|---|---|---|
| PD-01 | Product/security/platform owner for identity + role policy | Dushmilan | APPROVED — options selected |
| PD-02 | Product/spec-policy owner + engineering owner | Dushmilan | APPROVED — options selected |
| PD-03 | Policy/product owner + engineering owner for rules/conflict groups | Dushmilan | APPROVED — options selected |
| PD-04 | Product/policy owner + engineering owner | Dushmilan | APPROVED — options selected |
| PD-05 | Product/operations/engineering owner for remediation + data handling | Dushmilan | APPROVED — options selected |
| PD-06 | Product/operations/engineering owner for rollout + legacy backlog | Dushmilan | APPROVED — options selected |

### 4.2 Workstream 2 — Parallel investigations

**PD-01 — identity and authorization** — can start now; read-only investigation started 2026-12-24 (evidence in §2.2). To investigate:
- Existing identity and role mechanisms.
- Authentication substrate options.
- Organization membership and permission models.
- Operator role requirements.
- Authorization-event persistence options.
- Keep identity infrastructure separate from which roles may authorize decisions.

Status: read-only investigation completed in brief — identity/role inventory, dependency/membership check (no auth libraries, no user/membership/permission tables, `argon2`/seed credential only for preview apps), and four identity-substrate option candidates plus separate role-policy options are recorded in §2.2. Owner Dushmilan; APPROVED with selections: S1 Builder-local operator credentials/sessions + single organization-owner authorizer (2026-12-25); implementation authorized for M0–M6 (2026-12-25; §4.6); M0 implemented pending independent conformance review, M1–M6 implemented 2026-12-25 pending consolidated independent conformance review.

**PD-05 — legacy remediation evidence** — production census NOT APPLICABLE — NO PRODUCTION DATASET. Instead, scope remediation around the actual pre-production lifecycle:
- Use the completed research/benchmark/local census as the only empirical legacy-data evidence (R-001–R-004 benchmark DBs, local development DB).
- Evaluate remediation tooling and cost against those datasets, not against an invented production population.
- Define how newly introduced production/customer data is handled at deployment: birth through the admission boundary, treatment of any imported legacy store under the chosen strategy, and visibility/blocking of unremediated revisions.
- If a pre-production or customer dataset is later created, census it read-only before consequential use and append the evidence.
- Do not claim production migration readiness or estimate a production legacy backlog; Strategy C selected 2026-12-25 is limited to the research/benchmark/local census and pre-production lifecycle evidence.

Status: research/benchmark census complete; production census not applicable; PD-05 APPROVED with selection: Strategy C — hybrid remediation (2026-12-25); owner Dushmilan; implementation authorized for M0–M6 (2026-12-25; §4.6); M0 implemented pending independent conformance review, M1–M6 implemented 2026-12-25 pending consolidated independent conformance review.

### 4.3 Workstream 3 — Policy selections completed

The 2026-12-25 owner selections answer the formerly open selection questions: PD-02 narrow allowlist with fail-closed unlisted fields; PD-03 versioned code-defined registry with Dushmilan as policy owner; PD-04 no semantic rename/move equivalence initially (fail closed, fresh resolution/authorization); PD-06 staged per-organization/per-entry-point activation with shadow diagnostics first.

Checkpoint lifecycle review is finalized in §1.4–§1.5 (one checkpoint per admitted operation; per-turn guard; retry/crash/revocation/pre-admission/setup-commit/promotion-release/activation semantics). Requirement enrichment remains a pre-admission model call that must move after the barrier; parallel setup commit is bound in the manifest via materialization digest + recorded commit SHA.

Status: completed read-only evidence for PD-01–PD-04 and PD-06 is recorded in §2.2–§2.4 and §2.7; PD-05 evidence/scope is complete in §2.6; checkpoint lifecycle is finalized in §1.4–§1.5. PD-01–PD-06 policy directions and option selections are APPROVED/recorded and frozen as policy version/digest artifacts by owner Dushmilan (2026-12-25; §2.8). Implementation of M0–M6 was separately authorized on 2026-12-25 (Option C; §4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review.

### 4.4 Workstream 4 — Converge into a policy review

The deliverable is one review package containing:
- Six evidence-backed policy briefs.
- Worker lifecycle and checkpoint semantics.
- Pipeline-mode invariance analysis.
- Available research/benchmark/local census and pre-production remediation impact (production census not applicable — no production dataset).
- Explicit decisions, owners, unresolved disagreements, and rationale.

Each policy ends in one of three states: **Approved** (owner explicitly accepts), **Rejected** (owner explicitly rejects), or **Open** (evidence or agreement remains insufficient). On 2026-12-25 owner Dushmilan approved PD-01–PD-06 and recorded the concrete option selections in §2.1–§2.7; implementation of M0–M6 was separately authorized on 2026-12-25 (§4.6); M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M1-implementation-report.md` through `R-006-M6-implementation-report.md`).

**Safeguard:** policy approval must not be taken to imply that the proposed design has been implemented or validated. C1–C6 still require independent conformance evidence after implementation; this review offers no implementation validation claim.

### 4.5 Immediate priority

1. Ownership and approvals recorded: Dushmilan owns PD-01–PD-06 and approved all six policies with option selections on 2026-12-25.
2. Frozen policy version/digest artifacts for the selected options are recorded in §2.8 and `docs/experiments/R-006-policy-versions/` (versioned discovery allowlist catalog, code-defined rule registry versions, auth/role policy and event schema, remediation policy, activation policy); the freeze itself started no implementation; M0 was implemented separately on 2026-12-25 pending independent conformance review.
3. The prevention principle is carried into the frozen policies: normal writes must never create unverified legacy states; remediation is limited to already-persisted artifacts; activation must not make legacy rows appear verified.
4. Implementation authorization proposal prepared at `docs/experiments/R-006-implementation-authorization-proposal.md`; on 2026-12-25 owner Dushmilan selected Option C — authorize implementation of M0–M6 (§4.6). M0–M6 were implemented on 2026-12-25 with evidence pending consolidated independent conformance review (`docs/experiments/R-006-M0-implementation-report.md`). Next: consolidated independent conformance review of M0–M6 evidence; C1–C6 still require independent conformance evidence before any validation claim.

### 4.6 Implementation authorization record (2026-12-25)

- **Proposal:** `docs/experiments/R-006-implementation-authorization-proposal.md`.
- **Decision owner:** Dushmilan.
- **Decision date/reference:** 2026-12-25, owner response "Authorize all" recorded as Option C.
- **Authorized:** implementation of milestones M0–M6 under the target architecture, frozen policy versions, locked constraints, and per-milestone exit/conformance evidence.
- **Authorized implementation surface:** components C1–C6 and schema/migrations/tests required by the M0–M6 milestone scopes, subject to R-005 remaining normative and unchanged.
- **Not authorized by this decision:** production deployment, enforcement activation, migration/backfill of existing data, shadow-to-enforce promotion, commits, pushes, and model calls; these require separate authorization. M0–M6 were implemented 2026-12-25 with evidence pending consolidated independent conformance review; no milestone is independently validated yet.
- **Status:** implementation authorized; M0–M6 implemented 2026-12-25 pending consolidated independent conformance review; deployment/activation separate.
