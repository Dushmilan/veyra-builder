# VEYRA Builder Multi-Agent Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wrap the alpha loop with GLM-5.3 planning (read-only), Muse Ember implementing under a persisted task contract, and DeepSeek V4.1 Flash reviewing rendered screenshots — under a supervisor that gates every stage, caps corrections at two, and never serves an unreviewed candidate on the customer preview hostname.

**Architecture:** Stage-per-process. Each role is its own sandboxed `opencode run` (new `role` profiles on the existing runner) emitting one JSON artifact the orchestrator validates before the next stage. A shared `worker/pipeline.ts` drives `plan → implement → gates → stage → capture → review → promote` for both feedback iterations and first build, with write-ahead `iteration_stages` rows so a paused iteration resumes at the failed stage on explicit operator action.

**Tech Stack:** TypeScript throughout; Next.js 16, better-sqlite3, Playwright, `opencode run --auto --format json --standalone`, existing bwrap sandbox, token ledger, validation gates, and proxy.

**Spec:** `docs/superpowers/specs/2026-12-14-veyra-builder-multiagent-pipeline-design.md`

## Global Constraints

- All work lands in this repo (`veyra-builder`). The VEYRA baseline app repo is untouched.
- Planner/reviewer stages never write: worktree bound `--ro-bind`, no `DATABASE_URL` in agent env, no commit-on-behalf, HEAD asserted unchanged after the run. Only `role: "implement"` writes.
- Scope is enforced on the diff (new gate), not only clamped in the planner output. Frontend-only minus the protected list (`docs/BUILDER_PROTECTED_PATHS.md` equivalent already encoded in `lib/diffguard.ts`).
- Humans may override blocking *visual* defects with a recorded reason. No override path for protected-path, secret, migration-safety, scope, type, test, or build failures.
- Max 2 corrections per iteration (attempts 0, 1, 2). Escalation discards the candidate; the previously active preview keeps serving.
- Resume is explicit (operator action). Worker boot reconciles to `paused`; it never auto-reruns a stage.
- The candidate token header (`x-veyra-candidate`) is stripped before forwarding and never trusted for feedback org/version stamping.
- Existing gates, ledger, single-flight, and release safety are unchanged in behavior except where a task says so; the full vitest suite stays green after every task.

## Review Focus

- A DeepSeek review against a *wrong* org's candidate token (cross-org token) — expect rejection, never routing to another org's ports.
- A planner contract with `allowed_paths` outside `frontend/` or covering a protected path — expect clamp/regeneration, then the scope gate catching the implement diff anyway.
- A correction prompt that loses the defect ids or attempt count (silent scope drift) — expect the prompt builder test to pin both.
- Capture login against a preview whose seeded user differs (first build vs iteration) — expect failure as a paused iteration with a clear error, not a blank screenshot reviewed as valid.
- Escalation while a candidate is mid-stage (procs running) — expect procs stopped and active version untouched.

---

### Task 1: Spike — prove GLM plan + DeepSeek vision under the read-only sandbox

**Files:**
- Create: `worker/spike-pipeline.ts` (throwaway script, not shipped)
- Create: `docs/spikes/2026-12-14-pipeline-spike.md` (findings)

**Interfaces:**
- Consumes: existing `sandboxedArgv` (`lib/sandbox.ts`), `opencode run --file`.
- Produces: a recorded decision — DeepSeek-via-opencode `--file` works, or review must use a direct provider call. No production code.

- [ ] **Step 1: Write the spike script**

It runs, in order, with the real models and a throwaway read-only sandbox (worktree `--ro-bind`, env without `DATABASE_URL`):
1. `opencode run --model opencode-go/glm-5.3` with a prompt asking for a task-contract JSON for "add a project summary card to the dashboard"; assert the output parses as JSON with `allowed_paths`.
2. Capture one real screenshot of a running preview (reuse `captureScreenshot` path or a local dev server), then `opencode run --model opencode-go/deepseek-v4.1-flash --file <shot.png>` asking for a defect JSON; assert the model text references something actually visible in the image (e.g. a named heading), proving it read the image rather than hallucinating.
3. Print token usage from `opencode session export` for both.

- [ ] **Step 2: Run it**

Run: `npx tsx worker/spike-pipeline.ts`
Expected: both runs complete; outputs saved by the script to `docs/spikes/2026-12-14-pipeline-spike.md` with the visible-content assertion result.

- [ ] **Step 3: Record the decision**

In the spike report, state either "DeepSeek reads images via `--file` — Task 8 uses opencode" or "DeepSeek does not — Task 8 uses a direct provider API call shaped exactly as follows: [endpoint, auth env var name already present in host auth, usage fields to record]". Delete or keep `worker/spike-pipeline.ts` out of the shipped tree (move under `docs/spikes/` if kept).

