import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { getDb, runMigrations } from "../lib/db";
import { previewInternalToken } from "../lib/app-apply";
import {
  ensureSharedDeps,
  cloneSharedTree,
  frontendDirFor,
  lockfileHash,
  sharedDepsDirFor,
  type SharedDeps,
} from "../lib/deps";
import { dataDir, worktreePathFor } from "../lib/git";
import { allocatePorts } from "../lib/ports";
import {
  isPortFree,
  spawnPreviewProc,
  waitForReadyz,
  type PreviewProc,
  type Stoppable,
} from "../lib/process";
import { appDatabaseUrl, dbNameFor, envPrefixFor, redisUrl } from "../lib/provision";
import { updateRoute } from "./proxy";
import { assertVersionValidated, destructiveOverrideOf } from "./validate";
import {
  assertEntryPointProceed,
  enforcePromotionOrReleaseAdmission,
} from "../lib/admission-barrier";
import {
  latestAdmittedLineageCheckpoint,
  versionManifestDigestFor,
} from "../lib/admission-checkpoint";
import { loadAdmissionStateDocumentForOrganization } from "../lib/admission-state-loader";

/**
 * Task 6 atomic preview publish.
 *
 * Flow per version: `buildRelease` (go build + next build with the
 * per-version API_URL baked in — Next bakes it into
 * `.next/routes-manifest.json`, so a rebuild per version is expected, not
 * a bug) → start api+web procs on the next free ports → poll
 * `/api/v1/readyz` (PG + Redis + clean migrations) → flip `is_active` in
 * SQLite AND the in-memory route → stop the previous version's procs.
 *
 * Atomicity: the flip happens only after readyz passes. Any failure
 * before the flip throws with the previous version still active and the
 * just-started procs torn down.
 */

export interface VersionContext {
  versionId: number;
  envId: number;
  slug: string;
  host: string;
  commitSha: string;
}

/** Per-version compiled artifacts: `data/releases/<versionId>/`. */
export function releaseDirFor(versionId: number): string {
  if (!Number.isInteger(versionId) || versionId <= 0) {
    throw new Error(`invalid version id ${JSON.stringify(versionId)}`);
  }
  return join(dataDir(), "releases", String(versionId));
}

