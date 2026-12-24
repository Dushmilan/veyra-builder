# R-006 Independent-Pass Conformance Review (M0–M6)

**Date:** 2026-12-25  
**Status:** review completed; open conformance findings; M0–M6 not independently validated  
**Reviewer:** OpenCode review pass (separate from milestone implementation; same agent, not a third-party certifier)  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Frozen policy pins:** PD-01–PD-06 `1.0.0` (unchanged)  
**Model / API calls:** none  

## Verdict

The implementation is substantial and its checked-in evidence is internally consistent: all manifest hashes verify, the R-006 test suite is 71/71, typecheck is clean, and the R-005 fixture runner remains 45/45.

Independent recomputation probes against the production verifier and stores found **open fail-open gaps** that are not covered by the current tests or the declarative fixtures (fixtures use opaque `digestRef` tokens). Because these gaps allow states that the R-005 contract requires to refuse (or allow policy bypasses), **M0–M6 cannot be marked independently validated as delivered**. See findings F-01–F-11 below.

| Milestone | Independent-pass result |
|---|---|
| M0 primitives | No open finding in RFC 8785/NFC/SHA-256/version catalog review |
| M1 model | Low parity observation (F-11); otherwise deterministic core matches §1/§5/§6/PD-02–PD-04 |
| M2 ledger store | Fails F-02 (revision content not bound to ledger normalized inputs); digest format gap also touches stored manifest digests (F-04) |
| M3 auth/events | Fails F-06 (verifier-branded context can be forged by spread); otherwise argon2id/session/event storage and immutability behave as claimed |
| M4 verifier | Fails F-01, F-03, F-04, F-05; fixture conformance 45/45 does not exercise these production recomputation paths |
| M5 checkpoints/barriers | Fails F-07, F-08, F-09, F-10; full-entry-point wiring exists but staged activation and lineage/guard edges are incomplete |
| M6 remediation/shadow/readiness | Fails F-07 (readiness self-attests shadow observation after direct enforce) and F-09 (activation transition retains usable claimed checkpoints) |

## Method and independent evidence

Read and cross-checked:

- `docs/experiments/R-005-verification-contract.md`, `R-005-fixtures/{base.json,cases.json,README.md}`
- `docs/experiments/R-006-policy-versions/PD-01..PD-06` and manifest
- `docs/experiments/R-006-{M0..M6}-implementation-report.md`, `R-006-consolidated-implementation-review.md`
- `lib/decision-state-primitives.ts`, `decision-state-model.ts`, `decision-ledger-store.ts`, `operator-auth.ts`, `decision-authorization.ts`, `decision-state-verifier.ts`, `r005-fixture-runner.ts`, `admission-checkpoint.ts`, `admission-state-loader.ts`, `admission-barrier.ts`, `decision-activation.ts`, `decision-remediation.ts`, `decision-shadow.ts`, `decision-activation-readiness.ts`, `production-carry-forward-harness.ts`, `db-transactions.ts`
- migrations `000022`–`000025`
- `worker/{generate,iterations,pipeline,release,publish,agent}.ts` wiring diffs
- `docs/experiments/R-006-manifest.json` (87 entries, 0 hash/byte mismatches; all 7 frozen policy-version file hashes match; R-005 contract/fixture hashes match R-005 manifest)

