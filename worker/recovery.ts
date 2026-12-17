/**
 * Phase 2.3 failure recovery + startup reconciler.
 *
 * Gap: a Builder restart orphans state the daemons only track in memory.
 * `jobs` rows stick in `running` (app/orgs/actions.ts `launchInBackground`
 * marks done/failed only in-process), preview procs in worker/publish.ts
 * `running` are lost, the mirror fetch lock in lib/git.ts can go stale, and
 * `buildRelease` partial dirs from an interrupted flip linger. Nothing
 * reconciles any of this on boot — until now.
 *
 * `reconcileOnStartup()` is idempotent and safe to run on every boot:
 *  - (a) jobs stuck in `running`/`claimed` whose `claimed_at`/`created_at`
 *        is older than `staleJobMs` (default 0: every non-terminal row is
 *        from a dead process, since no worker is alive at boot) are marked
 *        `failed` with the failure stashed in `payload_json.error`
 *        (jobs has no error column — same convention as worker/generate.ts
 *        and app/orgs/actions.ts). Fresh rows (< staleJobMs) are left alone.
 *  - (b) ACTIVE preview_versions whose procs are not listening are reported
 *        in `orphanedPreviews` — NEVER restarted or stopped here; the
 *        operator restarts them. The `route()` DB fallback keeps resolving
 *        (possibly to a dead port) so the outage is visible, not silent.
 *  - (c) mirror fetch locks older than 5 min are broken (same mkdir/pid-file
 *        semantics as `withFetchLock` in lib/git.ts, which is not exported:
 *        pid-file timestamp wins, directory mtime is the fallback when a
 *        crash landed between mkdir and the pid write).
 *  - (d) `data/releases/<id>/` dirs with no matching preview_versions row,
 *        or containing a `.build-failed` marker, are removed (failed builds
 *        leave nothing that looks releasable). Interrupted publishes — an
 *        env with NO active version whose inactive version already has a
 *        release dir (build done, flip never happened) — are reported in
 *        `interrupted` and NEVER auto-flipped. (Heuristic: once an env has
 *        an active version, inactive+dir rows are ordinary superseded
 *        versions, not interruptions.)
 *  - (e) `customization_iterations` rows stuck in `running` are paused
 *        (spec §7: boot reconciles to paused, never auto-reruns): the
 *        previous Builder process died mid-iteration, so the row is
 *        stranded holding the org's single-flight slot forever unless
 *        paused here. The restart is appended to the row's `error`; the
 *        operator resumes explicitly from the failed stage. Still-running
 *        `iteration_stages` rows for paused/stranded iterations (including
 *        legacy open stages on iterations that were already non-running)
 *        are closed as `failed` with `finished_at` and a recovery note,
 *        preserving their artifacts/original errors. Only `running`
 *        iteration rows are transitioned — terminal/escalated rows are final
 *        operator/worker decisions and stay as they are.
 *
 * Everything is dry-runnable (`dryRun: true` reports without mutating) and
 * re-running changes nothing further (jobs already terminal, locks/dirs
 * gone; `orphanedPreviews`/`interrupted` are read-only reports).
 *
 * BOOT WIRING: `runWorkerEntrypoint` in worker/index.ts awaits this once
 * after `runMigrations()` and before claiming work, logging recoverySummary.
 * `defaultIsAlive` does real TCP connects to 127.0.0.1 and is the only
 * network touch; pass `isAlive` to stub it in tests.
 */

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { connect } from "node:net";
import { getDb, runMigrations } from "../lib/db";
import { dataDir } from "../lib/git";
import { closeOpenStages, transitionIteration } from "../lib/pipeline-state";

/** Stale-lock age, mirroring LOCK_STALE_MS in lib/git.ts (not exported). */
const FETCH_LOCK_STALE_MS = 5 * 60_000;

/** Marker file that designates a release dir as a failed build artifact. */
const BUILD_FAILED_MARKER = ".build-failed";