/** Resolve a version id to its org/env/host, throwing on unknown ids. */
export function getVersionContext(versionId: number): VersionContext {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT v.id AS versionId, v.environment_id AS envId, v.commit_sha AS commitSha,
              o.slug AS slug, e.host AS host
       FROM preview_versions v
       JOIN preview_environments e ON e.id = v.environment_id
       JOIN organizations o ON o.id = e.organization_id
       WHERE v.id = ?`
    )
    .get(versionId) as
    | { versionId: number; envId: number; slug: string; host: string; commitSha: string }
    | undefined;
  if (!row) throw new Error(`unknown preview version ${versionId}`);
  return row;
}

export type RunCmd = (
  cmd: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
) => void;

function defaultRunCmd(cmd: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  try {
    execFileSync(cmd[0], cmd.slice(1), { cwd, env, stdio: "pipe", timeout: 15 * 60_000 });
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: string };
    const out = [e.stdout?.toString() ?? "", e.stderr?.toString() ?? ""].join("\n").trim();
    throw new Error(`Command failed: ${cmd.join(" ")}${out ? `\n${out.slice(-2000)}` : ""}`);
  }
}

/**
 * Env keys safe to inherit into preview build/proc environments (the
 * worker/agent.ts allowlist precedent). Everything else in the Builder's
 * process.env — owner PG creds (BUILDER_PG*), a Builder DATABASE_URL,
 * MinIO/AWS secrets — is dropped; preview-specific values are set
 * explicitly by the caller. PATH stays so `go`/`next` resolve.
 */
const PREVIEW_SAFE_ENV_KEYS = new Set([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LANGUAGE",
  "TZ",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_ENV",
]);

/** Minimal inherited env for preview builds and procs: allowlist only. */
export function safeBaseEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of PREVIEW_SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env as NodeJS.ProcessEnv;
}

/**
 * Dedicated HOME + warm Go caches for preview builds and procs. Go and
 * Next need a writable HOME (GOCACHE, telemetry); the operator HOME is
 * off-limits because it holds the opencode credential, and an unset HOME
 * makes `go build` fail outright. Module/build caches point at the
 * operator's warm shared caches (content-addressed module zips only, no
 * secrets) so every version doesn't re-download the world.
 */
export function buildHomeDir(): string {
  const dir = join(dataDir(), "build-home");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function buildEnvExtra(): NodeJS.ProcessEnv {
  const goPath = process.env.GOPATH ?? join(homedir(), "go");
  const env: Record<string, string> = {
    HOME: buildHomeDir(),
    // Production builds AND production serving: the Builder dev server's
    // NODE_ENV=development must never leak in (Next refuses to build, and
    // `next start` must serve the production bundle). This overrides the
    // allowlisted NODE_ENV from safeBaseEnv.
    NODE_ENV: "production",
    GOPATH: goPath,
    GOCACHE: process.env.GOCACHE ?? join(homedir(), ".cache", "go-build"),
    GOMODCACHE: process.env.GOMODCACHE ?? join(goPath, "pkg", "mod"),
  };
  return env as NodeJS.ProcessEnv;
}

/**
 * PATH with the worktree's own toolchain first. The Builder's PATH can
 * resolve a *different* Next.js (its own node_modules) than the one
 * pinned by the code under build — a version skew that breaks the build
 * in ways the pinned version never would. Binaries absent from the
 * checkout fall through to the inherited PATH as before.
 */
export function toolchainPath(worktree: string, basePath: string | undefined): string {
  const ownBin = join(worktree, "frontend", "node_modules", ".bin");
  return `${ownBin}${delimiter}${basePath ?? ""}`;
}

export interface BuildReleaseOptions {
  /** API port baked into the web build as API_URL (per-version, not shared). */
  apiPort?: number;
  runCmd?: RunCmd;
  /**
   * Shared-deps installer (default: the real `ensureSharedDeps`).
   * Injectable so unit tests stay hermetic (no npm/network).
   */
  ensureDeps?: (worktree: string) => SharedDeps | null;
}

/**
 * Compile one version: shared-deps ensure → `go build -o
 * releases/<v>/api ./cmd/api` (cwd `<worktree>/backend`) → `next build`
 * (cwd `<worktree>/frontend`) with `NEXT_PUBLIC_VEYRA_PREVIEW=1`
 * (env-gates the feedback overlay) and `API_URL=http://127.0.0.1:<apiPort>`
 * baked in → stage the web bundle into `releases/<v>/web/`. Returns the
 * release dir. Any failure removes the partial release dir (a stale `api`
 * binary must never look like a releasable artifact).
 */
export async function buildRelease(
  worktree: string,
  versionId: number,
  opts: BuildReleaseOptions = {}
): Promise<string> {
  const ctx = getVersionContext(versionId);
  const run = opts.runCmd ?? defaultRunCmd;
  const apiPort = opts.apiPort ?? allocatePorts(ctx.slug, "preview").apiPort;
  const releaseDir = releaseDirFor(versionId);
  mkdirSync(releaseDir, { recursive: true });
  try {
    // Fresh orgs that never ran an agent have no frontend/node_modules —
    // without this `next build` resolves the wrong Next (or none at all).
    // No-op when the checkout has no frontend package (unit fixtures).
    const shared = (opts.ensureDeps ?? ensureSharedDeps)(worktree);
    run(["go", "build", "-o", join(releaseDir, "api"), "./cmd/api"], join(worktree, "backend"), {
      ...safeBaseEnv(),
      ...buildEnvExtra(),
      PATH: toolchainPath(worktree, safeBaseEnv().PATH),
    });
    run(["next", "build"], join(worktree, "frontend"), {
      ...safeBaseEnv(),
      ...buildEnvExtra(),
      PATH: toolchainPath(worktree, safeBaseEnv().PATH),
      NEXT_PUBLIC_VEYRA_PREVIEW: "1",
      API_URL: `http://127.0.0.1:${apiPort}`,
    });
    stageWebRelease(worktree, releaseDir, shared?.nodeModules ?? null);
  } catch (err) {
    rmSync(releaseDir, { recursive: true, force: true });
    throw err;
  }
  return releaseDir;
}

/**
 * Stage a self-contained web bundle: copy `.next/`, `public/` (when the
 * checkout has one), the Next config and `package.json` into
 * `releases/<v>/web/`, and hardlink-clone the shared install into
 * `web/node_modules`. The preview web proc serves from here (`next start` with
 * cwd=`releases/<v>/web`), so a rebuild of the worktree can never clobber
 * a live version and two versions coexist on disk.
 *
 * `sharedNodeModules`: `undefined` resolves via `ensureSharedDeps`
 * (stamp hit on the real path — the build just ensured it); `null` skips
 * the symlink (unit fixtures with a stubbed `next build`).
 */
export function stageWebRelease(
  worktree: string,
  releaseDir: string,
  sharedNodeModules?: string | null
): string {
  const frontend = frontendDirFor(worktree);
  const built = join(frontend, ".next");
  if (!existsSync(built)) {
    throw new Error(`stageWebRelease: no .next build output in ${frontend} (run next build first)`);
  }
  const pkg = join(frontend, "package.json");
  if (!existsSync(pkg)) {
    throw new Error(`stageWebRelease: no package.json in ${frontend}`);
  }
  const webDir = join(releaseDir, "web");
  mkdirSync(webDir, { recursive: true });
  cpSync(built, join(webDir, ".next"), { recursive: true });
  copyFileSync(pkg, join(webDir, "package.json"));
  for (const cfg of ["next.config.ts", "next.config.js", "next.config.mjs"]) {
    const src = join(frontend, cfg);
    if (existsSync(src)) {
      copyFileSync(src, join(webDir, cfg));
      break;
    }
  }
  const pub = join(frontend, "public");
  if (existsSync(pub)) cpSync(pub, join(webDir, "public"), { recursive: true });
  const shared = sharedNodeModules === undefined ? ensureSharedDeps(worktree)?.nodeModules ?? null : sharedNodeModules;
  // Hardlink clone, not a symlink: `next start` resolves through the same
  // Turbopack hermeticity rule as `next build` (see cloneSharedTree).
  if (shared) cloneSharedTree(shared, join(webDir, "node_modules"));
  return webDir;
}

export interface VersionPorts {
  apiPort: number;
  webPort: number;
}

/**
 * Next free port pair at/above the org's allocated base. The old version
 * still occupies its ports until after the flip, so every publish scans
 * upward — the exact bound pair is persisted on the version row at flip
 * time (see flipActiveVersion) so route() survives a Builder restart.
 */
export async function findVersionPorts(
  slug: string,
  isFree: (port: number) => Promise<boolean> = isPortFree
): Promise<VersionPorts> {
  const base = allocatePorts(slug, "preview");
  for (let k = 0; k < 1000; k++) {
    const apiPort = base.apiPort + k;
    const webPort = base.webPort + k;
    if (await isFree(apiPort)) {
      // Probe the web port only after the api port is free so a taken api
      // port short-circuits without a second syscall.
      if (await isFree(webPort)) return { apiPort, webPort };
    }
  }
  throw new Error(`no free preview port pair for org ${JSON.stringify(slug)}`);
}

export interface SpawnPreviewOpts {
  releaseDir: string;
  worktree: string;
  apiPort: number;
  webPort: number;
  env: NodeJS.ProcessEnv;
}

export type SpawnPreviewFn = (
  kind: "api" | "web",
  opts: SpawnPreviewOpts
) => Promise<Stoppable> | Stoppable;

/** Runtime env for the preview procs: allowlisted base + app-role creds only, never owner. */
export function previewEnvFor(slug: string, apiPort: number, webPort: number): NodeJS.ProcessEnv {
  const base = safeBaseEnv();
  return {
    ...base,
    ...buildEnvExtra(),
    // `next start` must resolve the org's pinned Next from the shared
    // content-addressed store — never the worktree's node_modules (a
    // rebuild wipes it; two versions cannot share it) and never the
    // Builder's own.
    PATH: previewToolchainPath(slug, base.PATH),
    DATABASE_URL: appDatabaseUrl(dbNameFor(slug)),
    VEYRA_ENV_PREFIX: envPrefixFor(slug),
    REDIS_URL: redisUrl(),
    // The Web proc's Next rewrite fronts the API on the same host: the
    // browser's Origin names the web port while the API sees its own, so
    // the SameOrigin check must compare against X-Forwarded-Host.
    TRUST_PROXY_HEADERS: "1",
    // Shared with the pipeline's candidate app-spec apply call
    // (lib/app-apply.ts); never used by browsers.
    VEYRA_INTERNAL_TOKEN: previewInternalToken(),
    API_URL: `http://127.0.0.1:${apiPort}`,
    NEXT_PUBLIC_VEYRA_PREVIEW: "1",
    PORT: String(apiPort),
    WEB_PORT: String(webPort),
  };
}

/**
 * PATH with the shared-deps `.bin` first (the lockfile-pinned Next).
 * Falls back to the inherited PATH when the worktree has no frontend
 * package (unit fixtures) — never to the worktree's own node_modules.
 */
export function previewToolchainPath(slug: string, basePath: string | undefined): string {
  try {
    const frontend = frontendDirFor(worktreePathFor(slug));
    if (existsSync(join(frontend, "package.json"))) {
      const sharedBin = join(sharedDepsDirFor(lockfileHash(frontend)), "node_modules", ".bin");
      return `${sharedBin}${delimiter}${basePath ?? ""}`;
    }
  } catch {
    // Unreadable manifests — fall through to the bare inherited PATH.
  }
  return `${basePath ?? ""}`;
}

function defaultSpawnPreview(kind: "api" | "web", opts: SpawnPreviewOpts): PreviewProc {
  if (kind === "api") {
    return spawnPreviewProc({
      cmd: join(opts.releaseDir, "api"),
      args: [],
      cwd: opts.worktree,
      env: { ...opts.env, PORT: String(opts.apiPort) },
    });
  }
  return spawnPreviewProc({
    cmd: "next",
    args: ["start", "-p", String(opts.webPort)],
    // Serve the staged per-version bundle — never the worktree, whose next
    // `next build` would overwrite the live `.next` in place.
    cwd: join(opts.releaseDir, "web"),
    env: { ...opts.env, PORT: String(opts.webPort) },
  });
}

export interface PublishDeps {
  buildRelease?: (worktree: string, versionId: number) => Promise<string>;
  worktreeFor?: (slug: string) => string;
  findPorts?: (slug: string) => Promise<VersionPorts>;
  spawnPreview?: SpawnPreviewFn;
  waitReady?: (url: string) => Promise<void>;
  /**
   * Human opt-in for versions whose validation passed via an explicit
   * destructive-migration override. Default false: auto-publish refuses.
   * A caller passing true asserts a human reviewed the override reason
   * recorded on the version's validation_result.
   */
  allowDestructiveOverride?: boolean;
  /**
   * Live-worktree reader for the I-1 assertion: returns the worktree's
   * HEAD and `git status --porcelain` output. Default: real git in the
   * worktree (fail-closed — an unreadable worktree refuses the publish).
   * Injectable so unit tests stay hermetic (fake worktrees are not repos).
   */
  readWorktreeState?: (worktree: string, ctx: VersionContext) => { head: string; porcelain: string };
  /**
   * Skip the live-worktree HEAD/clean assertion. ONLY for artifact-reuse
   * paths that never build the live tree (setActiveVersion re-serves a
   * previously staged releases/<v> bundle) — the lineage break the
   * assertion guards against cannot occur when nothing is rebuilt.
   */
  skipLiveWorktreeAssert?: boolean;
}

export interface PublishResult {
  releaseDir: string;
  apiPort: number;
  webPort: number;
}

/** Live procs keyed by version id; publish stops the previous entry post-flip. */
const running = new Map<number, { api: Stoppable; web: Stoppable }>();

/**
 * Per-environment in-process publish locks. Two overlapping publishes for
 * the same env would both pass readyz and flip — last-flip-wins with
 * orphaned or wrongly-stopped procs — so the second waits for the first
 * instead of racing it. Keyed by environment: different orgs still
 * publish concurrently.
 */
const publishLocks = new Map<number, Promise<void>>();

export function __resetPublishForTests(): void {
  running.clear();
  publishLocks.clear();
}

/**
 * Flip `is_active` to `versionId` inside one transaction (one active/env)
 * and persist the actually bound ports on the version row, so the
 * route() DB fallback resolves exact ports after a Builder restart.
 * Callers must hold the env's publish lock: `prev` is read outside the
 * transaction, which is only safe when same-env publishes serialize.
 */
function flipActiveVersion(ctx: VersionContext, ports: VersionPorts): { previous: number | null } {
  const db = getDb();
  const prev = db
    .prepare("SELECT id FROM preview_versions WHERE environment_id = ? AND is_active = 1")
    .get(ctx.envId) as { id: number } | undefined;
  const tx = db.transaction(() => {
    // Only the live active row is demoted — candidate rows of other
    // versions keep their state. The promoted row becomes the single
    // 'active' and its review token is cleared in the same transaction.
    db.prepare(
      "UPDATE preview_versions SET is_active = 0, state = 'superseded' WHERE environment_id = ? AND is_active = 1 AND id <> ?"
    ).run(ctx.envId, ctx.versionId);
    const res = db
      .prepare(
        "UPDATE preview_versions SET is_active = 1, state = 'active', review_token = NULL, api_port = ?, web_port = ? WHERE id = ?"
      )
      .run(ports.apiPort, ports.webPort, ctx.versionId);
    if (res.changes !== 1) throw new Error(`cannot activate preview version ${ctx.versionId}`);
  });
  tx();
  return { previous: prev && prev.id !== ctx.versionId ? prev.id : null };
}

/**
 * Read the recorded validation_result for one version and return the
 * destructive-override reason when its migration-safety gate passed via
 * explicit override, else null. Legacy/unparseable rows yield null.
 */
export function destructiveOverrideForVersion(versionId: number): string | null {
  runMigrations();
  const row = getDb()
    .prepare("SELECT validation_result FROM preview_versions WHERE id = ?")
    .get(versionId) as { validation_result?: string | null } | undefined;
  if (!row?.validation_result) return null;
  try {
    return destructiveOverrideOf(JSON.parse(row.validation_result as string) as {
      checks?: { name: string; destructiveOverride?: string }[];
    });
  } catch {
    return null;
  }
}

/**
 * Refuse auto-publish of override versions: throws naming the recorded
 * reason and the human step, unless the caller explicitly opted in.
 */
export function assertNoPendingDestructiveOverride(versionId: number, allowed: boolean): void {
  if (allowed) return;
  const reason = destructiveOverrideForVersion(versionId);
  if (reason !== null) {
    throw new Error(
      `refusing auto-publish of version ${versionId}: validation passed with an explicit destructive-migration override (${reason}) — a human must review the migration and re-run publish with allowDestructiveOverride: true`
    );
  }
}

export interface StageCandidateResult {
  versionId: number;
  reviewToken: string;
  webPort: number;
  apiPort: number;
}

interface StagedLockResult {
  releaseDir: string;
  apiPort: number;
  webPort: number;
  reviewToken: string;
}

/**
 * Validation + destructive-override gates shared by publishVersion and
 * stageCandidate (`assertVersionValidated` closes the Phase 4.2 deferred
 * item; the override check is the Phase 4.2 fix). Checked before taking
 * the env lock so a refusal costs nothing and cannot wedge concurrent
 * publishes.
 */
function assertPublishable(versionId: number, deps: PublishDeps): void {
  assertVersionValidated(versionId);
  assertNoPendingDestructiveOverride(versionId, deps.allowDestructiveOverride === true);
}

/** Run `fn` under the per-environment publish lock (see publishLocks). */
async function withEnvPublishLock<T>(envId: number, fn: () => Promise<T>): Promise<T> {
  const prior = publishLocks.get(envId) ?? Promise.resolve();
  let releaseLock!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  // The tail resolves only after this publish releases the lock, so the
  // next waiter chains behind us. Tails never reject (release is
  // unconditional in `finally`), so waiters cannot inherit a failure.
  const tail = prior.then(() => current);
  publishLocks.set(envId, tail);
  try {
    await prior;
    return await fn();
  } finally {
    releaseLock();
    if (publishLocks.get(envId) === tail) publishLocks.delete(envId);
  }
}

/**
 * Atomically publish one validated version: build → start on next free
 * ports → readyz → flip route → stop old procs. Failed builds, failed
 * starts, and failed readyz all throw with the previous version still
 * serving (new procs are torn down, the route is untouched).
 *
 * Same-env publishes serialize on a per-environment lock: an overlapping
 * second publish waits for the first to finish (flip or throw) instead
 * of racing it, so procs are never orphaned or stopped out from under
 * the live route.
 *
 * Versions whose validation passed via an explicit destructive-migration
 * override are refused here unless deps.allowDestructiveOverride is true.
 */
export async function publishVersion(
  versionId: number,
  deps: PublishDeps = {}
): Promise<PublishResult> {
  runMigrations();
  const ctx = getVersionContext(versionId);
  assertPublishable(versionId, deps);
  // Legacy path: stage + promote under ONE lock acquisition, so observable
  // behavior (serialization, teardown, flip ordering) is identical to the
  // pre-split publish.
  return withEnvPublishLock(ctx.envId, async () => {
    const staged = await stageLocked(ctx, versionId, deps);
    await promoteLocked(ctx, versionId);
    return { releaseDir: staged.releaseDir, apiPort: staged.apiPort, webPort: staged.webPort };
  });
}

/** Real-git worktree state for the I-1 assertion (fail-closed on error). */
function defaultReadWorktreeState(worktree: string): { head: string; porcelain: string } {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  const head = execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], {
    encoding: "utf8",
    env,
  }).trim();
  const porcelain = execFileSync("git", ["-C", worktree, "status", "--porcelain"], {
    encoding: "utf8",
    env,
  }).trim();
  return { head, porcelain };
}