Commands run (DeepSeek selected by user for this session's test runs; no model calls executed):

- `npx vitest run lib/decision-state-primitives.test.ts lib/decision-state-model.test.ts lib/decision-state-verifier.test.ts lib/decision-state-clauses.test.ts lib/decision-ledger-store.test.ts lib/operator-auth.test.ts lib/admission-checkpoint.test.ts lib/admission-entry-points.test.ts lib/decision-m6.test.ts` — **9 files, 71 passed / 0 failed** (Node `v22.24.0` PATH for better-sqlite3)
- `npx tsc --noEmit` — clean
- Ad-hoc probes (temp scripts only, not added to repo):
  - Probe 1/9 (`r006-independent-probe.ts`): production `verifyDecisionState` on `customer_stated` decision with bogus `quoteContentDigest`; unknown `excludedFieldPolicy.policyVersion`
  - Probe 2 (`r006-independent-probe.ts`): viewer session context spread-cloned to `owner` role, passed to `recordAuthorizationEventForVerifiedPrincipal`
  - Probe 3 (`r006-independent-probe3.ts`): production document resolution `selected`/origin edited while digests and authorization event unchanged
  - Probe 4 (`r006-independent-probe4.ts`): direct `setEnforcementPhase("enforce")` with zero shadow diagnostics; `guardIterationModelTurn` with only `generateInitialVersion` enforced
  - Probe 5 (`r006-independent-probe5.ts`): brief revision content says USD, canonical ledger normalized inputs say EUR; admission state document evaluation
  - Probe 10/11 (`r006-independent-probe2.ts`): opaque non-`sha256` digests in production; missing `equivalencePolicyVersion`

## Open findings

### F-01 (High) Resolution content and origin are not bound to recomputed content digests

`lib/decision-state-verifier.ts` checks stored `resolution.resolutionContentDigest`, `questionPresentationDigest`, and `evidencePresentedDigest` only against the authorization event's stored arrays. It never recomputes them from the resolution content, question/options shown, evidence reference, or decision identity, and the ledger resolution document does not retain the full content needed to do so.

Probe 3: a production document admitted as `verified_complete` after changing `resolution.selected` from `USD` to `EUR` (and origin `inferred` → `baseline_derived`) in both ledger rows and snapshot while leaving all digests and authorization events unchanged. No reason class was emitted.

Contract: **ID-2** (editing resolution content, question/options, evidence reference, or identity invalidates prior authorization), **TRUST-3** (recompute from evidence, stored digests are evidence not authority), **AUTH-5**, **GATE-4/5**. Production mode currently certifies content it did not verify.

Recommended direction (not applied): canonicalize and recompute a defined resolution content digest including semantic identity, selected content, presentation/question data, and evidence reference; persist the minimum canonical payload required to recompute it; fail `R005_AUTHORIZATION_INVALID`/`R005_LEDGER_INTEGRITY` on mismatch.

### F-02 (High) Brief revision content is not bound to canonical ledger inputs

`saveDecisionLedger` receives caller-supplied `normalizedInputs` and `inputManifest` for a `revisionId`; it verifies the ledger's internal projection consistency but never checks them against the stored `customization_brief_revisions` description/blueprint. `loadAdmissionStateDocumentForOrganization` loads the latest revision's ledger without cross-checking revision content. The schema only binds `revision_id` by foreign key, not by content digest.

Probe 5: created a brief revision whose stored blueprint says `spec.app.currency = USD`, saved a canonical ledger for that revision with normalized inputs saying `EUR` plus matching resolution/grant, and loaded the admission state document. `verifyDecisionState` returned `admit` / `verified_complete` with zero reasons.

Contract: **PERSIST-1** (revision content and compatible ledger committed atomically), **INT-1/GATE-4** (representations of one ledger must agree), **GATE-2** (verification against exact current input manifest), **TRUST-3/4**. A ledger can certify different business inputs than the revision it is attached to.

Recommended direction (not applied): derive normalized inputs from the persisted revision content at write/load and compare digests; refuse mismatches as `R005_LEDGER_INTEGRITY`/`R005_INPUT_CHANGED`.

### F-03 (High) `customer_stated` quote content digest is not verified

In the verifier's `customer_stated` classification (`lib/decision-state-verifier.ts` lines 635–657), evidence is accepted when `matchesPinnedArtifact === true`, `sourceArtifactDigest === pinnedDiscovery.artifactDigest`, `quoteContentDigest` is a non-empty string, and the quote is a substring of `normalized.businessDescription`. The quote content digest is never recomputed or matched to the exact quote/segment.

Probe 1: production document with a valid quote substring and `quoteContentDigest = sha256:0000…` returned `admit` / `verified_complete`.

Contract: **AUTH-3** (evidence reference must resolve to exact supporting quote/segment in pinned artifact with content digest match), **INT-3**, **TRUST-3**. Any arbitrary digest value clears a blocking-required decision from authorization.

Recommended direction (not applied): define canonical quote segment digest representation, recompute it, and fail `R005_LEDGER_INTEGRITY` (plus authorization consequence as applicable) on mismatch.

### F-04 (Medium-High) Production digest format is not enforced on stored resolutions/events/manifest fields

R-005 **CANON-2** requires digest strings in `sha256:<64 lowercase hex>` form. Production verifier enforces this for `pinnedDiscovery.artifactDigest` only. It does not enforce it for resolution content/question-presentation/evidence-presented digests, authorization event digest arrays, conflict-group resolution digests, or `inputManifest.digest`.

Probe 10: production document admitted with `resolutionContentDigest: "not-a-sha256-digest"`, `questionPresentationDigest: "also-not-a-digest"`, `evidencePresentedDigest: "opaque-evidence-ref"`, matching event arrays, and `inputManifest.digest: "opaque-manifest-ref"`.

Contract: **CANON-2**, **CANON-3**; production mode claims strict digest handling in `R-006-M4-implementation-report.md`.

Recommended direction (not applied): centralize strict digest validation in production verification/adapters and fail `R005_SCHEMA_UNSUPPORTED` (or `R005_LEDGER_INTEGRITY` for malformed stored evidence) on non-conforming values.

### F-05 (Medium-High) Missing/unknown version pins accepted in production

- `verifyDecisionState` accepts a production document whose `versions` omit `equivalencePolicyVersion` (Probe 11 admitted with zero reasons); `assertSupportedDecisionStateVersions` treats that field as optional.
- `verifyDecisionState` and `computeDiscoveryInputProjection` accept an arbitrary `inputManifest.excludedFieldPolicy.policyVersion` string (Probe 9: `"unknown-policy-9.9.9"` admitted as `verified_complete`); catalog identity stays PD-02 default while version is caller-selected and only folded into a digest.
- `saveDecisionLedger` accepts a caller-supplied `inputManifest.digest` string without deriving/verifying it; combined with the verifier's acceptance, malformed manifest digests pass.

Contract: **CANON-3**, **FRESH-6**, PD-02 manifest binding (`policyVersionPinnedInAdmissionManifest`, catalogVersion `1.0.0`), PD-04 manifest binding (`equivalencePolicyVersionPinnedInAdmissionManifest`, version `1.0.0`), GATE-2/GATE-4.

Recommended direction (not applied): require explicit `equivalencePolicyVersion` in production documents, validate excluded-field policy/catalog versions against the supported catalog, and derive/validate `inputManifest.digest` canonically.

### F-06 (Medium-High) Verified principal context can be forged by spreading a genuine context

`lib/operator-auth.ts` brands `VerifiedPrincipalContext` with a module-private `VERIFIED_PRINCIPAL` symbol property. That property is enumerable on the returned frozen object, so `{ ...login.context, role: "owner", permissions: ["decision:authorize"] }` produces a new object that passes `isVerifiedPrincipalContext`/`assertVerifiedPrincipalContext`. `recordAuthorizationEventForVerifiedPrincipal` then trusts the clone's role/permission and records an immutable event with `actor_role = "owner"` without rechecking session/membership.

Probe 2: viewer operator authenticated, cloned context to `role: "owner"` and permission `decision:authorize`; `recordAuthorizationEventForVerifiedPrincipal` returned success and stored role `owner`.

The downstream verifier later recomputes principals from the database (`listOperatorPrincipals`) and would reject that event while the user remains viewer; if the viewer is later promoted to owner, the previously forged immutable event could become effective. Recording path violates PD-01/AUTH-7 (only server-verified permitted human operators may authorize) even before that.

Recommended direction (not applied): use a non-spreadable module-private WeakSet/class private brand, deep-freeze permission arrays, and re-verify session/membership/role at record time.

### F-07 (High policy / Medium current exposure) Staged enforcement can be activated without shadow diagnostics and without authentication

`setEnforcementPhase` is exported and accepts caller-supplied `actor`; it does not require an authenticated principal, an observed shadow phase, or a shadow-first path. `activateStagedEnforcement` checks shadow observation, but `setEnforcementPhase` provides a direct bypass; `assessActivationReadiness` also reports `shadowPhaseObserved: true` merely because a scope phase is `enforce`/`rolled_back` (or any scope is `shadow` with zero diagnostics).

Probe 4: zero shadow diagnostics; `setEnforcementPhase({ phase: "enforce", actor: "caller-supplied-actor" })` succeeded; `assessActivationReadiness` then reported `shadowPhaseObserved: true`, `activated: true`.

Contract: **PD-06** shadow diagnostics first / staged activation, activation event with policy/rule versions; PD-06 shadow mode "promotion from shadow to enforcement is an activation event"; the earlier consolidated review recorded the unauthenticated setter as a residual observation, but the readiness self-attestation and direct setter make pre-activation proof ineffective.

Current exposure is limited because default scopes remain `inactive` and no HTTP route exposes activation. It remains an open conformance gap because activation is a required policy boundary for any future enablement.

Recommended direction (not applied): make raw phase mutation internal to an authenticated activation service; require recorded shadow diagnostic telemetry before promotion; make readiness derive `shadowPhaseObserved` only from diagnostics/verified shadow phase, not from target phase alone.

### F-08 (Medium) Partial staged enforcement leaves the per-turn model guard inactive

`guardIterationModelTurn` considers enforcement active only when one of hardcoded entry points `runAgent`, `runPipeline`, `runIterationAsync`, `startIteration` is `enforce`/`rolled_back`. If an organization stages only `generateInitialVersion` (or only a resume/retry/override/promotion entry point), the guard returns `checked: false, allowed: true` for model turns, even though an admitted operation is running under an enforced scope. `generateInitialVersion`'s checkpoint also has `iterationId: null`, so it cannot satisfy a per-iteration turn guard.

Probe 4: with only `generateInitialVersion` enforced, `guardIterationModelTurn({ organizationId, iterationId: 777 })` returned `checked: false`, `allowed: true`.

Contract: **PD-06** per-turn guard before every model call and every state-changing transition; entry point coverage requires every operation in enabled scope to pass the shared barrier, no partial bypass. README/readiness describes staged per-entry-point activation; partial activation is tested as a valid state (`assessActivationReadiness` reports partial coverage), so enabled scopes must still guard their own model calls.

Recommended direction (not applied): activate per-turn guard whenever any generation-affecting scope is active, bind generation initial admission checkpoint/operation to the iteration created by its pipeline (or require/claim iteration checkpoint before any model call), and evaluate guard coverage across the full required entry-point set rather than four hardcoded names.

### F-09 (Medium) Activation transition does not invalidate claimed checkpoints and is not invoked by staged activation

`prepareActivationTransition` pauses running iterations and audits paused/escalated/queued iterations, but it never revokes existing claimed checkpoints, and `activeCheckpointsRetained` reports consumed checkpoint count rather than ensuring no reusable claims remain. `activateStagedEnforcement` does not call the transition at all. A previously claimed checkpoint remains `claimed` and `guardCheckpoint`/`guardIterationModelTurn` can reuse it after activation transition, contrary to "resuming requires fresh verification and a new checkpoint".

Contract: **PD-06** checkpoint lifecycle `activationTransitionForExistingIterations`: no existing iteration grandfathered; paused/drained work requires fresh verification/new checkpoint or retirement; rollback/activation retains lineage evidence but stops reuse.

Recommended direction (not applied): make activation transition part of the same staged activation transaction, revoke/drain claimed checkpoints for in-flight iterations while preserving lineage/audit rows, and test `guardCheckpoint` refusal after transition.

### F-10 (Low) Promotion refusal drops verification reason classes and lineage is not bound to current ledger digest

- `admitPromotionOrRelease` missing-lineage/missing-version-manifest failure builds a synthetic `VerificationResult` with `reasonClasses: [R005_LEDGER_INTEGRITY]` even when the loaded document also has other detected verification failures. **REASON-1** requires all detected reason classes in precedence order (diagnostics still retain verification entries, but the reason-class API surface drops them).
- `admitPromotionOrRelease` verifies the current document independently and records `lineageCheckpointId`/`lineageManifestDigest`, but never compares the current document's ledger digest (or manifest digest) to the lineage checkpoint's `ledgerDigest`/`manifestDigest`; it also accepts any same-org claimed/consumed checkpoint as lineage from direct callers. The production callers resolve the latest generation checkpoint, but the store API does not enforce the lineage relationship.

Contract: **REASON-1**, PD-06 `promotionAndReleaseBinding` / checkpoint lifecycle.

Recommended direction (not applied): merge verification reasons into the failure result in precedence order, and require lineage checkpoint entry point/lineage manifest/ledger digest compatibility with the verification being promoted.

### F-11 (Low) M1 rule-class parity with declared baseline

`lib/decision-state-model.ts` `assumptionClassForDecisionPath` maps workflow paths to `structural` rather than the baseline `status_transitions` (declared in PD-03 `RULE-ASSUMPTION-CLASS-BY-PATH` referencing `lib/app-spec-contract.ts:134-149`), and `isConsequentialPath` omits the baseline `spec.dashboards[` bracket form while including only `spec.dashboards` / `spec.dashboards.`. The wider `spec.entities.` and `spec.rules` prefixes are conservative enough for current fixture paths, but the declared baseline parity should be reconciled or the intentional mapping versioned/documented by the policy owner.

Contract: PD-03 rule-registry baseline references; FRESH-2 rule IDs/guards.

## Passed checks (evidence)

- M0 canonical JSON: UTF-16 key ordering, RFC 8785/ECMAScript number formatting, NFC normalization, lone-surrogate rejection, missing-vs-null, non-finite/`-0`/cyclic/sparse/accessor/symbol rejection, strict digest format, explicit version catalog all match their tests and inspection.
- M2 atomicity and immutability: `BEGIN IMMEDIATE` transactions, nested transaction handling, append-only triggers on ledger/decision/group/authorization/shadow/transition/activation tables, failure-injection rollback, legacy v8 read-only classification; 7/7 tests pass.
- M3 credential/session substrate: argon2id hashes, hashed session tokens, expiry/revocation, membership roles/permissions, caller actor/role/timestamp/resolvedBy rejection, strict event digest format on recording, immutable events; except F-06 verified-context forgery.
- M4 fixtures: 45/45 expected verdict/state/admitted/primary/required reasons match in fixture mode; clause suite 7/7; production positive document admitted with real SHA-256 digests; opaque digest in pinned artifact digest rejected; reason ordering and structured diagnostics verified.
- M5 automated coverage: full suite 71/71; checkpoint claim/refusal/conflict, manifest drift `R005_INPUT_CHANGED`, authorization revocation mid-pipeline, setup materialization/commit binding, promotion lineage binding, and entry-point refusal zero-side-effect tests pass.
- M6 legacy/shadow/harness: legacy categories/backlog visibility safe (no prose leak), shadow diagnostics append-only and side-effect-free, carry-forward harness reports `not_evaluated` without Next context or on action failure with no new revision, production carry-forward remains `not_evaluated`.
- Evidence integrity: `R-006-manifest.json` 87 entries verified with 0 mismatches; policy-version hashes and R-005 contract/fixture hashes unchanged; frozen pin versions verified.

## Residual boundaries preserved by this review

- No code, schema, migration, fixture, contract, or frozen policy versions were changed by the review.
- Default enforcement scopes remain `inactive`; no production deployment, activation, existing-data migration/backfill, shadow-to-enforce promotion, commits, pushes, or model calls were performed.
- R-005 remains the normative oracle and is unchanged; R-006 implementation remains under Option C authorization; production census remains NOT APPLICABLE — NO PRODUCTION DATASET; production carry-forward remains `not_evaluated`.
- Probe scripts were kept in `C:\Users\dushm\AppData\Local\Temp\opencode\` and are not repo artifacts.
- The five author-side review fixes are present and their regression tests pass, but they do not resolve F-01–F-11.

## Recommended next step

Owner decision required before any fix work: authorize conformance remediation for the findings above, then re-run independent probes plus the R-006 suite before claiming milestone validation. No commit, push, deployment, activation, migration/backfill, or model call is implied by this review.
