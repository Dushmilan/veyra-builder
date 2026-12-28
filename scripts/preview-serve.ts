import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readlinkSync, readFileSync, realpathSync, writeFileSync, rmSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Client } from "pg";
import { validateAppSpec } from "../lib/app-spec";
import { applyAppSpecToCandidate, type ApplyAppSpecResult } from "../lib/app-apply";
import { seedUuid } from "../lib/seed";

/**
 * Deterministic real serving harness for a generated application version.
 *
 * Starts the Go API and the built Next.js app for one validated version
 * checkout against a real Postgres database and Redis, applies the version's
 * canonical app-spec/app.json + app-spec/seed.json, and verifies login,
 * authenticated API and rendered pages. Used by the workflow evaluator
 * (M3) instead of the benchmark's deterministic serving-layer fakes.
 *
 * Linux/WSL host expected (Postgres, Redis, Go API binary, Next build).
 *
 * Usage:
 *   tsx scripts/preview-serve.ts start --run-root <dir> --sha <40hex> --api-bin <binary>
 *   tsx scripts/preview-serve.ts status --state-file <path>
 *   tsx scripts/preview-serve.ts stop --state-file <path>
 */

interface ServeState {
  sha: string;
  slug: string;
  orgId: string;
  apiPort: number;
  webPort: number;
  apiPid: number;
  webPid: number;
  apiUrl: string;
  webUrl: string;
  stateFile: string;
  startedAt: string;
  specSha256: string;
  seedRows: number;
  /** Command/cwd/title identity used to verify recorded PIDs before signalling them. */
  apiCommand?: string;
  webCommand?: string;
  webCwd?: string;
  webExecutable?: string;
}

interface Flags {
  command: "start" | "status" | "stop";
  runRoot?: string;
  sha?: string;
  apiBin?: string;
  slug: string;
  stateFile?: string;
  apiPort: number;
  webPort: number;
  pgHost: string;
  pgPort: number;
  pgAdminUser: string;
  pgAdminPassword: string;
  pgUser: string;
  pgPassword: string;
  dbName?: string;
  redisPort: number;
  internalToken: string;
  verifyEmail?: string;
  verifyPassword?: string;
  verifyPath?: string;
  resetDb: boolean;
  cleanSeed: boolean;
}