/**
 * I-1 assertion: the live worktree must sit EXACTLY at the version's
 * recorded commit with a clean tree before its code is built and shipped
 * as preview under that SHA. ensureCommitted guarantees clean-at-turn-end,
 * but validation takes minutes with the worktree operator-reachable — a
 * dirty edit or HEAD move in that window would otherwise ship
 * unvalidated code the customer approves in preview while production
 * rebuilds the frozen SHA (approved ≠ shipped). Fail-closed: an
 * unreadable worktree refuses. `checkClean` is pre-build only; the
 * pre-flip re-assert checks HEAD alone (the build itself writes
 * gitignored output like .next/node_modules).
 */
function assertLiveWorktree(
  ctx: VersionContext,
  worktree: string,
  deps: PublishDeps,
  checkClean: boolean
): void {
  if (deps.skipLiveWorktreeAssert) return;
  let state: { head: string; porcelain: string };
  try {
    state = (deps.readWorktreeState ?? defaultReadWorktreeState)(worktree, ctx);
  } catch (err) {
    throw new Error(
      `refusing to publish version ${ctx.versionId}: cannot verify live worktree at ${worktree} is at recorded commit ${ctx.commitSha} (fail-closed: ${(err as Error).message})`
    );
  }
  if (state.head !== ctx.commitSha) {
    throw new Error(
      `refusing to publish version ${ctx.versionId}: live worktree HEAD ${state.head} does not match recorded commit ${ctx.commitSha} (HEAD moved — building would ship unvalidated code under a SHA it does not match)`
    );
  }
  if (checkClean && state.porcelain) {
    throw new Error(
      `refusing to publish version ${ctx.versionId}: live worktree is dirty (uncommitted changes would ship unvalidated code under recorded commit ${ctx.commitSha}):\n${state.porcelain}`
    );
  }
}

