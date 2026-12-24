import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { frontendDirFor, lockfileHash, sharedDepsDirFor } from "../lib/deps";
import { getDb, runMigrations } from "../lib/db";
import { assertValidSha } from "../lib/diffguard";
import { assertValidSlug, dataDir, ensureMirror, worktreePathFor } from "../lib/git";
import { allocatePorts } from "../lib/ports";
import { applyMigrationsToDatabase, envPrefixFor, redisUrl } from "../lib/provision";
import { isPortFree, spawnPreviewProc, waitForReadyz, type Stoppable } from "../lib/process";
import { ledgerTotal } from "../lib/tokens";
import { assertVersionValidated } from "./validate";
import { getVersionContext, type VersionContext } from "./publish";
import {
  assertEntryPointProceed,
  enforceEntryPointAdmission,
  enforcePromotionOrReleaseAdmission,
} from "../lib/admission-barrier";
import {
  latestAdmittedLineageCheckpoint,
  versionManifestDigestFor,
} from "../lib/admission-checkpoint";
import { loadAdmissionStateDocumentForOrganization } from "../lib/admission-state-loader";

/**
 * Task 10 approval → production release → rollback.
 *
 * Lifecycle:
 * 1. `approveVersion(versionId)` freezes the version's commit SHA +
 *    artifact digest onto a `customer_approvals` row (status `approved`).
 * 2. ANY post-approval commit to the org branch invalidates the approval:
 *    `approvalStatus` compares the live branch HEAD against the frozen SHA
 *    at read time AND at release time — a mismatch reads invalid and
 *    `releaseToProduction` refuses to ship it. The release gate additionally
 *    requires a live `approved` row referencing the EXACT version id +
 *    EXACT commit SHA (`approval_required` / `approval_sha_mismatch`):
 *    stale approvals and hand-inserted rows can never ship.
 * 3. `releaseToProduction` first refuses versions whose RECORDED
 *    validation result is not ok (`validation_not_ok`; legacy rows without
 *    a recorded result fail open with a logged warning), then rebuilds
 *    from the frozen SHA in a clean checkout (rebuild-at-release per the
 *    approved design: `next.config.ts` bakes API_URL into
 *    `.next/routes-manifest.json`, so preview artifacts are never
 *    byte-promoted), checks the target ports are free (`ports_not_free`),
 *    requires the pre-flip snapshot (`snapshot_missing`), provisions
 *    `bop_prod_<slug>`, runs migrations forward, takes a `pg_dump`
 *    snapshot BEFORE the flip, starts API+web+worker, gates on
 *    `/api/v1/readyz`, then flips the active production release —
 *    retaining the prior release for rollback. Any spawn/readyz failure
 *    tears the attempt down with the prior release still active (no
 *    half-flipped state).
 * 4. `rollbackProduction` restores the dump + restarts the prior release
 *    (never `migrate down`), marks the bad release `superseded`, and flips
 *    the pointer back. History is a stack walk via `prior_release_id` —
 *    rolling back again walks to the next-older release, never a single
 *    undo slot.
 *
 * Seed isolation: deterministic seed data is written ONLY to the preview
 * database `bop_org_<slug>` (see lib/seed.ts `seedPreviewDb`, which builds
 * its connection from `dbNameFor`). This module only ever opens
 * `prodDbNameFor(slug)` connections, never calls into lib/seed.ts, and
 * `assertProdDbName` below refuses any name outside the `bop_prod_*`
 * namespace — seeded preview rows cannot reach production by construction.
 */

export type OrgRef = string | number;

export interface ReleaseDeps {
  /** Live org-branch HEAD (default: `git rev-parse HEAD` in the worktree). */
  getBranchHead?: (slug: string) => string | null;
  /**
   * Clean checkout of the frozen SHA to build from (default: a detached
   * `git worktree add` of the SHA under `data/prod-checkouts/<sha>`).
   * Production NEVER builds from the live org worktree: the worktree HEAD
   * can move, and preview artifacts bake a per-environment API_URL — a
   * prod build must come from a pristine tree at the exact frozen SHA.
   */
  cleanCheckout?: (sha: string) => Promise<string> | string;
  /** Clean rebuild from the frozen SHA (default: real clean-checkout build). */
  buildRelease?: (worktree: string, versionId: number, opts?: { apiPort: number }) => Promise<string>;
  /** Org checkout (legacy seam, kept for callers; the release/rollback paths build from `cleanCheckout`, not the live worktree). */
  worktreeFor?: (slug: string) => string;
  /** Provision the prod DB (default: real CREATE DATABASE + app role). */
  provisionProdDb?: (slug: string) => Promise<{ dbName: string }>;
  /**
   * Forward-only VEYRA migrations on the prod DB (default: real app-role
   * apply + pending migrations anchored at the frozen checkout being
   * shipped — its `backend/migrations` are the code under release).
   */
  runMigrationsForward?: (dbName: string, opts: { slug: string; checkoutDir: string }) => Promise<void>;
  /** `pg_dump` snapshot before the flip; returns the snapshot path. */
  snapshotDb?: (dbName: string, slug: string) => Promise<string>;
  /** Restore a pre-flip snapshot (rollback only). */
  restoreDb?: (dbName: string, snapshotPath: string) => Promise<void>;
  /** Start one prod proc (api, web, worker). */
  spawnProd?: (kind: "api" | "web" | "worker", opts: ProdSpawnOpts) => Promise<Stoppable> | Stoppable;
  /** Next free prod port pair (default: scan up from the prod allocation). */
  findPorts?: (slug: string) => Promise<ProdPorts>;
  /**
   * Assert the chosen prod ports are actually free (default: probe both
   * with `isPortFree`, refusing with `ports_not_free`). Injectable so
   * tests stay hermetic (no real sockets).
   */
  checkPortsFree?: (ports: ProdPorts) => Promise<void> | void;
  /** Readyz gate (default: real poll of `/api/v1/readyz`). */
  waitReady?: (url: string) => Promise<void>;
  /** Budget gate override (default: ledger-vs-budget check). */
  budgetExhausted?: (slug: string) => boolean;
}

export interface ProdPorts {
  apiPort: number;
  webPort: number;
}

export interface ProdSpawnOpts {
  releaseDir: string;
  /** Frozen-SHA checkout the release was built from (api proc cwd + shared-deps anchor). */
  checkoutDir: string;
  apiPort: number;
  webPort: number;
  env: NodeJS.ProcessEnv;
}

/** Production database name: `bop_prod_<slug>` — never the preview DB. */
export function prodDbNameFor(slug: string): string {
  assertValidSlug(slug);
  return `bop_prod_${slug.replace(/-/g, "_")}`;
}

