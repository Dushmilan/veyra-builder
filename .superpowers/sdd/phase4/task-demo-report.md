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