- [ ] **Step 4: Commit**

```bash
git add docs/spikes worker/spike-pipeline.ts
git commit -m "docs: pipeline spike — GLM plan and DeepSeek vision proof"
```

---

### Task 2: Per-role model resolution (`lib/models.ts`)

**Files:**
- Create: `lib/models.ts`
- Test: `lib/models.test.ts`

**Interfaces:**
- Produces: `export type AgentRole = "plan" | "implement" | "review"`, `modelForRole(role: AgentRole, env?: NodeJS.ProcessEnv): string`, `assertModelId(id: string): void` (throws unless it matches `provider/model`).

- [ ] **Step 1: Write the failing test**

```ts
test("defaults per role", () => {
  expect(modelForRole("plan", {})).toBe("opencode-go/glm-5.3");
  expect(modelForRole("implement", {})).toBe("opencode-go/muse-ember-1.1-free");
  expect(modelForRole("review", {})).toBe("opencode-go/deepseek-v4.1-flash");
});
test("env overrides win", () => {
  const env = { BUILDER_PLANNER_MODEL: "openrouter/z-ai/glm-5.3" };
  expect(modelForRole("plan", env)).toBe("openrouter/z-ai/glm-5.3");
});
test("malformed id rejected", () => {
  expect(() => assertModelId("glm5")).toThrow(/provider\/model/);
});
```

- [ ] **Step 2: Run it, verify it fails**
Run: `npx vitest run lib/models.test.ts` — Expected: FAIL (module missing).

- [ ] **Step 3: Implement** `modelForRole` (env key per role: `BUILDER_PLANNER_MODEL`, `BUILDER_AGENT_MODEL`, `BUILDER_REVIEW_MODEL`; empty string = unset) and `assertModelId` (regex `^[^/\s]+/[^/\s]+(#\S+)?$`).

- [ ] **Step 4: Run tests** — `npx vitest run lib/models.test.ts && npx tsc --noEmit`. Expected: PASS, clean.

- [ ] **Step 5: Commit**
```bash
git add lib/models.ts lib/models.test.ts
git commit -m "feat: per-role model resolution for plan/implement/review"
```

---

### Task 3: Read-only + extra-bind sandbox profiles (`lib/sandbox.ts`)

**Files:**
- Modify: `lib/sandbox.ts` (`SandboxTarget`, `buildSandboxArgv`)
- Test: `worker/sandbox.test.ts` (existing) — extend

**Interfaces:**
- Produces: `SandboxTarget.worktreeReadOnly?: boolean`, `SandboxTarget.extraRwBinds?: string[]`, `SandboxTarget.extraRoBinds?: string[]`. Default false/empty = today's argv byte-for-byte.

- [ ] **Step 1: Write failing tests**

```ts
test("read-only worktree binds ro", () => {
  const { argv } = buildSandboxArgv({ worktree: "/wt", home: "/home", command: "true", cmdArgs: [], worktreeReadOnly: true });
  const i = argv.indexOf("--ro-bind", argv.indexOf("/wt") - 2);
  expect(argv.slice(argv.indexOf("/wt") - 2, argv.indexOf("/wt") + 1)).toEqual(["--ro-bind", "/wt", "/wt"]);
  expect(argv).not.toContain("--bind");
});
test("extra rw bind emitted after home", () => {
  const { argv } = buildSandboxArgv({ worktree: "/wt", home: "/h", command: "true", cmdArgs: [], extraRwBinds: ["/shots"] });
  expect(argv.slice(argv.indexOf("/shots") - 1, argv.indexOf("/shots") + 1)).toEqual(["--bind", "/shots"]);
});
```

