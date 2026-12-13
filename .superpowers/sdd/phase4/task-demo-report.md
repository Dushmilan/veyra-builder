# Demo report — end-to-end customer loop (Alpha acceptance)

Repo: /home/dushmilan/Desktop/Veyra-builder, master. Fresh org slug `demo`.
Agent model: `opencode-go/muse-ember-1.1-free` (sandbox default; `BUILDER_AGENT_MODEL` unset — only model used).

## Manual DB writes: none

Every state change went through app entry points: `createOrgAction` /
`provisionOrg` / `validateCommit` / `recordVersion` / `publishVersion`
(bootstrap), specs HTTP API (`POST`+`PATCH /api/specs`), feedback via the
proxy `POST /__veyra/feedback`, `iterateAction`, `approveAction`,
`releaseAction`. Read-only SELECTs were used for evidence queries only.
Three product gaps the demo exposed were fixed in code (below), never in SQL.

## Per-step evidence

### 1. Infra (no restarts needed)
PG :5440 (`veyra-builder-postgres-1`), redis :6385 up; Builder Next :4001
and proxy `scripts/proxy.ts` :4000 already running (untouched). `:3000` /
`:18080` untouched; `acme` untouched (preview 200 before and after).

### 2. Provision → validate baseline → publish (v4)
- `createOrgAction` → `{"ok":true,"slug":"demo"}` (tokenBudget 2,000,000 via the form field).
- `provisionOrg("demo")` → dbName `bop_org_demo`, branch `org/demo`, ports api 8202 / web 3202.
- Baseline SHA `e34670a5ae6edbca0c0f6a50b0472f7bdcef78bb`; `validateCommit` →
  ok=true, 9/9 checks PASS (diff-guard, secret-scan, migration-safety,
  gofumpt, golangci-lint, go test, tsc, vitest, next build) in 15.8s.
- `recordVersion` → 4; `publishVersion` → `{apiPort:8202, webPort:3202}`;
  `GET org-demo.localhost:4000/` → 200; status route: activeVersion=4, budget 0/2,000,000.

### 3. Change-request spec (submitted)
- `POST /api/specs` {slug:demo, title:"Add a pricing section…"} → 201 `{"id":1}` (draft).
- `PATCH /api/specs` {id:1, status:"submitted", role:"customer"} → 200, status=`submitted`.

### 4. Iteration 1 — two failures, two code fixes, then success (v6)
- Feedback #2 via proxy (`{"id":2}`, stamped org=demo version=4). Iteration 1
  **failed**: `opencode run exited null (SIGKILL: budget kill?)` — the 50k
  default budget dies on cache-read accounting (one step logged
  `cache.read: 55156`). Feedback settled to `needs-clarification` (product design).
  → Fix `c8e7152`: `BUILDER_TOKEN_BUDGET` knob (`resolveIterationBudget`) + tests.
- Re-sent as feedback #3 (`BUILDER_TOKEN_BUDGET=2000000`). Iteration 2
  completed → v5 serving pricing, **but lineage was broken**: v5.commit_sha ==
  baseline `e34670a…` (agent exited 0 without committing; pipeline validated
  HEAD but published the dirty tree — approval/release would have frozen the
  wrong SHA). → Fix `a656f42`: `ensureCommitted` commit-on-behalf in
  `runAgent` + 3 tests. v5 remains in history, superseded in preview; never released.
- Feedback #4 → iteration 3 completed → **v6** @ `b5c12c09d2f688870a57ddfae9aebb5a6d68f5e0`
  ("veyra: agent changes (pipeline commit-on-behalf)"), tree clean. Preview
  serves Starter/Growth/Scale tiers.

### 5. Feedback round 2 (v7)
- Feedback #5 via proxy ("add footnote … Prices in USD, cancel anytime…").
  Iteration 4 completed → **v7** @ `64d19e2dc6d7dd27ba50c70f7659531c10895f53`.
  Preview serves the exact footnote string.

### 6. Approval gate (negative check, then approve)
- `releaseAction(demo, 7)` BEFORE approval → job 11 **failed**, payload error:
  `…(approval_required: missing, revoked, non-approved status, or invalidated…`;
  `prodStatus` null — nothing shipped.
- `approveAction(demo, 7)` → `{"ok":true,"approvalId":1}`.