/** Production hostname for one org (cookie-isolated from preview). */
export function prodHostFor(slug: string): string {
  assertValidSlug(slug);
  return `app-${slug}.localhost`;
}

/** Per-version compiled prod artifacts: `data/prod-releases/<versionId>/`. */
export function prodReleaseDirFor(versionId: number): string {
  if (!Number.isInteger(versionId) || versionId <= 0) {
    throw new Error(`invalid version id ${JSON.stringify(versionId)}`);
  }
  return join(dataDir(), "prod-releases", String(versionId));
}

/** Absolute path of the Builder-owned clean prod checkout for one SHA. */
export function releaseCheckoutDirFor(sha: string): string {
  assertValidSha(sha);
  return join(dataDir(), "prod-checkouts", sha);
}

function prodGitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0" };
}

/**
 * Ensure a pristine detached checkout of `sha` for production builds:
 * `git worktree add --detach data/prod-checkouts/<sha> <sha>` off the bare
 * mirror. A reused checkout is trusted only after it still reads the same
 * SHA with a clean status; anything else is deleted and checked out anew.
 * Production builds run ONLY in the returned dir — never in the live org
 * worktree (whose HEAD can move mid-build) and never from byte-promoted
 * preview artifacts (API_URL bakes per-environment into the web bundle at
 * build time).
 */
export function ensureReleaseCheckout(sha: string): string {
  assertValidSha(sha);
  const dir = releaseCheckoutDirFor(sha);
  const pristine = (d: string): boolean => {
    try {
      const head = execFileSync("git", ["-C", d, "rev-parse", "HEAD"], {
        encoding: "utf8",
        env: prodGitEnv(),
      }).trim();
      if (head !== sha) return false;
      const status = execFileSync("git", ["-C", d, "status", "--porcelain"], {
        encoding: "utf8",
        env: prodGitEnv(),
      }).trim();
      return status.length === 0;
    } catch {
      return false;
    }
  };
  if (existsSync(dir)) {
    if (pristine(dir)) return dir;
    rmSync(dir, { recursive: true, force: true });
  }
  const mirror = ensureMirror();
  try {
    try {
      execFileSync("git", ["--git-dir", mirror, "worktree", "prune"], {
        encoding: "utf8",
        env: prodGitEnv(),
      });
    } catch {
      // Prune is best-effort; the add below reports the real error.
    }
    execFileSync("git", ["--git-dir", mirror, "worktree", "add", "--detach", dir, sha], {
      encoding: "utf8",
      env: prodGitEnv(),
    });
  } catch (err) {
    throw new Error(`cannot check out ${sha} for production build: ${(err as Error).message}`);
  }
  return dir;
}

/** Refuse already-bound prod ports: both must probe free, else `ports_not_free`. */
export async function checkProdPortsFree(ports: ProdPorts): Promise<void> {
  if (!(await isPortFree(ports.apiPort))) {
    throw new Error(`cannot start production procs: api port ${ports.apiPort} is already bound (ports_not_free)`);
  }
  if (!(await isPortFree(ports.webPort))) {
    throw new Error(`cannot start production procs: web port ${ports.webPort} is already bound (ports_not_free)`);
  }
}

/**
 * Refuse anything outside the prod namespace: the release path must never
 * open a preview (`bop_org_*`) database, which is the only database the
 * seed generator ever writes to. Throws otherwise.
 */
export function assertProdDbName(dbName: string, slug: string): void {
  if (dbName !== prodDbNameFor(slug)) {
    throw new Error(
      `refusing non-prod database ${JSON.stringify(dbName)} for org ${JSON.stringify(slug)}: want ${prodDbNameFor(slug)}`
    );
  }
}

function resolveOrg(org: OrgRef): { id: number; slug: string } {
  runMigrations();
  const db = getDb();
  if (typeof org === "number") {
    const row = db.prepare("SELECT id, slug FROM organizations WHERE id = ?").get(org) as
      | { id: number; slug: string }
      | undefined;
    if (!row) throw new Error(`unknown organization id ${org}`);
    return row;
  }
  assertValidSlug(org);
  const row = db.prepare("SELECT id, slug FROM organizations WHERE slug = ?").get(org) as
    | { id: number; slug: string }
    | undefined;
  if (!row) throw new Error(`unknown org slug ${JSON.stringify(org)}`);
  return row;
}