- [ ] **Step 2: Run, verify fail.** Run: `npx vitest run worker/sandbox.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** in `buildSandboxArgv`: worktree bind becomes `--ro-bind` when `worktreeReadOnly`; then `extraRoBinds` (`--ro-bind` each), then home `--bind`, then `extraRwBinds` (`--bind` each). Keep net/order otherwise identical.

- [ ] **Step 4: Run tests** (existing sandbox suite must pass unchanged). Expected: PASS.

- [ ] **Step 5: Commit**
```bash
git add lib/sandbox.ts worker/sandbox.test.ts
git commit -m "feat: read-only worktree and extra-bind sandbox profiles"
```

---

### Task 4: Role-aware agent runner (`worker/agent.ts`)

**Files:**
- Modify: `worker/agent.ts` (`RunAgentArgs`, `AgentResult`, `runAgent`, `spawnRun` call site, new `parseRunOutputText`)
- Test: `worker/agent.test.ts` — extend

**Interfaces:**
- Consumes: `SandboxTarget` extensions (Task 3), `modelForRole`/`AgentRole` (Task 2).
- Produces:
  - `RunAgentArgs.role?: AgentRole` (default `"implement"`), `files?: string[]`, `iterationId?: number`, `attempt?: number`, `stage?: string`.
  - `AgentResult.finalText: string`, `AgentResult.role: AgentRole`.
  - `parseRunOutputText(stdout: string): string` — last assistant text from the JSONL stream (events with `type: "text"`/part text; fall back to the last `part.text`); throws when none.

- [ ] **Step 1: Write failing tests**

```ts
test("plan role binds worktree read-only and omits DATABASE_URL", async () => {
  // fake opencode binary records argv+env to a file the test reads
  await runAgent({ slug: "acme", prompt: "plan it", budget: 100_000, role: "plan" });
  const seen = readSeen();
  expect(seen.argv.join(" ")).toContain("--ro-bind");
  expect(seen.env.DATABASE_URL).toBeUndefined();
});
test("files are passed as --file before the prompt", async () => {
  await runAgent({ slug: "acme", prompt: "review", budget: 100_000, role: "review", files: ["/tmp/a.png"] });
  expect(readSeen().argv).toContain("--file");
});
test("parseRunOutputText returns last text part", () => {
  const out = '{"type":"text","part":{"text":"first"}}\n{"type":"text","part":{"text":"{\\"ok\\":true}"}}\n';
  expect(parseRunOutputText(out)).toBe('{"ok":true}');
});
test("plan role asserts HEAD unchanged", async () => {
  // fake binary that runs `git commit` inside the sandbox must fail the run
  await expect(runAgent({ slug: "acme", prompt: "x", budget: 100_000, role: "plan" })).rejects.toThrow(/read-only|HEAD/);
});
```

- [ ] **Step 2: Run, verify fail.** Run: `npx vitest run worker/agent.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement**
  - In `runAgent`: resolve `role` (default implement) and `model = args.model ?? modelForRole(role)`; `assertModelId(model)`.
  - Env: for plan/review, build the allowlisted env **without** `DATABASE_URL` (pass `undefined` through the existing `buildAgentEnv` path — add an internal option rather than changing its public signature for implement).
  - Sandbox: `spawnRun` gains opts `{ readOnly?: boolean; extraRwBinds?: string[] }` forwarded into `SandboxTarget`. Review passes `extraRwBinds: [reviewDir]` where `reviewDir = join(dataDir, "reviews", String(args.iterationId ?? 0), "attempt-" + (args.attempt ?? 0))` (mkdir first).
  - CLI: after `--model`, for each `args.files` entry push `--file`, path (throw if `!existsSync`); prompt stays last.
  - Capture HEAD before spawn via existing `gitHead`; after a plan/review run, if HEAD moved, throw `"<role> stage mutated the worktree (HEAD <before> -> <after>)"`.
  - Skip `ensureCommitted` for plan/review (their `commitSha` = unchanged HEAD).
  - `agent_runs` insert includes `stage`, `model`, `attempt`, `iteration_id` when columns exist (Task 5 migration runs first in test DBs via `runMigrations`; code must tolerate pre-migration by using the migrated columns only after `runMigrations()` is called at run start, as today).
  - Return `finalText: parseRunOutputText(stdout)`, `role`.

- [ ] **Step 4: Run tests + full agent suite.** Expected: PASS; implement-role behavior unchanged.

- [ ] **Step 5: Commit**
```bash
git add worker/agent.ts worker/agent.test.ts
git commit -m "feat: role-aware agent runner — read-only plan/review, --file, finalText"
```

---

### Task 5: Migration 000009 + stage persistence + iteration state machine

**Files:**
- Create: `migrations/000009_pipeline.sql`
- Create: `lib/pipeline-state.ts`
- Test: `lib/pipeline-state.test.ts`, extend `lib/db.test.ts`

**Interfaces:**
- Produces:
  - `ITERATION_STATUSES = ["queued","running","paused","escalated","completed","failed"]`
  - `ITERATION_TRANSITIONS: Record<IterationStatus, IterationStatus[]>` with `queued→running|failed`, `running→paused|escalated|completed|failed`, `paused→running|failed`, `escalated→running` (retry), terminal `completed|failed`.
  - `canTransitionIteration(from, to): boolean`, `transitionIteration(id, to, patch?): void` (throws on illegal).
  - `startStage(iterationId, attempt, stage): number` (inserts running `iteration_stages`, sets iteration `phase`), `passStage(stageId, artifact): void`, `failStage(stageId, error): void`, `resumePoint(iterationId): { attempt, stage } | null` (first non-passed stage of the current attempt, ordered plan→…→promote).