/**
 * Stage body: runs under the caller's per-environment lock. Everything the
 * old publish did up to (but not including) the flip: I-1 checks, build,
 * spawn, readyz, pre-flip re-assert — then persist the candidate marker
 * (state + token + bound ports) with NO flip and NO live-route change.
 */
async function stageLocked(
  ctx: VersionContext,
  versionId: number,
  deps: PublishDeps
): Promise<StagedLockResult> {
  const worktree = (deps.worktreeFor ?? worktreePathFor)(ctx.slug);
  // I-1: refuse before allocating ports or building anything when the
  // live tree is not exactly the recorded commit (HEAD + clean).
  assertLiveWorktree(ctx, worktree, deps, true);
  const ports = await (deps.findPorts ?? findVersionPorts)(ctx.slug);

  const build = deps.buildRelease ?? ((wt, v) => buildRelease(wt, v, { apiPort: ports.apiPort }));
  const releaseDir = await build(worktree, versionId);

  const spawn = deps.spawnPreview ?? defaultSpawnPreview;
  const env = previewEnvFor(ctx.slug, ports.apiPort, ports.webPort);
  const spawnOpts: SpawnPreviewOpts = {
    releaseDir,
    worktree,
    apiPort: ports.apiPort,
    webPort: ports.webPort,
    env,
  };
  const api = await spawn("api", spawnOpts);
  const web = await spawn("web", spawnOpts);
  const previous = running.get(versionId);
  if (previous) {
    running.delete(versionId);
    try {
      // Restaging one version replaces its candidate pair; never overwrite
      // the only process handles while leaving the old pair alive.
      await Promise.all([previous.api.stop(), previous.web.stop()]);
    } catch (err) {
      await Promise.allSettled([api.stop(), web.stop()]);
      throw err;
    }
  }
  running.set(versionId, { api, web });

  const wait = deps.waitReady ?? ((url: string) => waitForReadyz(url));
  try {
    await wait(`http://127.0.0.1:${ports.apiPort}/api/v1/readyz`);
  } catch (err) {
    running.delete(versionId);
    await Promise.all([api.stop(), web.stop()]);
    throw err;
  }

  // I-1 re-assert: HEAD must still be the recorded commit immediately
  // before the flip (the build + starts above took wall-clock time).
  // Artifact-reuse paths (skipLiveWorktreeAssert) serve frozen bundles,
  // so a HEAD move cannot corrupt what ships there. On refusal the new
  // procs are torn down and the previous version keeps serving.
  try {
    assertLiveWorktree(ctx, worktree, deps, false);
  } catch (err) {
    running.delete(versionId);
    await Promise.all([api.stop(), web.stop()]);
    throw err;
  }

  // Stage complete: persist candidate state + random review token + the
  // bound ports on the row. NO flip: is_active stays 0, the live route and
  // the active version's procs are untouched.
  let reviewToken: string;
  try {
    reviewToken = markCandidate(versionId, ports);
  } catch (err) {
    running.delete(versionId);
    await Promise.all([api.stop(), web.stop()]);
    throw err;
  }
  return { releaseDir, apiPort: ports.apiPort, webPort: ports.webPort, reviewToken };
}