/** Default branch-HEAD reader: the org worktree's HEAD (null when unreadable). */
function defaultBranchHead(slug: string): string | null {
  try {
    return execFileSync("git", ["-C", worktreePathFor(slug), "rev-parse", "HEAD"], {
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch {
    return null;
  }
}

/** True when the session ledger reached the budget (pause starts, keep serving). */
export function isBudgetExhausted(slug: string): boolean {
  runMigrations();
  const db = getDb();
  const org = db.prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as
    | { id: number }
    | undefined;
  if (!org) return false;
  const sessions = db
    .prepare(
      `SELECT s.id AS id, s.token_budget AS budget FROM customization_sessions s
       JOIN customization_projects p ON p.id = s.project_id
       WHERE p.organization_id = ? AND s.status = 'open'
       ORDER BY s.id DESC`
    )
    .all(org.id) as { id: number; budget: number }[];
  if (sessions.length === 0) return false;
  return sessions.some((s) => s.budget > 0 && ledgerTotal(s.id) >= s.budget);
}

export interface ApprovalStatus {
  id: number;
  versionId: number;
  slug: string;
  frozenSha: string | null;
  frozenDigest: string | null;
  valid: boolean;
  reason: string | null;
}

/**
 * Freeze a version for release: records its commit SHA + artifact digest.
 * Any later commit to the org branch invalidates the approval (checked at
 * read time and again at release time against the live branch HEAD).
 */
export async function approveVersion(versionId: number, deps: ReleaseDeps = {}): Promise<number> {
  runMigrations();
  const ctx = getVersionContext(versionId);
  const version = getDb()
    .prepare("SELECT commit_sha, artifact_digest FROM preview_versions WHERE id = ?")
    .get(versionId) as { commit_sha: string; artifact_digest: string | null };
  assertValidSha(version.commit_sha);
  const head = (deps.getBranchHead ?? defaultBranchHead)(ctx.slug);
  if (head !== null && head !== version.commit_sha) {
    throw new Error(
      `cannot approve version ${versionId}: org branch HEAD ${head} already moved past ${version.commit_sha}`
    );
  }
  const org = resolveOrg(ctx.slug);
  const lineage = latestAdmittedLineageCheckpoint(org.id);
  const approvalAdmission = enforcePromotionOrReleaseAdmission({
    organizationId: org.id,
    entryPoint: "approveVersion",
    operationKind: "promotion",
    attemptKey: `version-${versionId}`,
    lineageCheckpointId: lineage?.checkpointId ?? "",
    versionManifestDigest: versionManifestDigestFor({
      versionId,
      commitSha: version.commit_sha,
      artifactDigest: version.artifact_digest,
    }),
    loadStateDocument: () => loadAdmissionStateDocumentForOrganization(org.id),
  });
  assertEntryPointProceed("approveVersion", approvalAdmission);
  const row = getDb()
    .prepare(
      `INSERT INTO customer_approvals (organization_id, version_id, status, valid, frozen_commit_sha, frozen_artifact_digest)
       VALUES (?, ?, 'approved', 1, ?, ?) RETURNING id`
    )
    .get(org.id, versionId, version.commit_sha, version.artifact_digest) as { id: number };
  return row.id;
}

/** Read an approval, comparing the frozen SHA against the live branch HEAD. */
export async function approvalStatus(approvalId: number, deps: ReleaseDeps = {}): Promise<ApprovalStatus> {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT a.id, a.version_id AS versionId, a.valid AS valid, a.frozen_commit_sha AS frozenSha,
              a.frozen_artifact_digest AS frozenDigest, o.slug AS slug
       FROM customer_approvals a JOIN organizations o ON o.id = a.organization_id
       WHERE a.id = ?`
    )
    .get(approvalId) as
    | { id: number; versionId: number; valid: number; frozenSha: string | null; frozenDigest: string | null; slug: string }
    | undefined;
  if (!row) throw new Error(`unknown approval id ${approvalId}`);
  if (row.valid !== 1) {
    return { id: row.id, versionId: row.versionId, slug: row.slug, frozenSha: row.frozenSha, frozenDigest: row.frozenDigest, valid: false, reason: "revoked by operator" };
  }
  const head = (deps.getBranchHead ?? defaultBranchHead)(row.slug);
  if (head !== null && row.frozenSha !== null && head !== row.frozenSha) {
    return { id: row.id, versionId: row.versionId, slug: row.slug, frozenSha: row.frozenSha, frozenDigest: row.frozenDigest, valid: false, reason: `org branch moved to ${head} after approval of ${row.frozenSha}` };
  }
  return { id: row.id, versionId: row.versionId, slug: row.slug, frozenSha: row.frozenSha, frozenDigest: row.frozenDigest, valid: true, reason: null };
}

/** Latest live-valid approval in `approved` state for a version (null when none). */
async function validApprovalFor(versionId: number, deps: ReleaseDeps): Promise<ApprovalStatus | null> {
  runMigrations();
  // Both predicates are enforced in SQL so no manual DB edit can widen
  // the gate: a row whose operator state is not an explicit `approved`
  // (pending/revoked/anything else) or whose `valid` flag is cleared is
  // invisible here, and the caller additionally checks the frozen SHA.
  const rows = getDb()
    .prepare("SELECT id FROM customer_approvals WHERE version_id = ? AND status = 'approved' AND valid = 1 ORDER BY id DESC")
    .all(versionId) as { id: number }[];
  for (const r of rows) {
    const status = await approvalStatus(r.id, deps);
    if (status.valid) return status;
  }
  return null;
}

export interface ProdStatus {
  /** Active production preview_versions.id (null when never released). */
  version: number | null;
  releaseId: number | null;
  slug: string;
  dbName: string | null;
  status: string | null;
}

export function prodStatusSync(org: OrgRef): ProdStatus {
  const { slug } = resolveOrg(org);
  const row = getDb()
    .prepare(
      `SELECT r.id AS releaseId, r.version_id AS version, r.status AS status, r.prod_db_name AS dbName
       FROM production_releases r JOIN organizations o ON o.id = r.organization_id
       WHERE o.slug = ? AND r.status = 'active' ORDER BY r.id DESC LIMIT 1`
    )
    .get(slug) as
    | { releaseId: number; version: number; status: string; dbName: string | null }
    | undefined;
  return {
    version: row?.version ?? null,
    releaseId: row?.releaseId ?? null,
    slug,
    dbName: row?.dbName ?? null,
    status: row?.status ?? null,
  };
}

export async function prodStatus(org: OrgRef): Promise<ProdStatus> {
  return prodStatusSync(org);
}

/** Next free prod port pair at/above the org's prod allocation. */
export async function findProdPorts(slug: string): Promise<ProdPorts> {
  const base = allocatePorts(slug, "production");
  for (let k = 0; k < 1000; k++) {
    const apiPort = base.apiPort + k;
    const webPort = base.webPort + k;
    if (await isPortFree(apiPort)) {
      if (await isPortFree(webPort)) return { apiPort, webPort };
    }
  }
  throw new Error(`no free production port pair for org ${JSON.stringify(slug)}`);
}

function pgHost(): string {
  return process.env.BUILDER_PGHOST ?? "localhost";
}

function pgPort(): number {
  return Number(process.env.BUILDER_PGPORT ?? 5440);
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Create `bop_prod_<slug>` when absent (idempotent). Never touches preview DBs. */
async function defaultProvisionProdDb(slug: string): Promise<{ dbName: string }> {
  const dbName = prodDbNameFor(slug);
  assertProdDbName(dbName, slug);
  const { Client: PgClient } = await import("pg");
  const admin = new PgClient({
    host: pgHost(),
    port: pgPort(),
    user: process.env.BUILDER_PGUSER ?? "builder",
    password: process.env.BUILDER_PGPASSWORD ?? "builder",
    database: "postgres",
  });
  await admin.connect();
  try {
    const found = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (found.rowCount === 0) {
      try {
        await admin.query(`CREATE DATABASE ${quoteIdent(dbName)} TEMPLATE template0`);
      } catch (err) {
        if ((err as { code?: string } | null)?.code !== "42P04") throw err;
      }
    }
  } finally {
    await admin.end();
  }
  return { dbName };
}

/** PG container for the docker-exec snapshot fallback (see below). */
function pgContainer(): string {
  return process.env.BUILDER_PG_CONTAINER ?? "veyra-builder-postgres-1";
}

/** True when `tool` resolves on the Builder host PATH. */
function hostToolAvailable(tool: string): boolean {
  return spawnSync(tool, ["--version"], { stdio: "ignore" }).status === 0;
}

/**
 * Run a pg tool (streaming stdin/stdout) — host binary when present,
 * else via `docker exec` in the PG container (the localhost stack runs
 * PG in docker and the Builder host may have no postgresql-client:
 * `pg_dump` ENOENT would otherwise make every release fail at the
 * snapshot). Inside the container PG listens on its own localhost:5432.
 *
 * Completion is settle-once and stream-aware: success resolves only
 * after the child exits 0 AND the output WriteStream has finished
 * (flushed/closed) — resolving on child `close` alone could report a
 * truncated snapshot as durable. Every stream (`stdin`, `stdout`, the
 * output file, the input file) wires its `error` to a rejection (and
 * kills the child), so EPIPE/write failures fail the snapshot loudly
 * instead of crashing the process or passing silently.
 */
export function runPgToolStreamed(
  tool: "pg_dump" | "pg_restore",
  args: string[],
  io: { stdoutTo?: string; stdinFrom?: string }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const pgEnv = {
      PGPASSWORD: process.env.BUILDER_PGPASSWORD ?? "builder",
      PGUSER: process.env.BUILDER_PGUSER ?? "builder",
    };
    const useDocker = !hostToolAvailable(tool);
    const [cmd, cmdArgs] = useDocker
      ? [
          "docker",
          [
            "exec", "-i",
            "-e", `PGPASSWORD=${pgEnv.PGPASSWORD}`,
            "-e", `PGUSER=${pgEnv.PGUSER}`,
            pgContainer(), tool, ...args,
          ],
        ]
      : [tool, args];
    const child = spawn(cmd, cmdArgs as string[], {
      env: useDocker ? process.env : { ...process.env, ...pgEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      reject(err);
    };
    const succeed = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => fail(new Error(`${tool} timed out after 10m`)), 10 * 60_000);
    timer.unref?.();

    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", (err) =>
      fail(
        new Error(
          `${tool} unavailable (host PATH has no ${tool} and docker fallback failed: ${(err as Error).message})`
        )
      )
    );
    child.stdin?.on("error", (e) => fail(new Error(`${tool} stdin error: ${(e as Error).message}`)));
    child.stdout?.on("error", (e) => fail(new Error(`${tool} stdout error: ${(e as Error).message}`)));

    let outFinished: Promise<void> | null = null;
    if (io.stdoutTo) {
      const out = createWriteStream(io.stdoutTo);
      outFinished = new Promise<void>((res, rej) => {
        out.on("finish", res);
        out.on("error", (e) => {
          fail(new Error(`${tool} snapshot write failed for ${io.stdoutTo}: ${(e as Error).message}`));
          rej(e);
        });
      });
      // Rejection is routed through fail() above; swallow here so a
      // racing settle cannot surface as an unhandled rejection.
      outFinished.catch(() => {});
      child.stdout.pipe(out);
    }
    if (io.stdinFrom) {
      const input = createReadStream(io.stdinFrom);
      input.on("error", (e) =>
        fail(new Error(`${tool}: cannot read snapshot ${io.stdinFrom}: ${(e as Error).message}`))
      );
      input.pipe(child.stdin);
    } else {
      child.stdin.end();
    }

    child.on("close", async (code) => {
      if (code !== 0) {
        fail(new Error(`${tool} exited ${code}: ${stderr.slice(-2000)}`));
        return;
      }
      if (outFinished) {
        try {
          await outFinished;
        } catch {
          return; // fail() already fired from the stream error handler
        }
      }
      succeed();
    });
  });
}

export async function defaultSnapshotDb(dbName: string, slug: string): Promise<string> {
  const dir = join(dataDir(), "prod-snapshots");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `${slug}-${stamp}.dump`);
  if (hostToolAvailable("pg_dump")) {
    execFileSync("pg_dump", ["-h", pgHost(), "-p", String(pgPort()), "-Fc", "-f", path, dbName], {
      env: { ...process.env, PGPASSWORD: process.env.BUILDER_PGPASSWORD ?? "builder", PGUSER: process.env.BUILDER_PGUSER ?? "builder" },
      timeout: 10 * 60_000,
    });
  } else {
    await runPgToolStreamed("pg_dump", ["-h", "localhost", "-p", "5432", "-Fc", dbName], { stdoutTo: path });
    // existsSync alone would pass a truncated zero-byte dump; a real
    // custom-format dump is never empty.
    if (!existsSync(path) || statSync(path).size === 0) {
      throw new Error(`pg_dump produced no snapshot at ${path}`);
    }
  }
  return path;
}

export async function defaultRestoreDb(dbName: string, snapshotPath: string): Promise<void> {
  if (hostToolAvailable("pg_restore")) {
    execFileSync(
      "pg_restore",
      ["-h", pgHost(), "-p", String(pgPort()), "--clean", "--if-exists", "-d", dbName, snapshotPath],
      {
        env: { ...process.env, PGPASSWORD: process.env.BUILDER_PGPASSWORD ?? "builder", PGUSER: process.env.BUILDER_PGUSER ?? "builder" },
        timeout: 10 * 60_000,
      }
    );
    return;
  }
  await runPgToolStreamed(
    "pg_restore",
    ["-h", "localhost", "-p", "5432", "--clean", "--if-exists", "-d", dbName],
    { stdinFrom: snapshotPath }
  );
}

export interface ProdSpawnPlan {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * PATH with the frozen checkout's shared-deps `.bin` first (the
 * lockfile-pinned Next) — the prod analogue of
 * `previewToolchainPath`: `next start` must never resolve the Builder's
 * own Next or the live worktree's `node_modules`. Falls back to the
 * inherited PATH when the checkout has no frontend package.
 */
export function prodToolchainPath(checkoutDir: string, basePath: string | undefined): string {
  try {
    const frontend = frontendDirFor(checkoutDir);
    if (existsSync(join(frontend, "package.json"))) {
      const sharedBin = join(sharedDepsDirFor(lockfileHash(frontend)), "node_modules", ".bin");
      return `${sharedBin}${delimiter}${basePath ?? ""}`;
    }
  } catch {
    // Unreadable manifests — fall through to the bare inherited PATH.
  }
  return `${basePath ?? ""}`;
}

/**
 * Pure spawn plan for one prod proc (mirrors the preview topology in
 * `defaultSpawnPreview`): api = compiled binary from the release dir,
 * cwd = the frozen checkout it was built from; web = `next start` serving
 * the staged bundle, PORT overridden to the web port (the API's own PORT
 * would otherwise shadow it) with the shared-deps toolchain first on
 * PATH. `worker` has no plan (null): there is no per-org worker daemon —
 * Builder jobs run in-process via the server actions, and the
 * `worker/index.ts` skeleton must never be spawned per-release (it would
 * claim queued jobs out from under the actions).
 */
export function prodSpawnPlan(
  kind: "api" | "web" | "worker",
  opts: ProdSpawnOpts
): ProdSpawnPlan | null {
  if (kind === "worker") return null;
  if (kind === "api") {
    return {
      cmd: join(opts.releaseDir, "api"),
      args: [],
      cwd: opts.checkoutDir,
      env: { ...opts.env, PORT: String(opts.apiPort) },
    };
  }
  return {
    cmd: "next",
    args: ["start", "-p", String(opts.webPort)],
    cwd: join(opts.releaseDir, "web"),
    env: {
      ...opts.env,
      PORT: String(opts.webPort),
      PATH: prodToolchainPath(opts.checkoutDir, opts.env.PATH),
    },
  };
}

/** Pidfile for one prod port pair: `data/prod-pids/<apiPort>-<webPort>.json`. */
export function prodPidFileFor(ports: ProdPorts): string {
  return join(dataDir(), "prod-pids", `${ports.apiPort}-${ports.webPort}.json`);
}

interface ProdPidEntry {
  pid: number;
  /** Substrings that must ALL appear in /proc/<pid>/cmdline before we kill it. */
  expect: string[];
}

type ProdPidFile = Partial<Record<"api" | "web" | "worker", ProdPidEntry>>;

/**
 * Persist one spawned prod proc's identity outside the in-process
 * `runningProd` map, so a later process (post-restart rollback, a fresh
 * driver) can reconcile orphans by port instead of blindly refusing
 * `ports_not_free` — or worse, flipping around live stale procs.
 */
export function recordProdPid(
  ports: ProdPorts,
  kind: "api" | "web" | "worker",
  pid: number,
  expect: string[]
): void {
  const path = prodPidFileFor(ports);
  mkdirSync(join(dataDir(), "prod-pids"), { recursive: true });
  let current: ProdPidFile = {};
  try {
    current = JSON.parse(readFileSync(path, "utf8")) as ProdPidFile;
  } catch {
    current = {};
  }
  current[kind] = { pid, expect };
  writeFileSync(path, JSON.stringify(current));
}

function pidCmdlineMatches(pid: number, expect: string[]): boolean {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
    return expect.every((s) => cmdline.includes(s));
  } catch {
    return false; // unreadable (dead or foreign-owned): never kill blind
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stop orphaned prod procs known ONLY by their pidfile for this port pair
 * (spawned by a previous, now-dead Builder/driver process): kill a pid
 * only when it is alive AND its /proc cmdline matches the recorded
 * expectation (the exact binary / `next start -p <port>`), SIGTERM first,
 * SIGKILL if the ports stay bound. Unknown binders are left alone — the
 * caller's `checkPortsFree` then refuses safely. Returns stopped pids.
 *
 * Bounded hardening, not a supervisor: nothing restarts or health-checks
 * procs (that remains the parked daemon task); this only makes
 * rollback/restart safe against orphans from this fix onward.
 */
export async function stopOrphanedProdProcs(ports: ProdPorts): Promise<number[]> {
  const path = prodPidFileFor(ports);
  let entries: ProdPidFile;
  try {
    entries = JSON.parse(readFileSync(path, "utf8")) as ProdPidFile;
  } catch {
    return [];
  }
  const targets: number[] = [];
  for (const entry of Object.values(entries)) {
    if (!entry || typeof entry.pid !== "number") continue;
    if (pidAlive(entry.pid) && pidCmdlineMatches(entry.pid, entry.expect ?? [])) {
      targets.push(entry.pid);
    }
  }
  if (targets.length === 0) return [];
  for (const pid of targets) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Raced exit: fine.
    }
  }
  const bothFree = async (): Promise<boolean> =>
    (await isPortFree(ports.apiPort)) && (await isPortFree(ports.webPort));
  const deadline = Date.now() + 5_000;
  while (!(await bothFree()) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!(await bothFree())) {
    for (const pid of targets) {
      if (pidAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Raced exit: fine.
        }
      }
    }
    const deadline2 = Date.now() + 2_000;
    while (!(await bothFree()) && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (await bothFree()) {
    try {
      rmSync(path, { force: true });
    } catch {
      // Pidfile cleanup is best-effort; binders are what matter.
    }
  }
  return targets.filter((pid) => !pidAlive(pid));
}

export function defaultSpawnProd(
  kind: "api" | "web" | "worker",
  opts: ProdSpawnOpts
): Stoppable {
  const plan = prodSpawnPlan(kind, opts);
  if (plan === null) {
    // Worker kind: no live daemon exists to supervise (see prodSpawnPlan).
    // Return an already-stopped handle so release/rollback flow uniformly.
    return { stop: async () => {} };
  }
  const proc = spawnPreviewProc(plan);
  if (proc.pid !== undefined) {
    try {
      recordProdPid({ apiPort: opts.apiPort, webPort: opts.webPort }, kind, proc.pid, [
        plan.cmd,
        ...plan.args,
      ]);
    } catch {
      // Pidfile is a reconcile aid, never a spawn blocker.
    }
  }
  return proc;
}

export interface ReleaseResult {
  releaseId: number;
  releaseDir: string;
  dbName: string;
  snapshotPath: string;
  apiPort: number;
  webPort: number;
}

/** Live prod procs keyed by production_releases.id; prior entry stopped post-flip. */
const runningProd = new Map<number, Stoppable[]>();

/**
 * Per-org production-operation locks (I-5), shared by release and rollback
 * and keyed by org slug — the publish-lock precedent (worker/publish.ts
 * per-env `publishLocks`), keyed per org instead of per env. Unlike the
 * publish queue (which waits), a second concurrent release/rollback for
 * the same org REFUSES immediately with a clear error: a double-fired
 * release (double-click/retry during the long rebuild) must not race the
 * first for ports, the shared `releases/<versionId>` dir, spawns, or the
 * flip — and a silent queue would re-ship a stale intent. Different orgs
 * still operate concurrently.
 */
const prodOpLocks = new Set<string>();

function acquireProdOpLock(slug: string): () => void {
  if (prodOpLocks.has(slug)) {
    throw new Error(
      `production release/rollback already in progress for org ${JSON.stringify(slug)} — refusing to race ports, artifacts, or the flip; retry when it finishes`
    );
  }
  prodOpLocks.add(slug);
  return () => {
    prodOpLocks.delete(slug);
  };
}

export function __resetReleaseForTests(): void {
  runningProd.clear();
  prodOpLocks.clear();
}

function prodEnvFor(slug: string, dbName: string, apiPort: number, webPort: number): NodeJS.ProcessEnv {
  assertProdDbName(dbName, slug);
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    // Production builds AND production serving: a Builder dev server's
    // NODE_ENV=development must never leak into prod procs (mirrors
    // previewEnvFor's buildEnvExtra pin).
    NODE_ENV: "production",
    DATABASE_URL: `postgres://${encodeURIComponent(process.env.BUILDER_APP_DB_USER ?? "bop_app")}:${encodeURIComponent(process.env.BUILDER_APP_DB_PASSWORD ?? "devpassword")}@${pgHost()}:${pgPort()}/${dbName}`,
    VEYRA_ENV_PREFIX: envPrefixFor(slug),
    REDIS_URL: redisUrl(),
    API_URL: `http://127.0.0.1:${apiPort}`,
    APP_BASE_URL: `http://${prodHostFor(slug)}`,
    PORT: String(apiPort),
    WEB_PORT: String(webPort),
  };
  return env as NodeJS.ProcessEnv;
}

/**
 * Run the full pre-flip gate set for a release: token budget, recorded
 * validation, live `approved` approval for the EXACT version id + EXACT
 * commit SHA, and the live branch-HEAD compare. Called once up front
 * (cheap refusals before any side effect) and AGAIN immediately before
 * the flip transaction — the build and proc starts between the two take
 * wall-clock time, so anything revoked or moved mid-build must refuse at
 * the flip instead of shipping a stale approval.
 */
async function checkReleaseGates(
  versionId: number,
  ctx: VersionContext,
  deps: ReleaseDeps
): Promise<{ approval: ApprovalStatus; frozen: string }> {
  const exhausted = deps.budgetExhausted ?? isBudgetExhausted;
  if (exhausted(ctx.slug)) {
    throw new Error(`token budget exhausted for org ${JSON.stringify(ctx.slug)}: release paused, preview keeps serving`);
  }
  // Validation gate (closes the Phase 4.2 deferred item): the version's
  // RECORDED validation result must be ok. Legacy rows without a recorded
  // result fail open with a logged warning (see assertVersionValidated).
  assertVersionValidated(versionId);
  const approval = await validApprovalFor(versionId, deps);
  if (!approval) {
    throw new Error(`cannot release version ${versionId}: no live approval in approved state for this exact version (approval_required: missing, revoked, non-approved status, or invalidated by a later commit — approve it first)`);
  }
  // Approval gate: the live approval row must reference this EXACT version
  // id and its EXACT commit SHA. A stale approval frozen at a different
  // SHA — or a hand-inserted row with a NULL/wrong SHA — can never pass:
  // there is no manual-DB-edit path around the release-time compare.
  if (approval.versionId !== versionId) {
    throw new Error(
      `cannot release version ${versionId}: live approval ${approval.id} references version ${approval.versionId} (approval_sha_mismatch: approvals are per-version — approve version ${versionId} itself)`
    );
  }
  if (approval.frozenSha === null || approval.frozenSha !== ctx.commitSha) {
    throw new Error(
      `cannot release version ${versionId}: live approval ${approval.id} is frozen at ${approval.frozenSha} but the version is at ${ctx.commitSha} (approval_sha_mismatch: re-approve the current SHA)`
    );
  }
  // HEAD compare at call time: the branch may have moved since the last
  // check — compare the live HEAD against the frozen SHA now.
  // (Non-null: the exact-match gate above already refused NULL/wrong SHAs.)
  const head = (deps.getBranchHead ?? defaultBranchHead)(ctx.slug);
  const frozen: string = approval.frozenSha as string;
  if (head !== null && head !== frozen) {
    throw new Error(
      `cannot release version ${versionId}: approval is invalid — org branch moved to ${head} after approval of ${frozen}`
    );
  }
  return { approval, frozen };
}

/**
 * Ship an approved version to production: token-budget gate, recorded-
 * validation gate, live approval gate (exact version id + exact frozen
 * SHA), release-time HEAD compare, clean-rebuild the frozen SHA in a
 * pristine checkout, provision the prod DB, run migrations forward,
 * snapshot before the flip, start API+web+worker, gate on readyz, then
 * flip — retaining the prior release.
 *
 * Every refusal throws BEFORE any side effect (no procs, no DB flip), and
 * every error carries a machine-readable code: `approval_required`,
 * `approval_sha_mismatch`, `validation_not_ok`, `ports_not_free`,
 * `snapshot_missing`.
 *
 * TOCTOU note: the gates run once up front AND again immediately before
 * the flip transaction (see `checkReleaseGates` pre-flip call below). The
 * build + proc starts between them take wall-clock time, so an approval
 * revoked — or a branch moved — mid-build must not flip. The pre-flip
 * re-check tears the attempt's procs down and flips nothing.
 */
export async function releaseToProduction(versionId: number, deps: ReleaseDeps = {}): Promise<ReleaseResult> {
  runMigrations();
  const ctx: VersionContext = getVersionContext(versionId);
  const releaseOrg = getDb()
    .prepare("SELECT id FROM organizations WHERE slug = ?")
    .get(ctx.slug) as { id: number } | undefined;
  if (releaseOrg) {
    const releaseVersion = getDb()
      .prepare("SELECT artifact_digest FROM preview_versions WHERE id = ?")
      .get(versionId) as { artifact_digest: string | null } | undefined;
    const lineage = latestAdmittedLineageCheckpoint(releaseOrg.id);
    const admission = enforcePromotionOrReleaseAdmission({
      organizationId: releaseOrg.id,
      entryPoint: "releaseToProduction",
      operationKind: "release",
      attemptKey: `version-${versionId}`,
      lineageCheckpointId: lineage?.checkpointId ?? "",
      versionManifestDigest: versionManifestDigestFor({
        versionId,
        commitSha: ctx.commitSha,
        artifactDigest: releaseVersion?.artifact_digest ?? null,
      }),
      loadStateDocument: () => loadAdmissionStateDocumentForOrganization(releaseOrg.id),
    });
    assertEntryPointProceed("releaseToProduction", admission);
  }
  // I-5: per-org lock shared with rollbackProduction — a concurrent second
  // release refuses here instead of racing ports/artifacts/flip.
  const releaseLock = acquireProdOpLock(ctx.slug);
  try {
    return await releaseToProductionLocked(versionId, ctx, deps);
  } finally {
    releaseLock();
  }
}

/** Release body: runs under the caller's per-org production lock. */
async function releaseToProductionLocked(
  versionId: number,
  ctx: VersionContext,
  deps: ReleaseDeps
): Promise<ReleaseResult> {
  let { approval, frozen } = await checkReleaseGates(versionId, ctx, deps);

  const { dbName } = await (deps.provisionProdDb ?? defaultProvisionProdDb)(ctx.slug);
  assertProdDbName(dbName, ctx.slug);
  // Frozen checkout BEFORE migrations: the migration set that runs is the
  // one in the tree being shipped (its `backend/migrations`), never the
  // live worktree's — HEAD may have moved since approval.
  const checkoutDir = await (deps.cleanCheckout ?? ensureReleaseCheckout)(frozen);
  // Forward-only additive migrations run BEFORE the snapshot/flip and stay
  // applied even if the attempt later fails: that is safe because (a) the
  // migration-safety gate only ever allows additive changes (nothing is
  // destroyed), (b) the pre-flip snapshot is taken AFTER them, so a
  // rollback restores exactly this migrated schema, and (c) a failed
  // attempt flips no pointer — the next attempt re-runs the same forward
  // set against a DB that already has them.
  await (deps.runMigrationsForward ??
    (async (db: string) => applyMigrationsToDatabase(db, checkoutDir)))(dbName, {
    slug: ctx.slug,
    checkoutDir,
  });

  // Snapshot BEFORE the flip: rollback restores exactly this. An empty
  // snapshot path means there is nothing to roll back to — refuse rather
  // than flipping without a safety net.
  const snapshotPath = await (deps.snapshotDb ?? defaultSnapshotDb)(dbName, ctx.slug);
  if (typeof snapshotPath !== "string" || snapshotPath.length === 0) {
    throw new Error(`cannot release version ${versionId}: pre-flip snapshot is missing (snapshot_missing: refusing to flip without a rollback snapshot)`);
  }

  // Ports are allocated ONCE and reused for both the build and the bind: a
  // second scan could diverge under a concurrent allocation and bake the
  // wrong API_URL into the web bundle. The chosen pair must probe free
  // before anything spawns — a taken pair refuses with `ports_not_free`.
  const ports = await (deps.findPorts ?? findProdPorts)(ctx.slug);
  await (deps.checkPortsFree ?? checkProdPortsFree)(ports);
  // Frozen rebuild: production builds MUST come from a pristine checkout
  // of the frozen commit SHA — never the live org worktree (its HEAD can
  // move) and never byte-promotion of preview artifacts (API_URL is baked
  // into `.next/routes-manifest.json` per environment). The checkout above
  // (taken before migrations) is reused here, so build and migrate anchor
  // on the exact same tree.
  const releaseDir = await (deps.buildRelease ??
    (async (wt, vid, opts) => {
      const { buildRelease } = await import("./publish");
      return buildRelease(wt, vid, { apiPort: opts?.apiPort ?? ports.apiPort });
    }))(checkoutDir, versionId, { apiPort: ports.apiPort });

  const env = prodEnvFor(ctx.slug, dbName, ports.apiPort, ports.webPort);
  const spawn = deps.spawnProd ?? defaultSpawnProd;
  const spawnOpts: ProdSpawnOpts = { releaseDir, checkoutDir, apiPort: ports.apiPort, webPort: ports.webPort, env };
  const procs: Stoppable[] = [];
  try {
    procs.push(await spawn("api", spawnOpts));
    procs.push(await spawn("web", spawnOpts));
    procs.push(await spawn("worker", spawnOpts));
  } catch (err) {
    await Promise.all(procs.map((p) => p.stop()));
    throw err;
  }
  const wait = deps.waitReady ?? ((url: string) => waitForReadyz(url));
  try {
    await wait(`http://127.0.0.1:${ports.apiPort}/api/v1/readyz`);
  } catch (err) {
    await Promise.all(procs.map((p) => p.stop()));
    throw err;
  }

  // Pre-flip TOCTOU re-check: the build + proc starts above took
  // wall-clock time, so re-run the full gate set NOW, immediately before
  // the flip transaction. An approval revoked (or a branch moved) mid-build
  // tears the attempt down here — procs stopped, pointer untouched — and
  // the flip below only ever runs on freshly verified gates.
  try {
    ({ approval, frozen } = await checkReleaseGates(versionId, ctx, deps));
  } catch (err) {
    await Promise.all(procs.map((p) => p.stop()));
    throw err;
  }

  const db = getDb();
  const org = resolveOrg(ctx.slug);
  const prev = db
    .prepare("SELECT id FROM production_releases WHERE organization_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1")
    .get(org.id) as { id: number } | undefined;
  const tx = db.transaction(() => {
    if (prev) db.prepare("UPDATE production_releases SET status = 'superseded' WHERE id = ?").run(prev.id);
    const row = db
      .prepare(
        `INSERT INTO production_releases
           (organization_id, version_id, status, snapshot_path, frozen_commit_sha, prod_db_name, prior_release_id, api_port, web_port, approval_id)
         VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?) RETURNING id`
      )
      .get(
        org.id,
        versionId,
        snapshotPath,
        frozen,
        dbName,
        prev?.id ?? null,
        ports.apiPort,
        ports.webPort,
        approval.id
      ) as { id: number };
    return row.id;
  });
  const releaseId = tx();
  runningProd.set(releaseId, procs);

  if (prev) {
    const old = runningProd.get(prev.id);
    if (old) {
      runningProd.delete(prev.id);
      await Promise.all(old.map((p) => p.stop()));
    }
  }
  return { releaseId, releaseDir, dbName, snapshotPath, apiPort: ports.apiPort, webPort: ports.webPort };
}

/**
 * Roll back production: restore the pre-flip `pg_dump` snapshot into the
 * prod DB, re-publish the prior release (clean rebuild of its frozen SHA
 * with its retained frozen ports), gate on readyz, and flip the active
 * pointer back — marking the bad release `superseded`. Forward-only
 * migrations are never undone with `migrate down` — the dump restore is
 * the rollback.
 *
 * History is a stack walk, never a single undo slot: the bad release's
 * `prior_release_id` chain is untouched, so rolling back again walks to
 * the next-older retained release (and a later release re-anchors the
 * stack at the current active row).
 *
 * A failed rollback (rebuild/spawn/readyz after the restore) flips
 * nothing: retry the rollback — the restore is idempotent and the active
 * row still carries its snapshot.
 */
export async function rollbackProduction(orgRef: OrgRef, deps: ReleaseDeps = {}): Promise<ReleaseResult & { version: number }> {
  runMigrations();
  const { id: orgId, slug } = resolveOrg(orgRef);
  const rollbackAdmission = enforceEntryPointAdmission({
    organizationId: orgId,
    entryPoint: "rollbackProduction",
    operationKind: "rollback",
  });
  assertEntryPointProceed("rollbackProduction", rollbackAdmission);
  // I-5: same per-org lock as releaseToProduction — a rollback racing an
  // in-flight release (or vice versa) refuses instead of clobbering the
  // flip with unconditional status updates.
  const releaseLock = acquireProdOpLock(slug);
  try {
    return await rollbackProductionLocked(orgId, slug, deps);
  } finally {
    releaseLock();
  }
}

/** Rollback body: runs under the caller's per-org production lock. */
async function rollbackProductionLocked(
  orgId: number,
  slug: string,
  deps: ReleaseDeps
): Promise<ReleaseResult & { version: number }> {
  const db = getDb();
  const current = db
    .prepare(
      "SELECT * FROM production_releases WHERE organization_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1"
    )
    .get(orgId) as
    | {
        id: number;
        version_id: number;
        snapshot_path: string | null;
        prod_db_name: string | null;
        prior_release_id: number | null;
        api_port: number | null;
        web_port: number | null;
      }
    | undefined;
  if (!current) throw new Error(`no active production release for org ${JSON.stringify(slug)}`);
  if (current.prior_release_id == null) {
    throw new Error(`nothing to roll back to for org ${JSON.stringify(slug)}: no prior production release retained`);
  }
  const prior = db
    .prepare("SELECT * FROM production_releases WHERE id = ?")
    .get(current.prior_release_id) as
    | { id: number; version_id: number; frozen_commit_sha: string | null; prod_db_name: string | null; api_port: number | null; web_port: number | null }
    | undefined;
  if (!prior) throw new Error(`prior production release ${current.prior_release_id} is gone; cannot roll back`);
  const dbName = current.prod_db_name ?? prodDbNameFor(slug);
  assertProdDbName(dbName, slug);
  if (!current.snapshot_path) throw new Error(`active release ${current.id} has no pre-flip snapshot; refusing rollback`);

  const priorCtx = getVersionContext(prior.version_id);
  // Reuse the retained frozen ports; scan only when the prior release predates
  // port persistence (single scan — see the release path note above).
  const needFreshPorts = prior.api_port == null || prior.web_port == null;
  const freshPorts = needFreshPorts ? await (deps.findPorts ?? findProdPorts)(slug) : null;
  const ports: ProdPorts = {
    apiPort: prior.api_port ?? (freshPorts as ProdPorts).apiPort,
    webPort: prior.web_port ?? (freshPorts as ProdPorts).webPort,
  };
  // Ports gate BEFORE the DB restore (review I3): reconcile orphaned procs
  // by pidfile (a previous Builder/driver process may have left them
  // bound with an empty in-process map), then require the retained pair
  // free. A refusal here leaves DB + pointer untouched — previously this
  // check ran after restore-first, stranding restored data under the bad
  // pointer. Unknown binders still refuse (safe, pre-restore).
  await stopOrphanedProdProcs(ports);
  await (deps.checkPortsFree ?? checkProdPortsFree)(ports);
  // Also take down the bad release's orphaned procs (pidfile-known only)
  // so they stop serving the bad code once the rollback proceeds; the
  // in-process handles are stopped post-flip below as before.
  if (current.api_port != null && current.web_port != null) {
    await stopOrphanedProdProcs({ apiPort: current.api_port, webPort: current.web_port });
  }

  // Ordering decision (deliberate restore-before-rebuild): the restore runs
  // BEFORE the rebuild/spawn/readyz below (but AFTER the ports gate above).
  // Rebuilding first would run the OLD code against the NEW (bad-release)
  // schema for readyz — a backward-incompatible migration would fail
  // readyz spuriously even though the rollback itself would succeed.
  // Restore-first guarantees readyz runs against the exact snapshot state
  // the prior release serves.
  //
  // Known skew on rollback FAILURE: if the rebuild/spawn/readyz below
  // fails, the prod DB is already restored while the pointer still names
  // the bad release (restored data, bad pointer). That state is safe and
  // self-healing: the snapshot restore is idempotent, nothing flipped, and
  // a RETRY re-reads the same active row (snapshot_path intact) and walks
  // the same ports-gate → restore → rebuild → readyz → flip path to
  // consistency. Never "fix" a failed rollback by hand-editing the
  // pointer — just retry the rollback. (Proven by the retry-after-failure
  // test in worker/release-safety.test.ts.)
  await (deps.restoreDb ?? defaultRestoreDb)(dbName, current.snapshot_path);

  // Frozen rebuild of the prior release: pristine checkout of the SHA the
  // prior release shipped (recorded at release time, falling back to the
  // version's current SHA) — never the live org worktree. The default
  // rebuilds for real (deterministic for the frozen SHA + retained ports,
  // so API_URL bakes identically); the old stub returned a
  // `prodReleaseDirFor` path `buildRelease` never populates.
  const priorSha = prior.frozen_commit_sha ?? priorCtx.commitSha;
  const checkoutDir = await (deps.cleanCheckout ?? ensureReleaseCheckout)(priorSha);
  const releaseDir = await (deps.buildRelease ??
    (async (wt, vid, opts) => {
      const { buildRelease } = await import("./publish");
      return buildRelease(wt, vid, { apiPort: opts?.apiPort ?? ports.apiPort });
    }))(checkoutDir, prior.version_id, { apiPort: ports.apiPort });
  const env = prodEnvFor(slug, dbName, ports.apiPort, ports.webPort);
  const spawn = deps.spawnProd ?? defaultSpawnProd;
  const spawnOpts: ProdSpawnOpts = { releaseDir, checkoutDir, apiPort: ports.apiPort, webPort: ports.webPort, env };
  // Same push-with-cleanup pattern as the release path: a failing later
  // spawn must not leak the already-started procs.
  const procs: Stoppable[] = [];
  try {
    procs.push(await spawn("api", spawnOpts));
    procs.push(await spawn("web", spawnOpts));
    procs.push(await spawn("worker", spawnOpts));
  } catch (err) {
    await Promise.all(procs.map((p) => p.stop()));
    throw err;
  }
  const wait = deps.waitReady ?? ((url: string) => waitForReadyz(url));
  try {
    await wait(`http://127.0.0.1:${ports.apiPort}/api/v1/readyz`);
  } catch (err) {
    await Promise.all(procs.map((p) => p.stop()));
    throw err;
  }

  const tx = db.transaction(() => {
    db.prepare("UPDATE production_releases SET status = 'superseded' WHERE id = ?").run(current.id);
    db.prepare("UPDATE production_releases SET status = 'active' WHERE id = ?").run(prior.id);
  });
  tx();
  runningProd.set(prior.id, procs);
  const old = runningProd.get(current.id);
  if (old) {
    runningProd.delete(current.id);
    await Promise.all(old.map((p) => p.stop()));
  }
  void priorCtx;
  return { releaseId: prior.id, releaseDir, dbName, snapshotPath: current.snapshot_path, apiPort: ports.apiPort, webPort: ports.webPort, version: prior.version_id };
}