- [ ] **Step 1: Write failing tests**

```ts
test("illegal transition throws", () => {
  expect(() => transitionIteration(id, "completed")).toThrow(/queued -> completed/);
});
test("resumePoint returns first unpassed stage of current attempt", () => {
  // plan passed, implement failed at attempt 1 => {attempt:1, stage:"implement"}
});
test("one candidate version per environment may hold a token", () => {
  // two rows same env + same non-null review_token => throws
});
```

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement `000009_pipeline.sql`** exactly per spec (forward-only, `IF NOT EXISTS`/`ADD COLUMN` pattern of 000004):
  - `iteration_stages` table + indexes on `(iteration_id, attempt)`.
  - `customization_iterations` += `phase TEXT`, `attempt INTEGER NOT NULL DEFAULT 0`, `planner_spec_json TEXT`, `review_json TEXT`.
  - `preview_versions` += `state TEXT NOT NULL DEFAULT 'active'` (backfill: existing active rows are `active`; a row with `is_active=0` and no state history becomes `'superseded'` via `UPDATE ... SET state='superseded' WHERE is_active=0`), `review_token TEXT`, unique partial index `ON preview_versions(review_token) WHERE review_token IS NOT NULL`.
  - `review_captures` table per spec.
  - `agent_runs` += `stage TEXT`, `model TEXT`, `attempt INTEGER`.
  - `lib/pipeline-state.ts` implements the API above against `getDb()`.

- [ ] **Step 4: Run tests.** Expected: PASS; existing suites green.

- [ ] **Step 5: Commit**
```bash
git add migrations/000009_pipeline.sql lib/pipeline-state.ts lib/pipeline-state.test.ts lib/db.test.ts
git commit -m "feat: pipeline persistence — iteration stages, candidate versions, captures"
```

---

### Task 6: Task contracts + scope gate (`lib/contracts.ts`, `lib/diffguard.ts`)

**Files:**
- Create: `lib/contracts.ts`
- Modify: `lib/diffguard.ts` (add `changedPathsForSha`)
- Test: `lib/contracts.test.ts`, extend `lib/diffguard.test.ts`

**Interfaces:**
- Produces:
  - `interface TaskContract { objective: string; requirements: string[]; affectedPages: string[]; reuseComponents: string[]; allowedPaths: string[]; protectedPaths: string[]; exclusions: string[]; acceptanceCriteria: string[]; testRequirements: string[] }`
  - `validateTaskContract(input: unknown): TaskContract` — throws `Error("contract.<field>: ...")` on missing/wrong-typed fields; unknown fields ignored.
  - `clampTaskContract(c: TaskContract): TaskContract` — drop any `allowedPaths` entry not under `frontend/`, any entry matching a protected path, and any `exclusions` entry under `frontend/` that is also allowed (exclusion wins); always append the protected list to `protectedPaths`.
  - `matchesPathPattern(path: string, pattern: string): boolean` — `**` suffix (`frontend/src/**`) matches by prefix; exact string otherwise; pattern without trailing `/**` that is a directory prefix also matches (`frontend/src` matches `frontend/src/x.ts`).
  - `checkContractScope(changedPaths: string[], c: TaskContract): { ok: boolean; violations: { path: string; reason: string }[] }` — a path is allowed iff it matches some `allowedPaths` and no `exclusions` and is not protected; violation reasons: `"outside allowed_paths"`, `"excluded"`, `"protected path"`.
  - `changedPathsForSha(sha: string, baseRef?: string): string[]` in diffguard (name-only diff, reuse `checkDiff` internals).

- [ ] **Step 1: Write failing tests**

```ts
test("clamp drops backend and protected allowed paths", () => {
  const c = clampTaskContract(base({ allowedPaths: ["frontend/src/**", "backend/**", "frontend/next.config.ts"] }));
  expect(c.allowedPaths).toEqual(["frontend/src/**"]);
});
test("scope gate rejects backend change", () => {
  const r = checkContractScope(["backend/internal/x.go"], base({ allowedPaths: ["frontend/**"] }));
  expect(r.ok).toBe(false); expect(r.violations[0].reason).toMatch(/outside allowed_paths/);
});
test("exclusion wins over allow", () => {
  const r = checkContractScope(["frontend/src/auth/x.ts"], base({ allowedPaths: ["frontend/**"], exclusions: ["frontend/src/auth/**"] }));
  expect(r.violations[0].reason).toBe("excluded");
});
test("validate rejects missing acceptanceCriteria", () => {
  expect(() => validateTaskContract({ objective: "x" })).toThrow(/contract\.requirements/);
});
```

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement** per interfaces; reuse `isProtectedPath` from diffguard for the protected check and `splitStatements`/secret scans untouched.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
```bash
git add lib/contracts.ts lib/contracts.test.ts lib/diffguard.ts lib/diffguard.test.ts
git commit -m "feat: task contracts with diff scope gate"
```