/**
 * Persist the staged-candidate marker: state='candidate', a fresh random
 * 32-hex-char review token, and the actually bound ports (routeForRequest
 * resolves them after a Builder restart). Retries on the astronomically
 * unlikely token collision against the partial unique index.
 */
function markCandidate(versionId: number, ports: VersionPorts): string {
  const db = getDb();
  for (let attempt = 0; attempt < 5; attempt++) {
    const reviewToken = randomBytes(16).toString("hex");
    try {
      const res = db
        .prepare(
          "UPDATE preview_versions SET state = 'candidate', review_token = ?, api_port = ?, web_port = ?, is_active = 0 WHERE id = ?"
        )
        .run(reviewToken, ports.apiPort, ports.webPort, versionId);
      if (res.changes !== 1) throw new Error(`unknown preview version ${versionId}`);
      return reviewToken;
    } catch (err) {
      if (attempt === 4 || !/UNIQUE/i.test((err as Error).message)) throw err;
    }
  }
  throw new Error(`cannot stage candidate for preview version ${versionId}: review token collision`);
}

/**
 * Probe a persisted candidate immediately before capture/promote. Both the
 * API and the web proxy path must answer readyz; any missing state/ports or
 * probe error means "dead", so the caller restages or pauses instead of
 * flipping the customer route to an unreachable preview.
 */