function argValue(args: string[], key: string): string | undefined {
  const prefix = `--${key}=`;
  for (const a of args) {
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  const idx = args.indexOf(`--${key}`);
  if (idx < 0) return undefined;
  const next = args[idx + 1];
  return next !== undefined && !next.startsWith("--") ? next : "1";
}

function hasFlag(args: string[], key: string): boolean {
  const value = argValue(args, key);
  return value !== undefined && value !== "0" && value !== "false";
}

function parseFlags(argv: string[]): Flags {
  const command = (argv[0] ?? "start") as Flags["command"];
  if (!["start", "status", "stop"].includes(command)) {
    throw new Error(`unknown command ${JSON.stringify(command)} (expected start|status|stop)`);
  }
  return {
    command,
    runRoot: argValue(argv, "run-root"),
    sha: argValue(argv, "sha"),
    apiBin: argValue(argv, "api-bin"),
    slug: argValue(argv, "slug") ?? "bench-legacy",
    stateFile: argValue(argv, "state-file"),
    apiPort: Number(argValue(argv, "api-port") ?? "8080"),
    webPort: Number(argValue(argv, "web-port") ?? "3200"),
    pgHost: argValue(argv, "pg-host") ?? "127.0.0.1",
    pgPort: Number(argValue(argv, "pg-port") ?? "5440"),
    pgAdminUser: argValue(argv, "pg-admin-user") ?? "builder",
    pgAdminPassword: argValue(argv, "pg-admin-password") ?? "builder",
    pgUser: argValue(argv, "pg-user") ?? "bop_app",
    pgPassword: argValue(argv, "pg-password") ?? "devpassword",
    dbName: argValue(argv, "db-name"),
    redisPort: Number(argValue(argv, "redis-port") ?? "6385"),
    internalToken: argValue(argv, "internal-token") ?? "local-dev-internal-token",
    verifyEmail: argValue(argv, "verify-email"),
    verifyPassword: argValue(argv, "verify-password"),
    verifyPath: argValue(argv, "verify-path"),
    resetDb: hasFlag(argv, "reset-db"),
    cleanSeed: hasFlag(argv, "clean-seed"),
  };
}

function statePathFor(flags: Flags): string {
  if (flags.stateFile) return resolve(flags.stateFile);
  if (flags.runRoot) return join(resolve(flags.runRoot), "preview-serve.json");
  throw new Error("provide --state-file or --run-root");
}

function versionDirFor(flags: Flags): string {
  if (!flags.runRoot) throw new Error("start requires --run-root");
  if (!flags.sha || !/^[a-f0-9]{40}$/.test(flags.sha)) {
    throw new Error("start requires --sha <40 lowercase hex>");
  }
  const root = resolve(flags.runRoot);
  const versioned = [
    join(root, "legacy", "data", "validate", flags.sha),
    join(root, "data", "validate", flags.sha),
    join(root, "validate", flags.sha),
  ];
  for (const candidate of versioned) {
    if (existsSync(join(candidate, "frontend", ".next"))) return candidate;
  }
  // Any benchmark arm keeps its per-arm data dir under <runRoot>/<arm>/data.
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = join(root, entry.name, "data", "validate", flags.sha);
      if (existsSync(join(candidate, "frontend", ".next"))) return candidate;
    }
  } catch {
    // Root unreadable: fall through to the explicit error below.
  }
  // Root fallback is only valid when the checkout HEAD actually matches the
  // requested sha; otherwise it would silently evaluate a different version
  // while recording the requested sha in evidence metadata.
  if (existsSync(join(root, "frontend", ".next"))) {
    try {
      const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (head === flags.sha) return root;
    } catch {
      // Not a git checkout or HEAD unreadable: cannot prove the version.
    }
  }
  throw new Error(
    `no built frontend/.next found for ${flags.sha} under ${versioned.join(", ")} ` +
      `(root fallback rejected: ${root} does not match the requested sha)`
  );
}

async function waitFor(
  label: string,
  url: string,
  timeoutMs = 30_000,
  headers: Record<string, string> = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`timed out waiting for ${label} (${url}): ${last}`);
}

async function ensureDatabase(flags: Flags, dbName: string): Promise<string> {
  const dbUrl = `postgres://${flags.pgUser}:${flags.pgPassword}@${flags.pgHost}:${flags.pgPort}/${dbName}`;
  const admin = new Client({
    host: flags.pgHost,
    port: flags.pgPort,
    user: flags.pgAdminUser,
    password: flags.pgAdminPassword,
    database: "postgres",
  });
  await admin.connect();
  try {
    const escaped = dbName.replace(/"/g, '""');
    if (flags.resetDb) {
      // Terminate active connections so a fresh deterministic DB is possible.
      await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [dbName]
      );
      await admin.query(`DROP DATABASE IF EXISTS "${escaped}"`);
    }
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (exists.rowCount === 0) {
      await admin.query(`CREATE DATABASE "${escaped}" OWNER "${flags.pgUser.replace(/"/g, '""')}"`);
    }
  } finally {
    await admin.end();
  }
  const check = new Client({ connectionString: dbUrl });
  await check.connect();
  await check.end();
  return dbUrl;
}

function spawnDetached(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logPath: string
): number {
  mkdirSync(dirname(logPath), { recursive: true });
  const out = openSync(logPath, "a");
  const child = spawn(cmd, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  if (!child.pid) throw new Error(`failed to spawn ${cmd}`);
  return child.pid;
}

function terminatePid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already stopped.
    }
  }
}

function stopPids(pids: number[]): void {
  for (const pid of pids) terminatePid(pid);
}