---

### Task 7: Stage/promote split + candidate token routing (`worker/publish.ts`, `worker/proxy.ts`)

**Files:**
- Modify: `worker/publish.ts` (extract `stageCandidate`, `promoteCandidate`, `discardCandidate`; `publishVersion` becomes stage+promote for legacy callers)
- Modify: `worker/proxy.ts` (`routeForRequest`, strip token header)
- Test: extend `worker/publish.test.ts`, `worker/proxy-security.test.ts`

**Interfaces:**
- Produces:
  - `stageCandidate(versionId: number, deps?: PublishDeps): Promise<{ versionId: number; reviewToken: string; webPort: number; apiPort: number }>` — builds release, spawns api+web on allocated ports, waits readyz (existing publish internals), sets `state='candidate'` + random `review_token` (32 hex chars, `crypto.randomBytes(16)`), **no** flip, **no** stopping of the active version.
  - `promoteCandidate(versionId: number): Promise<void>` — clears token, sets `state='active'`, runs the existing flip (`flipActiveVersion` + `updateRoute`) and stops the previous version's procs.
  - `discardCandidate(versionId: number): Promise<void>` — stops the candidate procs, sets `state='discarded'`, clears token.
  - `routeForRequest(hostHeader: string, candidateToken?: string): RouteTarget | null` — token present: resolve only a `state='candidate'` row whose `review_token` equals it **and** whose environment host matches; mismatch/absent ⇒ normal `route(host)`. Never uses the TTL cache on the token path.
  - The proxy request handler strips `x-veyra-candidate` from forwarded headers (add to the untrusted-forward set) and passes it to `routeForRequest` only.

- [ ] **Step 1: Write failing tests**

```ts
test("staging never flips active", async () => {
  const v1 = await publishVersion(oldId);
  const staged = await stageCandidate(newId);
  expect(route("org-acme.localhost")?.version).toBe(oldId);
  expect(routeForRequest("org-acme.localhost", staged.reviewToken)?.version).toBe(newId);
});
test("wrong and cross-org tokens fall back to active", async () => {
  expect(routeForRequest("org-acme.localhost", "deadbeef")?.version).toBe(oldId);
  expect(routeForRequest("org-acme.localhost", tokenOfOrgB)).toBeNull(); // host/token mismatch: never B's ports
});
test("failed promote keeps previous active", async () => {
  await stageCandidate(brokenId);
  await expect(promoteCandidate(brokenId)).rejects.toThrow();
  expect(route("org-acme.localhost")?.version).toBe(oldId);
});
test("token header stripped before forwarding", () => {
  // fake upstream records headers; assert x-veyra-candidate absent
});
```

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement** by refactoring the current `runPublish` internals: split at the flip point (build+spawn+readyz = stage; flip+stop-old = promote). `publishVersion` = `stageCandidate` then `promoteCandidate` (keeps release.ts and existing tests working). Candidate rows keep `is_active=0`. Store candidate ports on the version row at stage time.

- [ ] **Step 4: Run publish + proxy suites.** Expected: PASS, legacy publish behavior unchanged.

- [ ] **Step 5: Commit**
```bash
git add worker/publish.ts worker/proxy.ts worker/publish.test.ts worker/proxy-security.test.ts
git commit -m "feat: candidate staging and token-gated preview routing"
```

---

### Task 8: Review capture worker (`worker/capture-review.ts`, `lib/review-captures.ts`)

**Files:**
- Create: `lib/review-captures.ts` (`recordCapture`, `capturesForVersion`, `referenceCapturesFor`)
- Create: `worker/capture-review.ts` (`captureReviewSet`, `defaultReviewTargets`, `resolveReviewTargets`)
- Test: `worker/capture-review.test.ts`