export async function candidateReady(
  versionId: number,
  waitReady?: (url: string) => Promise<void>
): Promise<boolean> {
  runMigrations();
  const row = getDb()
    .prepare("SELECT state, api_port AS apiPort, web_port AS webPort FROM preview_versions WHERE id = ?")
    .get(versionId) as { state: string; apiPort: number | null; webPort: number | null } | undefined;
  if (!row || row.state !== "candidate" || row.apiPort == null || row.webPort == null) return false;
  const probe =
    waitReady ??
    ((url: string) => waitForReadyz(url, { timeoutMs: 1_000, intervalMs: 100 }));
  try {
    await probe(`http://127.0.0.1:${row.apiPort}/api/v1/readyz`);
    await probe(`http://127.0.0.1:${row.webPort}/api/v1/readyz`);
    return true;
  } catch {
    return false;
  }
}

/** Restore/confirm the in-memory route for an already-active version. */
export function confirmActiveVersionRoute(versionId: number): void {
  runMigrations();
  const ctx = getVersionContext(versionId);
  const row = getDb()
    .prepare("SELECT state, is_active AS isActive, api_port AS apiPort, web_port AS webPort FROM preview_versions WHERE id = ?")
    .get(versionId) as { state: string; isActive: number; apiPort: number | null; webPort: number | null };
  if (row.state !== "active" || row.isActive !== 1 || row.apiPort == null || row.webPort == null) {
    throw new Error(`cannot confirm active route for preview version ${versionId}: version is not active with bound ports`);
  }
  updateRoute({
    host: ctx.host,
    orgSlug: ctx.slug,
    version: versionId,
    apiPort: row.apiPort,
    webPort: row.webPort,
  });
}