/** Probe liveness of one active version's procs. */
export type IsAliveCheck = (apiPort: number, webPort: number) => boolean | Promise<boolean>;

export interface OrphanedPreview {
  versionId: number;
  envId: number;
  slug: string;
  host: string;
  apiPort: number | null;
  webPort: number | null;
  reason: string;
}

export interface InterruptedPublish {
  versionId: number;
  envId: number;
  slug: string;
  releaseDir: string;
}

export interface RecoveryResult {
  /** Jobs flipped running/claimed -> failed (ids). */
  jobsMarked: number[];
  /** Fetch-lock dirs broken. */
  staleLocks: string[];
  /** Partial release dirs removed. */
  partialDirs: string[];
  /** Active versions whose procs are not listening (report-only). */
  orphanedPreviews: OrphanedPreview[];
  /** Built-but-never-flipped versions on envs with no active version (report-only). */
  interrupted: InterruptedPublish[];
  /** Iterations flipped running -> paused (ids). */
  iterationsPaused: number[];
  /** Open stage rows closed (or, under dryRun, would be closed) (ids). */
  stagesClosed: number[];
}

export interface RecoveryOptions {
  /** Report without mutating (no job updates, no lock breaks, no dir removals). */
  dryRun?: boolean;
  /** Jobs older than this (by claimed_at, else created_at) are reaped. Default 0 (reap all). */
  staleJobMs?: number;
  /** Injectable clock (tests). */
  now?: number;
  /** Injectable liveness probe (default: TCP connect to both ports). */
  isAlive?: IsAliveCheck;
  /** Injectable releases root (default: <dataDir>/releases). */
  releasesRoot?: string;
  /** Injectable fetch-lock dir (default: <dataDir>/mirror.fetch.lock). */
  fetchLockDir?: string;
}

/** Compact one-line summary for boot logs. */
export function recoverySummary(r: RecoveryResult): string {
  return (
    `jobsMarked=${r.jobsMarked.length} staleLocks=${r.staleLocks.length} ` +
    `partialDirs=${r.partialDirs.length} orphaned=${r.orphanedPreviews.length} ` +
    `interrupted=${r.interrupted.length} iterationsPaused=${r.iterationsPaused.length} ` +
    `stagesClosed=${r.stagesClosed.length}`
  );
}

function tcpReachable(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        // Already closed; the verdict stands.
      }
      resolve(ok);
    };
    const sock = connect({ host: "127.0.0.1", port });
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.setTimeout(timeoutMs, () => done(false));
  });
}

/** Default probe: alive only when BOTH the api and web ports accept TCP. */
export async function defaultIsAlive(apiPort: number, webPort: number): Promise<boolean> {
  const [api, web] = await Promise.all([tcpReachable(apiPort), tcpReachable(webPort)]);
  return api && web;
}

