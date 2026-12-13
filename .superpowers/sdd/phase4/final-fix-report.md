# Final-review fix wave — I-1..I-5 (post a0e4db0)

Scope: exactly the five must-fix items from `final-review.md` (I-1..I-5).
I-6/I-7/I-8 and all minors untouched, per triage. TDD: 12 new tests written
first (all RED), then fixes; affected suites + full suite + `tsc` green.

Verification baseline: `npx tsc --noEmit` clean;
`npx vitest run` → 348 passed, 4 failed — the 4 failures are the documented
pre-existing `lib/seed.test.ts` baseline drift (FK on live PG, untouched files).

## I-1 — publishVersion live-worktree assertion

- `worker/publish.ts`: `assertLiveWorktree` runs in `runPublish` BEFORE
  port allocation/build — `git rev-parse HEAD == ctx.commitSha` AND
  `git status --porcelain` empty — and re-asserts HEAD immediately before
  `flipActiveVersion` (tearing down the new procs + leaving the previous
  version serving on refusal). Fail-closed: an unreadable worktree throws
  instead of publishing. Default reader is real git
  (`defaultReadWorktreeState`); injectable via new
  `PublishDeps.readWorktreeState(worktree, ctx)` for hermetic tests.
- `worker/iterations.ts` `setActiveVersion` passes the new
  `skipLiveWorktreeAssert: true`: revert re-serves a previously staged
  `releases/<v>` bundle verbatim (no live build), so the lineage break
  cannot occur there — and asserting live HEAD == an older version's SHA
  would make every real revert refuse.
- Tests (`worker/publish.test.ts`, "live worktree assertion (I-1)"): HEAD
  moved → refuse before build (build spy 0, previous still routed); dirty
  tree → refuse before build; HEAD moves during build → refuse before
  flip with both new procs stopped. All 12 `PublishDeps` test helpers
  across the suites gained the passing `readWorktreeState` stub (fake
  worktrees are not git repos; the default real-git path is exercised by
  a throwaway end-to-end check: clean+matching published, dirty refused,
  moved HEAD refused).

## I-2 — cache-aware iteration budget

- `worker/iterations.ts`: `DEFAULT_ITERATION_BUDGET` 50k → 500k
  (`resolveIterationBudget` fallback), so a fresh install's first real
  turn can complete at defaults.
- `worker/agent.ts` `parseExportParts`: new `inputExcludingCache` —
  subtracts `tokens.cache.read + cache.write` from input ONLY when input
  can contain them (`rawInput >= cacheTotal`). This covers the demo shape
  (cache.read 55156 inside input tripped the ticker) without corrupting
  the fixture shape (cache.read 3.6M reported outside input 531k, where
  subtraction would be wrong). Applied to inline child rows too.
- Tests: `worker/iterations.test.ts` budget default 500k
  (unset/empty/invalid); `worker/agent.test.ts` cache-inclusive input
  excluded (read-only and read+write cases) + outside-input shape kept
  intact (existing fixture test still passes unchanged).

## I-3 — sandbox fails closed without bwrap

- `lib/sandbox.ts`: `buildSandboxArgv` no longer silently returns a bare
  direct argv when bwrap is unavailable / the command is unresolvable —
  it throws `bwrap unavailable … refusing to run … unsandboxed`. The only
  escape is the explicit `VEYRA_SANDBOX=off` opt-in (`sandboxOff()`),
  which logs a loud WARNING and returns direct argv; `sandboxedArgv`
  applies the prlimit prefix in that retained fallback.
- `worker/agent.ts` (`spawnRun`, `exportSessionUsage`): in direct mode
  the allowlisted sandbox env (sandbox HOME, app-role DATABASE_URL,
  scoped-key env) rides the outer spawn instead of being dropped for the
  PATH-only env (which would fall back to host HOME/auth).
- Tests (`worker/sandbox.test.ts`, "bwrap unavailable fails closed"):
  throw from both `buildSandboxArgv` and `sandboxedArgv` (bogus
  `VEYRA_SANDBOX_BWRAP` + probe-cache reset); unresolvable command also
  fails closed; `VEYRA_SANDBOX=off` → wrapper `direct`, argv starts with
  `prlimit --as=…`, warning mentioning `VEYRA_SANDBOX=off` + unsandboxed.

## I-4 — scoped credential must not write through a symlink

- `lib/sandbox.ts` `writeScopedCredential`: `rmSync(dest, {force:true})`
  before `writeFileSync` — a pre-2.1 symlinked `auth.json` is replaced,
  never followed (rm on a symlink removes the link, not its target).
- `worker/agent.ts` m10 cleanup while there: `assertAgentCredential` doc
  no longer claims symlink auth (host credential is read in the parent,
  scoped 0600 copy injected); vestigial `const src = …; void src;` in
  `ensureAgentHome` removed.
- Test (`worker/sandbox.test.ts`): pre-seeded symlink to a two-provider
  host file → after write, dest is a regular 0600 scoped file and the
  host bytes are byte-identical.

## I-5 — per-org release/rollback serialization

- `worker/release.ts`: shared `prodOpLocks` set keyed by org slug
  (publish-lock precedent, keyed per org). Both `releaseToProduction`
  and `rollbackProduction` acquire it before any gate; a concurrent
  second op for the same org refuses immediately with
  `production release/rollback already in progress for org "…"`.
  Refuse (not queue): a double-fired release must surface, not silently
  re-ship a stale intent after waiting. Bodies moved unchanged into
  `*Locked` internals; lock released in `finally`;
  `__resetReleaseForTests` clears the set.
- Test (`worker/release.test.ts`): first release parked in its build →
  second release AND a rollback both reject `/already in progress/`;
  after the first completes, a later release proceeds normally.

## Evidence

- `npx tsc --noEmit` → exit 0.
- Affected suites (17 files incl. every `PublishDeps` helper site):
  218 passed.
- Full suite: 348 passed / 4 failed (pre-existing `lib/seed.test.ts`
  baseline drift only).
- I-1 real-git default path exercised end-to-end against a temp repo
  (throwaway script, not committed): clean+matching published; dirty and
  moved-HEAD refused with the new messages.

No agent/token spend: all tests stub `runAgent`/`publishVersion` deps or
the argv builders; no live model calls, no manual DB writes, localhost
only.