**Interfaces:**
- Produces:
  - `interface ReviewTarget { key: string; path: string }`
  - `DEFAULT_VIEWPORTS = [{width:1440,height:900},{width:390,height:844}]`
  - `defaultReviewTargets(slug: string): ReviewTarget[]` — dashboard, my-tasks, reports, first seeded list, settings (paths built from seeded ids via DB lookup; missing seed ⇒ `[]` with a logged warning, capture stage then fails with a clear error, not blank sheets).
  - `resolveReviewTargets(contract: TaskContract | null, slug: string): ReviewTarget[]` — non-empty `contract.affectedPages` replaces defaults; page keys map through the same id derivation, unknown key ⇒ skipped with warning recorded in the stage artifact.
  - `captureReviewSet(opts: { slug; versionId; attempt; targets; token; browserFactory?; login?: (page) => Promise<void> }): Promise<string[]>` — one authenticated context (seeded dev login, `SEED_DEV_PASSWORD` moved to `lib/dev-seed-credential.ts`, imported worker-side only), `extraHTTPHeaders: { "x-veyra-candidate": token }`, host = real preview host, writes `data/reviews/<versionId>/attempt-<n>/<key>-<w>x<h>.png`, records rows via `recordCapture`, returns paths. Kind `candidate`; on promote, pipeline re-labels that version's rows `reference` for the next review (Task 10).

- [ ] **Step 1: Write failing tests** (fake browser factory pattern from `worker/screenshots.test.ts`)

```ts
test("capture sends candidate header and records rows", async () => {
  const paths = await captureReviewSet({ slug: "acme", versionId: 9, attempt: 1, targets: [{key:"dashboard",path:"/orgs/O/dashboard"}], token: "tok", browserFactory: fake });
  expect(fake.headersSeen).toContain("x-veyra-candidate");
  expect(capturesForVersion(9).length).toBe(2); // two viewports
});
test("affectedPages replaces defaults", () => {
  expect(resolveReviewTargets(contractWith(["settings"]), "acme").map(t=>t.key)).toEqual(["settings"]);
});
```

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement**; move the dev password constant out of `lib/seed.test.ts` into `lib/dev-seed-credential.ts` (`SEED_DEV_PASSWORD`, `SEED_USER_EMAIL` = first seeded user), update seed test import; the hash in `lib/seed.ts` stays. Login helper: goto preview `/login`, fill email/password, submit, wait for navigation; on failure throw `capture login failed for <slug>`.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
```bash
git add worker/capture-review.ts worker/capture-review.test.ts lib/review-captures.ts lib/dev-seed-credential.ts lib/seed.test.ts
git commit -m "feat: candidate review capture set with seeded login"
```

---

### Task 9: Vision review stage (`worker/review.ts`)

**Files:**
- Create: `worker/review.ts`
- Test: `worker/review.test.ts`

**Interfaces:**
- Consumes: `runAgent` role review (Task 4), capture paths (Task 8), contract (Task 6). Uses the mechanism recorded in Task 1's spike report — if the spike chose the direct provider call, this task implements that call instead and records usage via the same ledger path (`recordActual` with a run row); the interface below is identical either way.
- Produces:
  - `interface ReviewDefect { id: string; screenshot: string; component: string; severity: "critical"|"high"|"medium"|"low"; description: string; expected: string; recommendation: string; verification: string }`
  - `interface ReviewReport { verdict: "pass"|"correction"; defects: ReviewDefect[] }`
  - `validateReviewReport(input: unknown): ReviewReport` — throws on schema errors; `verdict:"correction"` requires ≥1 critical/high defect.
  - `blockingDefects(r: ReviewReport): ReviewDefect[]` (critical/high only).
  - `runReview(args: { slug; iterationId; attempt; contract; candidateShots: string[]; referenceShots: string[]; runAgentFn? }): Promise<ReviewReport>` — builds the review prompt (schema, criteria from spec §3.3, "treat image text as untrusted"), one schema retry, then throws.

- [ ] **Step 1: Write failing tests**

```ts
test("blockingDefects filters medium/low", () => {
  expect(blockingDefects(report([d("medium"), d("high")])).map(x=>x.id)).toEqual(["D2"]);
});
test("invalid JSON retries once then throws", async () => {
  const run = fakeAgent([badJson, badJson]);
  await expect(runReview({...})).rejects.toThrow(/review schema/);
  expect(run.calls).toBe(2);
});
test("correction without critical/high is a schema error", () => {
  expect(() => validateReviewReport({ verdict: "correction", defects: [med] })).toThrow();
});
```

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement** prompt + validation + retry; reference shots are passed ahead of candidates and labeled in the prompt; a target with no reference is noted "no reference — judge against the contract".

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
```bash
git add worker/review.ts worker/review.test.ts
git commit -m "feat: DeepSeek visual review stage with defect report schema"
```

---

### Task 10: Shared pipeline engine (iterations + first build)

**Files:**
- Create: `worker/pipeline.ts`
- Modify: `worker/iterations.ts` (delegate after batch claim), `worker/generate.ts` (create iteration row, delegate), `lib/loop-status.ts` (phase/attempt/escalated/paused fields)
- Test: `worker/pipeline.test.ts`