/**
 * Promote body: runs under the caller's per-environment lock. Refuses
 * unless the row is a staged candidate with bound ports — a failed
 * promote (flip transaction included) leaves the previous version active
 * and serving, so the candidate stays staged and retryable.
 */
async function promoteLocked(ctx: VersionContext, versionId: number): Promise<void> {
  const row = getDb()
    .prepare("SELECT state, api_port AS apiPort, web_port AS webPort FROM preview_versions WHERE id = ?")
    .get(versionId) as { state: string; apiPort: number | null; webPort: number | null } | undefined;
  if (!row) throw new Error(`unknown preview version ${versionId}`);
  if (row.state !== "candidate" || row.apiPort == null || row.webPort == null) {
    throw new Error(
      `cannot promote preview version ${versionId}: not a staged candidate (state=${row.state}, apiPort=${row.apiPort}, webPort=${row.webPort})`
    );
  }
  const ports: VersionPorts = { apiPort: row.apiPort, webPort: row.webPort };
  const { previous } = flipActiveVersion(ctx, ports);
  updateRoute({
    host: ctx.host,
    orgSlug: ctx.slug,
    version: versionId,
    apiPort: ports.apiPort,
    webPort: ports.webPort,
  });

  // Post-flip teardown only: a stop failure must not un-flip the route.
  if (previous !== null) {
    const old = running.get(previous);
    if (old) {
      running.delete(previous);
      try {
        await Promise.all([old.api.stop(), old.web.stop()]);
      } catch {
        // Best-effort: the route already points at the healthy new
        // version; a wedged old proc is reaped on the next publish/boot.
      }
    }
  }
}