function parseJobTimeMs(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Phase (a): fail jobsorphaned by a dead Builder process. Returns marked ids. */
function reapStaleJobs(now: number, staleJobMs: number, dryRun: boolean): number[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, status, payload_json, claimed_at, created_at FROM jobs
        WHERE status IN ('running', 'claimed') ORDER BY id`
    )
    .all() as {
    id: number;
    status: string;
    payload_json: string;
    claimed_at: string | null;
    created_at: string;
  }[];
  const marked: number[] = [];
  for (const row of rows) {
    const at = parseJobTimeMs(row.claimed_at) ?? parseJobTimeMs(row.created_at);
    // Unparseable timestamps fail closed: a job with no trustworthy claim
    // time cannot be proven fresh, so it is reaped like any stale row.
    if (at !== null && now - at < staleJobMs) continue;
    marked.push(row.id);
    if (dryRun) continue;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(row.payload_json ?? "{}") as Record<string, unknown>;
    } catch {
      // Corrupt payload never blocks failure bookkeeping.
    }
    payload.error = `builder restart (job stuck in '${row.status}'; previous Builder process did not finish it)`;
    db.prepare("UPDATE jobs SET status = 'failed', payload_json = ? WHERE id = ?").run(
      JSON.stringify(payload),
      row.id
    );
  }
  return marked;
}

function fetchLockAgeMs(lockDir: string, now: number): number | null {
  if (!existsSync(lockDir)) return null;
  try {
    const raw = readFileSync(join(lockDir, "pid"), "utf8").trim();
    const at = Number(raw.split(":")[1] ?? NaN);
    if (Number.isFinite(at)) return now - at;
  } catch {
    // No/unreadable pid file — fall through to the directory mtime so a
    // crash between mkdir and the pid write still becomes breakable.
  }
  try {
    return now - statSync(lockDir).mtimeMs;
  } catch {
    return null;
  }
}

const STRANDED_ITERATION_NOTE =
  "builder restart: iteration was running when the previous Builder process died; " +
  "paused on boot — resume explicitly";
const STRANDED_STAGE_NOTE =
  "builder restart: stage was still running when the previous Builder process died; " +
  "closed on boot with the paused iteration";
const STALE_STAGE_NOTE =
  "builder recovery: stale running stage closed on boot because its iteration was no longer running";

/**
 * Phase (e): pause iterations stranded in `running` by the dead process
 * (spec §7 — boot reconciles to paused; resume stays explicit), closing
 * every still-running child stage with a terminal status + finished_at +
 * recovery note. A second pass closes legacy open stages left on already
 * non-running iterations (e.g. rows paused by an earlier boot before stage
 * cleanup existed). Dry-run reports the same ids without mutating rows.
 */
function reconcileStrandedIterations(dryRun: boolean): {
  iterationsPaused: number[];
  stagesClosed: number[];
} {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, error FROM customization_iterations WHERE status = 'running' ORDER BY id")
    .all() as { id: number; error: string | null }[];
  const paused: number[] = [];
  const stagesClosed: number[] = [];
  for (const row of rows) {
    paused.push(row.id);
    stagesClosed.push(...closeOpenStages(row.id, STRANDED_STAGE_NOTE, { dryRun }));
    if (dryRun) continue;
    const combined = row.error ? `${row.error}; ${STRANDED_ITERATION_NOTE}` : STRANDED_ITERATION_NOTE;
    transitionIteration(row.id, "paused", { error: combined.slice(0, 4000) });
  }
  const staleIterations = db
    .prepare(
      `SELECT DISTINCT s.iteration_id AS id
         FROM iteration_stages s
         JOIN customization_iterations i ON i.id = s.iteration_id
        WHERE s.status = 'running' AND i.status != 'running'
        ORDER BY s.iteration_id`
    )
    .all() as { id: number }[];
  for (const row of staleIterations) {
    stagesClosed.push(...closeOpenStages(row.id, STALE_STAGE_NOTE, { dryRun }));
  }
  return { iterationsPaused: paused, stagesClosed };
}

/** Phase (c): break a stale mirror fetch lock. Returns the lock dir when broken. */
function breakStaleFetchLock(lockDir: string, now: number, dryRun: boolean): string[] {
  const age = fetchLockAgeMs(lockDir, now);
  if (age === null || age <= FETCH_LOCK_STALE_MS) return [];
  if (!dryRun) rmSync(lockDir, { recursive: true, force: true });
  return [lockDir];
}

/** Phase (d): remove stray/failed release dirs. Returns removed dir paths. */
function sweepPartialReleases(releasesRoot: string, dryRun: boolean): string[] {
  let entries: string[];
  try {
    entries = readdirSync(releasesRoot);
  } catch {
    return [];
  }
  const db = getDb();
  const removed: string[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const dir = join(releasesRoot, entry);
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    const versionRow = db.prepare("SELECT id FROM preview_versions WHERE id = ?").get(Number(entry)) as
      | { id: number }
      | undefined;
    const failedMarker = existsSync(join(dir, BUILD_FAILED_MARKER));
    if (versionRow && !failedMarker) continue;
    if (!dryRun) rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/** Phase (b): active versions whose procs are not listening (report-only). */
async function findOrphanedPreviews(isAlive: IsAliveCheck): Promise<OrphanedPreview[]> {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT v.id AS versionId, v.environment_id AS envId, o.slug AS slug, e.host AS host,
              v.api_port AS apiPort, v.web_port AS webPort
        FROM preview_versions v
        JOIN preview_environments e ON e.id = v.environment_id
        JOIN organizations o ON o.id = e.organization_id
        WHERE v.is_active = 1 ORDER BY v.id`
    )
    .all() as {
    versionId: number;
    envId: number;
    slug: string;
    host: string;
    apiPort: number | null;
    webPort: number | null;
  }[];
  const orphaned: OrphanedPreview[] = [];
  for (const row of rows) {
    if (row.apiPort == null || row.webPort == null) {
      orphaned.push({ ...row, reason: "no persisted ports on the version row; cannot probe liveness" });
      continue;
    }
    let alive = false;
    try {
      alive = await isAlive(row.apiPort, row.webPort);
    } catch {
      alive = false; // probe failure reads as dead, never as healthy
    }
    if (!alive) {
      orphaned.push({ ...row, reason: "preview proc not listening (active version unreachable)" });
    }
  }
  return orphaned;
}