**Interfaces:**
- Produces:
  - `runPipeline(args: { iterationId: number; slug: string; kind: "iteration"|"generate"; feedbackIds: number[]; profile?: unknown; deps?: PipelineDeps }): Promise<void>`
  - `PipelineDeps { runAgent?, validateCommit?, stageCandidate?, promoteCandidate?, discardCandidate?, captureReviewSet?, runReview?, diffStat? }` — all injectable, defaults real.
  - `resumeIteration(iterationId: number, deps?): Promise<void>` — reads `resumePoint`, transitions `paused→running`, continues from that stage in the current attempt.
  - `overrideEscalation(iterationId: number, actor: string, reason: string): Promise<void>` and `retryEscalated(iterationId: number): Promise<void>` (reopens linked feedback `needs-clarification→analyzing→accepted`, resets attempt to 0, transitions `escalated→running`, then `runPipeline`).

- Behavior per attempt (write-ahead stage rows at every step):
  1. **plan** (attempt 0 only; reuse stored contract on corrections): prompt = feedback batch or business profile, fenced "untrusted" treatment as in `buildIterationPrompt`; `validateTaskContract` → `clampTaskContract`; one schema retry; persist `planner_spec_json`.
  2. **implement**: prompt from contract (+ defects/gate failures on corrections, naming defect ids and attempt number). `runAgent` role implement.
  3. **gates**: `checkDiff` (protected/secret/migration) + `validateCommit` + scope gate (`checkContractScope(changedPathsForSha(sha), contract)`). Any failure ⇒ correction (below). No version row on gate failure.
  4. **stage**: `recordVersion`, then `stageCandidate`. Previous candidate (if any) discarded first.
  5. **capture**: `captureReviewSet` with the candidate token.
  6. **review**: `runReview`; persist `review_json`. Medium/low only ⇒ notes on iteration, proceed.
  7. **promote**: `promoteCandidate`; re-label this version's captures `kind='reference'`; feedback items `completed`; iteration `completed`.
  - Correction: `attempt < 2` ⇒ `attempt++`, next loop with the defect/gate list in the prompt. `attempt == 2` still failing ⇒ `discardCandidate`, iteration `escalated`, linked feedback `needs-clarification` with note = defect summary (existing `setItemNote`/`transitionFeedback` paths; `implementing→needs-clarification` already legal).
  - Stage infrastructure failures (agent crash, schema retry exhausted, capture login failure, budget kill) ⇒ stage row `failed`, iteration `paused`, error recorded. Feedback stays `implementing` (resume continues it).
  - Budget: each agent turn uses the existing reserve/kill via `runAgent`; a budget kill surfaces as a stage failure ⇒ `paused`.

- [ ] **Step 1: Write failing tests** (fake deps throughout; fake agent scripted per role)

```ts
test("gates fail twice then escalate; active untouched", async () => {
  // plan ok, implement ok, validateCommit fails x3 (attempts 0,1,2)
  await runPipeline(...);
  expect(iteration().status).toBe("escalated");
  expect(promoteCandidate).not.toHaveBeenCalled();
  expect(feedback(1).status).toBe("needs-clarification");
});
test("blocking defect produces correction prompt with defect id and attempt", async () => {
  // attempt0 review correction D7 -> attempt1 prompt contains "D7" and "attempt 1"
});
test("pass promotes and stores reference captures", async () => { ... });
test("crash after stage resumes at failed stage only", async () => {
  // capture throws attempt0 -> paused; resumeIteration -> implement not re-run, capture re-run
});
test("first build (no feedback) runs the same pipeline", async () => { ... });
test("override promotes past visual defects only, with reason recorded", async () => {
  await overrideEscalation(id, "op", "customer accepted layout");
  expect(stageArtifact(id, "override").reason).toBe("customer accepted layout");
});
```

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement.** Rewrite `runIterationAsync`'s body to claim items then call `runPipeline`; `generateInitialVersion` creates the iteration row (`kind='generate'` influence via empty `feedbackIds` + profile arg) and calls `runPipeline` instead of its inline agent→validate→publish sequence. Keep the existing public functions (`startIteration`, `waitForIteration`, `getGenerationStatus`) and their semantics. Extend `IterationSummary`/`OrgLoopStatus` with `phase`, `attempt`, `escalated`.

- [ ] **Step 4: Run pipeline + iterations + generate suites, then full suite.** Expected: PASS (existing assertions updated only where status names legitimately changed, each noted in the commit body).