/**
 * Verify a recorded PID still belongs to the process we spawned before
 * signalling it. Prevents a stale state file (e.g. after reboot/PID reuse)
 * from killing an unrelated process group. The Next.js process rewrites its
 * process title, so web identity is checked via cwd + executable.
 */
interface PidIdentity {
  cmdArgs?: string[];
  cwd?: string;
  executable?: string;
}

function pidMatchesIdentity(pid: number, identity: PidIdentity): boolean {
  if (!existsSync("/proc/self/cmdline")) return true;
  try {
    if (identity.cmdArgs && identity.cmdArgs.length > 0) {
      const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const args = raw.split("\u0000").filter(Boolean);
      const matched = identity.cmdArgs.every((needle) =>
        args.some((arg) => arg === needle || arg.endsWith(needle))
      );
      if (!matched) return false;
    }
    if (identity.cwd) {
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (resolve(cwd) !== resolve(identity.cwd)) return false;
    }
    if (identity.executable) {
      const exe = readlinkSync(`/proc/${pid}/exe`);
      let expectedExe = identity.executable;
      try {
        expectedExe = realpathSync(identity.executable);
      } catch {
        // Keep the recorded path when it cannot be resolved.
      }
      if (resolve(exe) !== resolve(expectedExe)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function stopRecordedProcesses(state: ServeState): { killed: number[]; skipped: number[] } {
  const killed: number[] = [];
  const skipped: number[] = [];
  const candidates: Array<{ pid: number; identity: PidIdentity | null }> = [
    {
      pid: state.apiPid,
      identity: state.apiCommand ? { cmdArgs: [state.apiCommand] } : null,
    },
    {
      pid: state.webPid,
      identity:
        state.webCwd && state.webExecutable
          ? { cwd: state.webCwd, executable: state.webExecutable }
          : null,
    },
  ];
  for (const candidate of candidates) {
    if (!Number.isInteger(candidate.pid) || candidate.pid <= 0) continue;
    if (!candidate.identity || !pidMatchesIdentity(candidate.pid, candidate.identity)) {
      skipped.push(candidate.pid);
      continue;
    }
    terminatePid(candidate.pid);
    killed.push(candidate.pid);
  }
  return { killed, skipped };
}

async function urlReachable(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

async function loginWithRetry(webUrl: string, email: string, password: string): Promise<Response> {
  const request = () =>
    fetch(`${webUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
  let response = await request();
  for (let attempt = 0; response.status === 429 && attempt < 2; attempt += 1) {
    const retryAfter = Number(response.headers.get("retry-after"));
    const envDelay = Number(process.env.BUILDER_LOGIN_RETRY_DELAY_MS ?? "");
    const waitMs =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : Number.isFinite(envDelay) && envDelay > 0
          ? envDelay
          : 60_000;
    console.error(`preview-serve: login rate limited (HTTP 429), retrying in ${waitMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    response = await request();
  }
  return response;
}

async function start(flags: Flags): Promise<ServeState> {
  const versionDir = versionDirFor(flags);
  const stateFile = statePathFor(flags);
  const sha = flags.sha as string;
  const slug = flags.slug;
  const orgId = seedUuid(slug, "org");
  const dbName = flags.dbName ?? `bop_org_${slug.replace(/[^a-z0-9_]/gi, "_")}`;
  const apiUrl = `http://127.0.0.1:${flags.apiPort}`;
  const webUrl = `http://127.0.0.1:${flags.webPort}`;

  if (!flags.apiBin || !existsSync(flags.apiBin)) {
    throw new Error(`start requires --api-bin <existing Go API binary>`);
  }
  const specPath = join(versionDir, "app-spec", "app.json");
  const seedPath = join(versionDir, "app-spec", "seed.json");
  if (!existsSync(specPath) || !existsSync(seedPath)) {
    throw new Error(`version ${sha} is missing canonical app-spec/app.json or seed.json`);
  }
  const specRaw = readFileSync(specPath, "utf8");
  const seedRaw = readFileSync(seedPath, "utf8");
  const inspected = validateAppSpec(JSON.parse(specRaw));
  if (!inspected.ok) {
    throw new Error(
      `invalid app-spec/app.json: ${inspected.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`
    );
  }
  const parsedSeed = JSON.parse(seedRaw) as unknown;
  if (!Array.isArray(parsedSeed)) throw new Error("app-spec/seed.json must be an array");
  const seedRows = parsedSeed.map((row) => {
    if (
      !row ||
      typeof row !== "object" ||
      typeof (row as { entity?: unknown }).entity !== "string" ||
      typeof (row as { id?: unknown }).id !== "string"
    ) {
      throw new Error("app-spec/seed.json rows require string entity and id");
    }
    const r = row as { entity: string; id: string; data?: unknown };
    if (!r.data || typeof r.data !== "object" || Array.isArray(r.data)) {
      throw new Error(`app-spec/seed.json row ${r.entity}:${r.id} requires object data`);
    }
    return { entity: r.entity, key: r.id, data: r.data as Record<string, unknown> };
  });

  const apiCommand = resolve(flags.apiBin);
  const nextBin = join(versionDir, "frontend", "node_modules", "next", "dist", "bin", "next");
  if (!existsSync(nextBin)) throw new Error(`missing Next CLI in ${versionDir}/frontend`);

  // Stop only processes recorded in this state file whose command identity
  // still matches, never unrelated servers. Stale PIDs from a previous
  // boot/session are skipped and port reachability below fails closed.
  if (existsSync(stateFile)) {
    try {
      const prev = JSON.parse(readFileSync(stateFile, "utf8")) as ServeState;
      stopRecordedProcesses(prev);
    } catch {
      // Ignore corrupt state; will be replaced.
    }
    rmSync(stateFile, { force: true });
  }
  const releaseDeadline = Date.now() + 5_000;
  while (Date.now() < releaseDeadline) {
    if (
      !(await urlReachable(`${apiUrl}/api/v1/readyz`)) &&
      !(await urlReachable(`${webUrl}/login`))
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (await urlReachable(`${apiUrl}/api/v1/readyz`)) {
    throw new Error(`API port ${flags.apiPort} is already serving (stop the previous preview or pass --api-port)`);
  }
  if (await urlReachable(`${webUrl}/login`)) {
    throw new Error(`web port ${flags.webPort} is already serving (stop the previous preview or pass --web-port)`);
  }

  const databaseUrl = await ensureDatabase(flags, dbName);
  if (flags.cleanSeed) {
    // Deterministic evaluation mode: clear existing app records for this org
    // before applying canonical seed rows, while leaving operator accounts
    // and org membership intact.
    const cleaner = new Client({
      host: flags.pgHost,
      port: flags.pgPort,
      user: flags.pgAdminUser,
      password: flags.pgAdminPassword,
      database: dbName,
    });
    await cleaner.connect();
    try {
      await cleaner.query("DELETE FROM app_records WHERE organization_id = $1", [orgId]);
    } finally {
      await cleaner.end();
    }
  }
  const logDir = join(dirname(stateFile), "preview-logs");
  mkdirSync(logDir, { recursive: true });
  const commonEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    REDIS_URL: `redis://127.0.0.1:${flags.redisPort}`,
    VEYRA_ENV_PREFIX: `org-${slug}`,
    VEYRA_INTERNAL_TOKEN: flags.internalToken,
    TRUST_PROXY_HEADERS: "1",
    NEXT_PUBLIC_VEYRA_PREVIEW: "1",
    API_URL: apiUrl,
    PORT: String(flags.apiPort),
    WEB_PORT: String(flags.webPort),
  };

  const apiPid = spawnDetached(
    apiCommand,
    [],
    versionDir,
    { ...commonEnv, PORT: String(flags.apiPort) },
    join(logDir, `api-${flags.apiPort}.log`)
  );
  let webPid: number | null = null;
  try {
    await waitFor("Go API /readyz", `${apiUrl}/api/v1/readyz`);
    webPid = spawnDetached(
      process.execPath,
      [nextBin, "start", "-p", String(flags.webPort)],
      join(versionDir, "frontend"),
      { ...commonEnv, PORT: String(flags.webPort) },
      join(logDir, `web-${flags.webPort}.log`)
    );
    await waitFor("Next login page", `${webUrl}/login`);

    let apply: ApplyAppSpecResult;
    try {
      apply = await applyAppSpecToCandidate({
        apiBaseUrl: apiUrl,
        internalToken: flags.internalToken,
        organizationId: orgId,
        spec: inspected.spec,
        seedRows,
        mode: "apply",
        slug,
      });
    } catch (err) {
      throw new Error(`app spec apply failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const state: ServeState = {
      sha,
      slug,
      orgId,
      apiPort: flags.apiPort,
      webPort: flags.webPort,
      apiPid,
      webPid,
      apiUrl,
      webUrl,
      stateFile,
      startedAt: new Date().toISOString(),
      specSha256: `sha256:${createHash("sha256").update(specRaw).digest("hex")}`,
      seedRows: seedRows.length,
      apiCommand,
      webCommand: nextBin,
      webCwd: join(versionDir, "frontend"),
      webExecutable: process.execPath,
    };

    if (flags.verifyEmail && flags.verifyPassword) {
      const cookie = await verifyLogin(
        webUrl,
        flags.verifyEmail,
        flags.verifyPassword,
        `/orgs/${orgId}/app${flags.verifyPath ?? ""}`
      );
      const me = await fetch(`${webUrl}/api/v1/auth/me`, { headers: { Cookie: cookie } });
      if (!me.ok) throw new Error(`auth/me verification failed: HTTP ${me.status}`);
    }
    writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    return state;
  } catch (err) {
    stopPids([apiPid, ...(webPid !== null ? [webPid] : [])]);
    throw err;
  }
}

async function verifyLogin(
  webUrl: string,
  email: string,
  password: string,
  appPath: string
): Promise<string> {
  const login = await loginWithRetry(webUrl, email, password);
  if (!login.ok) throw new Error(`login verification failed: HTTP ${login.status}`);
  const setCookie = login.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  if (!cookie) throw new Error("login verification failed: no session cookie");
  const page = await fetch(`${webUrl}${appPath}`, { headers: { Cookie: cookie } });
  if (!page.ok) throw new Error(`app page verification failed (${appPath}): HTTP ${page.status}`);
  return cookie;
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const stateFile = statePathFor(flags);
  if (flags.command === "stop") {
    if (existsSync(stateFile)) {
      const state = JSON.parse(readFileSync(stateFile, "utf8")) as ServeState;
      const result = stopRecordedProcesses(state);
      rmSync(stateFile, { force: true });
      console.log(
        JSON.stringify({
          stopped: result.killed.length > 0,
          apiPid: state.apiPid,
          webPid: state.webPid,
          killed: result.killed,
          skipped: result.skipped,
          ...(result.skipped.length > 0
            ? { reason: "some recorded PIDs did not match the expected command identity" }
            : {}),
        })
      );
    } else {
      console.log(JSON.stringify({ stopped: false, reason: "no state file" }));
    }
    return;
  }
  if (flags.command === "status") {
    if (!existsSync(stateFile)) {
      console.log(JSON.stringify({ running: false, reason: "no state file" }));
      return;
    }
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as ServeState;
    const ready = await fetch(`${state.apiUrl}/api/v1/readyz`)
      .then((r) => r.ok)
      .catch(() => false);
    console.log(JSON.stringify({ running: ready, ...state }, null, 2));
    return;
  }
  const state = await start(flags);
  console.log(
    JSON.stringify(
      {
        started: true,
        sha: state.sha,
        orgId: state.orgId,
        webUrl: `${state.webUrl}/login?next=/orgs/${state.orgId}/app`,
        apiUrl: state.apiUrl,
        apiPid: state.apiPid,
        webPid: state.webPid,
        specSha256: state.specSha256,
        seedRows: state.seedRows,
        stateFile,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(`preview-serve: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