/**
 * Interrupted publishes: envs with NO active version where an inactive
 * version already has a release dir on disk (build done, flip never
 * happened). Flagged only — auto-flipping could serve an unvalidated or
 * half-staged bundle.
 */
function findInterruptedPublishes(releasesRoot: string): InterruptedPublish[] {
  const db = getDb();
  const envs = db
    .prepare(
      `SELECT e.id AS envId, o.slug AS slug FROM preview_environments e
        JOIN organizations o ON o.id = e.organization_id
        WHERE e.kind = 'preview'
          AND NOT EXISTS (SELECT 1 FROM preview_versions v WHERE v.environment_id = e.id AND v.is_active = 1)`
    )
    .all() as { envId: number; slug: string }[];
  const flagged: InterruptedPublish[] = [];
  for (const env of envs) {
    const versions = db
      .prepare("SELECT id FROM preview_versions WHERE environment_id = ? AND is_active = 0 ORDER BY id")
      .all(env.envId) as { id: number }[];
    for (const v of versions) {
      const releaseDir = join(releasesRoot, String(v.id));
      if (existsSync(releaseDir)) {
        flagged.push({ versionId: v.id, envId: env.envId, slug: env.slug, releaseDir });
      }
    }
  }
  return flagged;
}

/**
 * Run every recovery phase. Idempotent: re-running marks/breaks/removes
 * nothing further (orphaned/interrupted are read-only reports by design).
 */
export async function reconcileOnStartup(opts: RecoveryOptions = {}): Promise<RecoveryResult> {
  runMigrations();
  const now = opts.now ?? Date.now();
  const dryRun = opts.dryRun ?? false;
  const staleJobMs = opts.staleJobMs ?? 0;
  const releasesRoot = opts.releasesRoot ?? join(dataDir(), "releases");
  const lockDir = opts.fetchLockDir ?? join(dataDir(), "mirror.fetch.lock");
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const jobsMarked = reapStaleJobs(now, staleJobMs, dryRun);
  const { iterationsPaused, stagesClosed } = reconcileStrandedIterations(dryRun);
  const staleLocks = breakStaleFetchLock(lockDir, now, dryRun);
  const partialDirs = sweepPartialReleases(releasesRoot, dryRun);
  const orphanedPreviews = await findOrphanedPreviews(isAlive);
  const interrupted = findInterruptedPublishes(releasesRoot);
  return {
    jobsMarked,
    staleLocks,
    partialDirs,
    orphanedPreviews,
    interrupted,
    iterationsPaused,
    stagesClosed,
  };
}