/**
 * Stage one validated version as a review candidate: build → start on the
 * next free ports → readyz → persist `state='candidate'` with a random
 * 32-hex-char review token and the bound ports on the row. NO flip: the
 * active version keeps serving the customer host and its procs keep
 * running. The candidate answers only via `routeForRequest` carrying the
 * returned token.
 */
export async function stageCandidate(
  versionId: number,
  deps: PublishDeps = {}
): Promise<StageCandidateResult> {
  runMigrations();
  const ctx = getVersionContext(versionId);
  assertPublishable(versionId, deps);
  return withEnvPublishLock(ctx.envId, async () => {
    const staged = await stageLocked(ctx, versionId, deps);
    return {
      versionId,
      reviewToken: staged.reviewToken,
      webPort: staged.webPort,
      apiPort: staged.apiPort,
    };
  });
}

/**
 * Promote a staged candidate: clear its review token, flip it active
 * (existing `flipActiveVersion` + `updateRoute`), and stop the previous
 * version's procs. Refuses — previous version still active — when the
 * version is not a staged candidate with bound ports.
 */
export async function promoteCandidate(versionId: number): Promise<void> {
  runMigrations();
  const ctx = getVersionContext(versionId);
  const promoteOrg = getDb()
    .prepare("SELECT id FROM organizations WHERE slug = ?")
    .get(ctx.slug) as { id: number } | undefined;
  if (promoteOrg) {
    const promoteVersion = getDb()
      .prepare("SELECT artifact_digest FROM preview_versions WHERE id = ?")
      .get(versionId) as { artifact_digest: string | null } | undefined;
    const lineage = latestAdmittedLineageCheckpoint(promoteOrg.id);
    const admission = enforcePromotionOrReleaseAdmission({
      organizationId: promoteOrg.id,
      entryPoint: "promoteCandidate",
      operationKind: "promotion",
      attemptKey: `version-${versionId}`,
      lineageCheckpointId: lineage?.checkpointId ?? "",
      versionManifestDigest: versionManifestDigestFor({
        versionId,
        commitSha: ctx.commitSha,
        artifactDigest: promoteVersion?.artifact_digest ?? null,
      }),
      loadStateDocument: () => loadAdmissionStateDocumentForOrganization(promoteOrg.id),
    });
    assertEntryPointProceed("promoteCandidate", admission);
  }
  await withEnvPublishLock(ctx.envId, () => promoteLocked(ctx, versionId));
}

/**
 * Discard a candidate: stop its procs (best-effort), then mark the row
 * `state='discarded'` with the review token cleared and `is_active=0`.
 * The active version and its route are untouched.
 */
export async function discardCandidate(versionId: number): Promise<void> {
  runMigrations();
  const ctx = getVersionContext(versionId);
  await withEnvPublishLock(ctx.envId, async () => {
    const row = getDb().prepare("SELECT state FROM preview_versions WHERE id = ?").get(versionId) as
      | { state: string }
      | undefined;
    if (!row) throw new Error(`unknown preview version ${versionId}`);
    if (row.state === "discarded") return;
    if (row.state !== "candidate") {
      throw new Error(`cannot discard preview version ${versionId}: expected candidate, got ${row.state}`);
    }
    const procs = running.get(versionId);
    if (procs) {
      running.delete(versionId);
      await Promise.allSettled([procs.api.stop(), procs.web.stop()]);
    }
    const res = getDb()
      .prepare("UPDATE preview_versions SET state = 'discarded', review_token = NULL, is_active = 0 WHERE id = ?")
      .run(versionId);
    if (res.changes !== 1) throw new Error(`unknown preview version ${versionId}`);
  });
}