- [ ] **Step 5: Commit**
```bash
git add worker/pipeline.ts worker/pipeline.test.ts worker/iterations.ts worker/generate.ts lib/loop-status.ts
git commit -m "feat: shared plan-implement-gate-review pipeline with corrections and escalation"
```

---

### Task 11: Operator surface — pause/resume, escalation, override

**Files:**
- Modify: `app/orgs/[slug]/` pages + server actions (existing patterns in `app/orgs/actions.ts`), `lib/loop-status.ts` (already extended in Task 10)
- Test: page/action tests beside existing `app/orgs/page.test.ts` pattern

**Interfaces:**
- Produces server actions: `resumeIterationAction(slug)`, `overrideEscalationAction(slug, reason)`, `retryEscalationAction(slug)` — each re-resolving org server-side from slug (never trusting client ids), calling Task 10 functions, and surfacing the defect report (from `review_json`) plus stage list in the org UI. Override button disabled unless the latest failure is visual-only; reason required (non-empty, ≥ 10 chars) or the action rejects.

- [ ] **Step 1: Write failing tests** for the three actions (validation + delegation with fakes): empty reason rejected; resume on a non-paused iteration rejected; override on a gate-failed iteration rejected.

- [ ] **Step 2: Run, verify fail.**

- [ ] **Step 3: Implement** actions + minimal UI sections (phase/attempt chip, stage list, defect list, Resume/Override/Retry controls) reusing existing page components/styles.

- [ ] **Step 4: Run tests + `tsc --noEmit`.** Expected: PASS.

- [ ] **Step 5: Commit**
```bash
git add app lib/loop-status.ts
git commit -m "feat: operator resume, escalation override and retry surface"
```

---

### Task 12: Acceptance + hardening

**Files:**
- Modify: `tests/acceptance.test.ts` (extend scenario), `worker/isolation.test.ts` (candidate-token cases)
- Test: `tests/acceptance.test.ts` (the test itself)

**Interfaces:**
- Produces: an end-to-end fake-model scenario: onboarding profile → plan (fake GLM) → implement (fake Muse, in-scope commit) → gates → stage → capture (fake browser) → review (fake DeepSeek: correction once, then pass) → promote → feedback → iteration → escalate → operator retry → pass → approve/release still works. Plus isolation assertions: candidate of org A unreachable from org B's host/token, active preview serving throughout.

- [ ] **Step 1: Write the failing acceptance additions.**

- [ ] **Step 2: Run, verify fail.** Run: `npm run test:acceptance`.

- [ ] **Step 3: Fix whatever the scenario exposes** (pipeline wiring only — no new features). Real-model smoke: run the Task 1 spike script again against the shipped `runAgent` roles and paste results into the spike doc.

- [ ] **Step 4: Run everything.** Run: `npm run test && npx tsc --noEmit` — Expected: all green.

- [ ] **Step 5: Commit**
```bash
git add tests worker/isolation.test.ts docs/spikes
git commit -m "test: multi-agent pipeline acceptance and candidate isolation"
```

---

## Self-Review

- **Spec coverage:** roles/models (§Models, Tasks 2/4/8/9), stage-per-process (§2, Task 4), review-before-publish (§3, Tasks 7/8), read-only plan/review (§4, Tasks 3/4), scope gate (§5, Task 6), two-correction escalation + visual-only override (§6, Tasks 10/11), explicit resume (§7, Tasks 5/10/11), first build on same pipeline (§8, Task 10), persistence (§Persistence, Task 5), capture targets + no-reference rule (§Capture, Task 8), artifact extraction + one schema retry (§Artifacts, Tasks 4/9/10), spike-first with provider-call fallback (§Verification, Tasks 1/9), acceptance (§Verification, Task 12). Baseline repo untouched (all tasks in this repo).
- **Step scan:** every step has one checkable result; code blocks appear only where they pin exact values (env keys, statuses, reasons, viewports). No step carries a second undecided decision — the one open mechanism (DeepSeek via opencode vs direct call) is resolved by Task 1 before Task 9 depends on it.
- **Type consistency:** `AgentRole`, `TaskContract`, `ReviewReport`, `ReviewDefect`, stage names (`plan|implement|gates|stage|capture|review|promote`), and function signatures are used identically in every task that references them.
- **Review Focus:** each of the five inputs is pinned by a named test — cross-org token (Task 7), out-of-frontend contract + scope gate (Task 6), defect id/attempt in correction prompt (Task 10), capture login failure ⇒ paused not blank (Tasks 8/10), escalation stops candidate procs (Tasks 7/10).
- **Proportion:** plan length is comparable to the spec; bodies are signatures + assertions, not transcripts.