### 7. Release (v0.1.0 live on prod)
- Release job 12 failed: `spawnSync pg_dump ENOENT` (this host has no
  postgresql-client; PG runs in the `veyra-builder-postgres-1` container).
  → Fix `aad90a6`: snapshot/restore stream via host binary when present,
  else `docker exec` in the PG container (`BUILDER_PG_CONTAINER`).
  (Earlier same-day fix `b0a056a` wired the real `defaultSpawnProd` +
  `applyMigrationsToDatabase` defaults the release path previously stubbed/threw on.)
- Retry: job 13 `done`; `prodStatus` = {version:7, releaseId:1, dbName:`bop_prod_demo`, status:active};
  row: api_port 8206, web_port 3206, frozen_commit_sha `64d19e2…`.
- Prod serving verified directly: `GET 127.0.0.1:8206/api/v1/readyz` → 200
  `{"status":"ready"}`; `GET 127.0.0.1:3206/` serves the v7 bundle incl. the footnote.
- Rollback smoke: not applicable — first-ever release has `prior_release_id`
  NULL, so rollback correctly refuses ("nothing to roll back to"); stack
  walk semantics are covered by the safety test suite.

## Code fixes committed during the demo
- `b0a056a` fix: wire real production spawn + migrations defaults (demo gap)
  — `prodSpawnPlan`/`defaultSpawnProd` (was unconditional throw),
  `applyMigrationsToDatabase`, checkout-anchored migrations, real rollback
  rebuild default, `NODE_ENV=production` in prod env. TDD: 5 new tests RED→GREEN.
- `c8e7152` fix: BUILDER_TOKEN_BUDGET knob for iteration budget (demo gap) + tests.
- `a656f42` fix: commit agent edits on behalf when HEAD does not move (demo gap) + tests.
- `aad90a6` fix: snapshot/restore via docker exec when host lacks pg client tools (demo gap).

Suite: `npx tsc --noEmit` clean; `npm test` → 329 passed, 4 failed — the 4
pre-existing `lib/seed.test.ts` role-drift failures (BASE-identical, untouched).

## Concerns
- Prod procs (api :8206, web :3206) are children of the short-lived demo
  driver process — orphaned and serving, but nothing supervises/restarts
  them (the daemon task remains unwired). Fine for the demo; not a prod topology.
- Prod host `app-demo.localhost` is not routed by the preview proxy
  (preview-only routing by design) — prod evidence is by direct port + row.
- v5 (lineage-broken) remains in version history; superseded in preview by
  v6/v7 and never released. Worth a repair note if history integrity matters.
- Agent turn 2 left `frontend/vitest.config.ts` modified + a new test file;
  committed via the pipeline fallback into v6. Release rebuilt the frozen
  checkout cleanly, so prod matches the recorded SHA.
- `BUILDER_PG_CONTAINER` defaults to the dev compose container name —
  documented dev-stack assumption in code; override via env elsewhere.
- Demo driver lived in `/tmp/opencode` (runtime only, uncommitted); all
  durable state is in builder.db / worktrees / PG as produced by the app.

---

# Fix round 1 (task-demo review — commits 9234c76, 3c4049f, bc3edee)

## I1 — moved-HEAD + dirty lineage hole: ADDRESSED (9234c76)
`ensureCommitted(worktree, env)` no longer takes `headBefore`: after every
agent turn it commits whenever the tree is dirty — agent never committed,
or committed then kept editing — so the recorded SHA's tree always equals
the tree preview built from (preview builds the live worktree; release
rebuilds the frozen SHA). Choice rationale: commit (not fail) in both
branches — the worktree is dedicated to this org's agent pipeline, so
anything dirty at turn end is turn output, and the validation gates still
judge the committed result; failing moved+dirty turns would churn
needs-clarification for harmless leftovers. The `git add -A` sweep facet
(the demo's vitest.config.ts observation) is inherent to that contract
and documented on the function.
Covering tests (`worker/agent.test.ts`): clean→HEAD untouched;
dirty-unmoved→commit; moved-clean→new HEAD; **new moved+dirty→leftovers
committed, tree clean, both contents present in the returned SHA tree**.
Command: `npx vitest run worker/agent.test.ts` → 19 passed.

## I2 — streamed snapshot durability + untested docker fallback: ADDRESSED (3c4049f)
`runPgToolStreamed` rewritten settle-once: success requires child exit 0
**and** the output WriteStream `finish` (awaited in the close handler);
`child.stdin`/`child.stdout`/output-file/input-file all wire `error` →
reject (+child kill); dump success now also requires a non-empty file
(`statSync.size > 0`, not mere `existsSync`). `runPgToolStreamed`,
`defaultSnapshotDb`, `defaultRestoreDb` exported for tests.
Covering tests (`worker/release-safety.test.ts`, fake `docker` node stub
on a stub-only PATH forcing the fallback hermetically): dump streams to a
complete file (exact length + marker) before resolving; restore streams
snapshot bytes through stdin intact (byte-equal capture); tool exit 3
rejects with the code surfaced. (The flush race fixed here is
timing-dependent, so no deterministic RED existed for the old resolve —
honest note; the other two tests guard the seams.)
Command: `npx vitest run worker/release-safety.test.ts` → 28 passed.

## I3 — unsupervised orphan prod procs: BOUNDED HARDENING DONE, supervisor OPEN (bc3edee)
Addressed within this round:
- `PreviewProc.pid` exposed (`lib/process.ts`); `defaultSpawnProd` persists
  per-port-pair pidfiles (`data/prod-pids/<api>-<web>.json`) with cmdline
  expectations (binary path / `next start -p <port>`) at spawn time.
- `stopOrphanedProdProcs(ports)`: kills only pidfile-known pids whose
  /proc cmdline matches (SIGTERM→poll→SIGKILL), unlinks the pidfile once
  ports are free; unknown binders untouched.
- Rollback reordered: retained-ports reconcile + `checkPortsFree` now run
  **before** `restoreDb` (restore-before-rebuild rationale unchanged), and
  the bad release's pidfile-known orphans are stopped pre-restore too. A
  `ports_not_free` refusal now leaves DB + pointer untouched (previously:
  restored data under the bad pointer).
- Bonus latent bug found by the new test: `ChildPreviewProc.stop()` hung
  forever on signal-killed children (`exitCode=null, signalCode≠null`
  missed the guard; `once("exit")` never fired) — fixed with signalCode
  checks + post-arm recheck. This also affected preview teardown paths.
Covering tests (`worker/release-safety.test.ts`): real bound-port sleeper
spawned via `spawnPreviewProc`, pidfile-recorded → stopped, port freed,
`proc.alive=false` (this test exposed the stop() hang); cmdline-mismatch
sleeper → never killed, still alive; rollback with taken retained ports →
rejects `ports_not_free` with `restoreDb` call count still 0.
**Open remainder (parked, with evidence):** a full supervisor — boot-time
reattach/respawn of recorded procs, health monitoring, restart-on-crash —
is the pre-existing daemon task and is NOT implemented here. Why it must
stay parked rather than half-built in one round: reattach would require
porting the in-process `runningProd` lifecycle to a daemon owning spawn
supervision across Builder restarts (spawn-on-behalf, pid ownership,
log capture — stdio is currently ignored), which is an architecture-level
change touching the daemon task's scope; the bounded hardening above
makes the reachable failure modes (orphan-blocked rollback, stale-proc
serving after driver exit) safe and testable without pretending to
supervise. Orphans from pre-fix releases have no pidfile: rollback then
refuses pre-restore (safe) instead of corrupting state.
Command: `npx vitest run worker/release-safety.test.ts` → 28 passed.

## Verification
- `npx tsc --noEmit` clean.
- `npm test` → 336 passed, 4 failed — only the pre-existing
  `lib/seed.test.ts` role-drift failures (untouched, unrelated).
- Amended-code suites: `worker/agent.test.ts` 19/19;
  `worker/release-safety.test.ts` 28/28; `worker/release.test.ts` green.

## Review open question 1 (driver invocation / knob restart)
Confirmed: the demo driver imported the server actions directly in its
own tsx process (the :4001 server was untouched), which is why
`BUILDER_TOKEN_BUDGET` took effect without a server restart.
`resolveIterationBudget()` reads `process.env` at each `startIteration`
call; in a long-lived server process the env is fixed at launch, so
operators must restart the Builder server for a knob change to apply.
