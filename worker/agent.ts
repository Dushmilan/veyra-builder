import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { getDb, runMigrations } from "../lib/db";
import { assertValidSlug, dataDir, ensureWorktree } from "../lib/git";
import { assertModelId, modelForRole, type AgentRole } from "../lib/models";
import { appDatabaseUrl, dbNameFor, envPrefixFor } from "../lib/provision";
import {
  credentialEnvAdditions,
  hostAuthPath,
  killProcessGroup,
  readHostCredential,
  sandboxLimits,
  sandboxedArgv,
  startRssGuard,
  writeScopedCredential,
} from "../lib/sandbox";
import {
  estimateTokens,
  normalizeUsage,
  pollUsageAndEnforce,
  recordActual,
  reserveTokens,
  type ChildUsage,
  type NormalizedUsage,
} from "../lib/tokens";

export interface RunAgentArgs {
  slug: string;
  prompt: string;
  /** Hard cap: the 15s usage poll SIGKILLs the agent once sampled usage reaches this. */
  budget: number;
  /** Wall-clock cap for the whole `opencode run` (default 10 minutes). */
  timeoutMs?: number;
  /** Passed as `--model` when set; otherwise `modelForRole(role)` (per-role env or default). */
  model?: string;
  /**
   * Pipeline role (default `"implement"` — the only role with a writable
   * worktree, a DATABASE_URL, and commit-on-behalf). `"plan"`/`"review"`
   * run with the worktree ro-bound and no DATABASE_URL, and HEAD is
   * asserted unchanged afterwards.
   */
  role?: AgentRole;
  /** Attachment paths passed as repeated `--file` (must exist on the host). */
  files?: string[];
  iterationId?: number;
  attempt?: number;
  /** Recorded on the agent_runs row; defaults to the role. */
  stage?: string;
}

export interface AgentResult {
  commitSha: string;
  /** Opencode session id (e.g. `ses_...`), for `session export` / debugging. */
  sessionId: string;
  /** Observed usage with subagent (child session) tokens rolled in. */
  usage: NormalizedUsage;
  /** Last assistant text from the run's JSONL stream (stage artifact source). */
  finalText: string;
  /** Role the turn ran as (see RunAgentArgs.role). */
  role: AgentRole;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/**
 * Opencode binary: the OPENCODE_BIN override wins, otherwise plain PATH
 * lookup. No machine-specific install paths are baked in — the sandbox
 * relies on the operator's PATH (tests point OPENCODE_BIN at a fake).
 */
export function opencodeBin(): string {
  return process.env.OPENCODE_BIN ?? "opencode";
}

/** Isolated HOME for one org's agent: data/agent-home/<slug>. */
export function agentHomeDir(slug: string): string {
  return join(dataDir(), "agent-home", slug);
}

/**
 * Host path of the operator's opencode credential file — read IN THE PARENT
 * only (never bound into the sandbox).
 */
export function authSourcePath(): string {
  return hostAuthPath();
}

/**
 * Preflight (parent side only): the host auth.json is read here and a
 * scoped 0600 single-key copy is injected into the sandbox HOME — the
 * host file is never symlinked into, bound into, or visible inside the
 * sandbox. A missing/empty file here means every agent turn would fail
 * with a raw provider blob. Fail fast with the fix.
 * Accepts an explicit path for tests; production uses authSourcePath().
 */
export function assertAgentCredential(source: string = authSourcePath()): string {
  let raw: string;
  try {
    raw = readFileSync(source, "utf8");
  } catch {
    throw new Error(
      `agent credential missing at ${source} — run \`opencode auth login\` on the host, then retry`
    );
  }
  if (raw.trim().length === 0) {
    throw new Error(
      `agent credential empty at ${source} — run \`opencode auth login\` on the host, then retry`
    );
  }
  return source;
}

/**
 * Prepare the sandbox HOME: fresh dirs, a clean opencode config with no
 * plugins and no MCP servers, and a SCOPED credential — a 0600 per-run copy
 * of the single host key plus an env injection. The host auth.json path is
 * never symlinked, never bound, and never visible inside the sandbox;
 * rotating the host key takes effect on the next run. Config stays clean
 * regardless.
 */
export function ensureAgentHome(
  slug: string,
  model: string = process.env.BUILDER_AGENT_MODEL ?? "opencode-go/muse-ember-1.1-free"
): string {
  const home = agentHomeDir(slug);
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
  mkdirSync(join(home, ".cache"), { recursive: true });
  writeFileSync(
    join(home, ".config", "opencode", "opencode.json"),
    JSON.stringify({ plugin: [], mcp: {} }, null, 2),
    "utf8"
  );
  assertAgentCredential();
  // Scoped to the resolved run's model provider (per-role models may be
  // cross-provider, e.g. BUILDER_PLANNER_MODEL=openrouter/...).
  const cred = readHostCredential(model);
  writeScopedCredential(home, cred);
  return home;
}

/** Env vars safe to pass into the sandbox (locale, paths, identity). */
const SAFE_ENV_KEYS = new Set([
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
  "USER",
  "LOGNAME",
  "SHELL",
  "HOME",
]);

/**
 * Build the agent's environment from an allowlist: only safe locale/path
 * vars plus the sandbox HOME/XDG dirs, the per-org **app-role**
 * DATABASE_URL (omitted when `databaseUrl` is undefined — plan/review),
 * and the org env prefix. Owner PG credentials
 * (BUILDER_PG*), MinIO/AWS secrets, and every other host secret are never
 * copied — the agent only ever sees bop_app-style app creds.
 */
export function buildAgentEnv(
  slug: string,
  databaseUrl: string | undefined,
  home?: string
): NodeJS.ProcessEnv {
  const sandboxHome = home ?? agentHomeDir(slug);
  const env: { [key: string]: string } = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (SAFE_ENV_KEYS.has(key) && value !== undefined) env[key] = value;
  }
  env.HOME = sandboxHome;
  env.XDG_CONFIG_HOME = join(sandboxHome, ".config");
  env.XDG_DATA_HOME = join(sandboxHome, ".local", "share");
  env.XDG_CACHE_HOME = join(sandboxHome, ".cache");
  env.GIT_TERMINAL_PROMPT = "0";
  // Read-only roles (plan/review) pass undefined: no DATABASE_URL crosses.
  if (databaseUrl !== undefined) env.DATABASE_URL = databaseUrl;
  env.VEYRA_ENV_PREFIX = envPrefixFor(slug);
  return env as NodeJS.ProcessEnv;
}

/** Extract the opencode session id from `run --format json` JSONL output. */
export function parseRunOutput(stdout: string): string {
  let fallback: string | null = null;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "error") {
      const err = event.error as { message?: string } | undefined;
      throw new Error(`opencode run failed: ${err?.message ?? trimmed}`);
    }
    const id =
      (event.sessionID as string | undefined) ??
      (event.sessionId as string | undefined) ??
      (event.session_id as string | undefined);
    if (typeof id === "string" && id.length > 0) return id;
    const info = event.info as { id?: unknown } | undefined;
    if (typeof info?.id === "string" && info.id.length > 0) fallback = info.id;
    const session = event.session as { id?: unknown } | undefined;
    if (typeof session?.id === "string" && session.id.length > 0) fallback = session.id;
  }
  if (fallback) return fallback;
  throw new Error("opencode run output contained no session id");
}

/**
 * Last assistant text from `run --format json` JSONL: the last `type:"text"`
 * event's text (`part.text`, else top-level `text`), falling back to the
 * last `part.text` on any other event. Throws when the stream carries no
 * (non-empty) text at all — the stage artifact is unusable without it.
 */
export function parseRunOutputText(stdout: string): string {
  let last: string | null = null;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const part = event.part as { text?: unknown } | undefined;
    let candidate: unknown;
    if (event.type === "text") {
      candidate = typeof part?.text === "string" ? part.text : event.text;
    } else if (typeof part?.text === "string") {
      candidate = part.text;
    }
    if (typeof candidate === "string" && candidate.length > 0) last = candidate;
  }
  if (last === null) throw new Error("opencode run output contained no assistant text");
  return last;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Non-aggregated export parts: the session's own base tokens plus inline
 * child entries (kept separate so callers can merge them with `parent_id`
 * rows without double-counting). Inline children carry their session id
 * when the export provides one.
 */
export interface ExportParts {
  input: number;
  output: number;
  children: (ChildUsage & { id?: string })[];
}

/** A subagent session row: child usage keyed by its opencode session id. */
export interface ChildSession extends ChildUsage {
  id: string;
}

function childId(row: Record<string, unknown>): string | undefined {
  const id = row.id ?? row.sessionID ?? row.sessionId ?? row.session_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * Input tokens with cache reads/writes excluded from budget accounting
 * (I-2). Export shapes differ: some report `tokens.input` INCLUSIVE of
 * `tokens.cache.read`/`write` (a single demo step logged cache.read
 * 55156 inside input and tripped the ticker at the 50k default), while
 * final exports report cache separately OUTSIDE input (the fixture:
 * cache.read 3.6M against input 531k — input cannot contain it). Only
 * subtract when input can actually contain the cache total, so the
 * outside-input shape is never undercounted and input never goes negative.
 */
function inputExcludingCache(tokens: Record<string, unknown>, rawInput: number): number {
  const cache = (tokens.cache ?? {}) as Record<string, unknown>;
  const cacheTotal = num(cache.read) + num(cache.write);
  return cacheTotal > 0 && rawInput >= cacheTotal ? rawInput - cacheTotal : rawInput;
}

/**
 * Parse `opencode session export` JSON into base tokens + inline children.
 * Reads the authoritative `info.tokens` (input/output), plus inline
 * `children` / `childSessions` arrays when present (forward-compatible;
 * real exports carry children only via parent_id rows, collected
 * separately with collectChildSessions). Cache read/write tokens are
 * excluded from input (see inputExcludingCache).
 */
export function parseExportParts(data: unknown): ExportParts {
  const doc = (data ?? {}) as Record<string, unknown>;
  const info = (doc.info ?? doc.session ?? {}) as Record<string, unknown>;
  const tokens = (info.tokens ?? info.usage ?? {}) as Record<string, unknown>;
  const usageDoc = (doc.usage ?? {}) as Record<string, unknown>;
  const rawInput = num(tokens.input) || num(info.tokens_input) || num(usageDoc.input);
  const input = inputExcludingCache(tokens, rawInput);
  const output = num(tokens.output) || num(info.tokens_output) || num(usageDoc.output);
  const inline = (doc.children ?? doc.childSessions ?? []) as unknown[];
  const children: ExportParts["children"] = Array.isArray(inline)
    ? inline.map((c) => {
        const row = (c ?? {}) as Record<string, unknown>;
        const rowTokens = (row.tokens ?? row.usage ?? row) as Record<string, unknown>;
        const child: ChildUsage & { id?: string } = {
          input: inputExcludingCache(
            rowTokens,
            num(row.input ?? row.tokens_input ?? rowTokens.input)
          ),
          output: num(row.output ?? row.tokens_output ?? rowTokens.output),
        };
        const id = childId(row);
        if (id !== undefined) child.id = id;
        return child;
      })
    : [];
  return { input, output, children };
}

/**
 * Parse `opencode session export` JSON into normalized usage (base tokens
 * with inline children rolled in).
 */
export function parseSessionExport(data: unknown): NormalizedUsage {
  const parts = parseExportParts(data);
  return normalizeUsage({ input: parts.input, output: parts.output, children: parts.children });
}

/**
 * Subagent (child) sessions from the sandbox's opencode.db, keyed by
 * session id (`session.parent_id = ?`). Returns [] when the db is
 * absent/unreadable — child accounting is best-effort, the main export
 * always counts.
 */
export function collectChildSessions(sandboxHome: string, sessionId: string): ChildSession[] {
  try {
    const dbPath = join(sandboxHome, ".local", "share", "opencode", "opencode.db");
    if (!existsSync(dbPath)) return [];
    const db = new Database(dbPath, { readonly: true });
    try {
      const rows = db
        .prepare("SELECT id, tokens_input, tokens_output FROM session WHERE parent_id = ?")
        .all(sessionId) as { id: string; tokens_input: number; tokens_output: number }[];
      return rows.map((r) => ({
        id: String(r.id),
        input: num(r.tokens_input),
        output: num(r.tokens_output),
      }));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** Child usage totals (id-stripped view of collectChildSessions). */
export function collectChildUsage(sandboxHome: string, sessionId: string): ChildUsage[] {
  return collectChildSessions(sandboxHome, sessionId).map(({ input, output }) => ({
    input,
    output,
  }));
}

/**
 * Run `session export` for one session. Runs INSIDE the same sandbox shape
 * as the agent (bwrap + prlimit, same worktree/home binds — pass
 * `worktreeReadOnly` for plan/review so the export stays ro-bound): the export
 * reads the sandbox opencode.db, so it must see the same files. The merge
 * is idempotent by session id: a child listed inline in the export AND
 * present as a `parent_id` row counts once. (An inline child without any
 * id cannot be matched to db rows and is always counted, as is every
 * unmatched db row.)
 */
export function exportSessionUsage(
  sessionId: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  sandboxHome: string,
  opts?: { worktreeReadOnly?: boolean }
): NormalizedUsage {
  const boxed = sandboxedArgv({
    worktree: cwd,
    home: sandboxHome,
    command: opencodeBin(),
    cmdArgs: ["session", "export", "--standalone", sessionId],
    sandboxEnv: env,
    // Read-only roles (plan/review) keep the worktree ro-bound here too —
    // the export must not reintroduce a rw surface after the run's spawn.
    worktreeReadOnly: opts?.worktreeReadOnly ?? false,
  });
  const res = spawnSync(boxed.argv[0], boxed.argv.slice(1), {
    // Direct fallback (VEYRA_SANDBOX=off only): bwrap --setenv is absent,
    // so the allowlisted sandbox env must ride the outer spawn instead of
    // being dropped (which would fall back to the host HOME/auth).
    env: boxed.wrapper === "direct" ? env : outerSpawnEnv(),
    cwd,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (res.status !== 0 || !res.stdout) {
    throw new Error(
      `session export ${sessionId} failed: ${(res.stderr ?? "").toString().slice(0, 500)}`
    );
  }
  const parts = parseExportParts(JSON.parse(res.stdout as string));
  const inlineIds = new Set(
    parts.children.map((c) => c.id).filter((id): id is string => typeof id === "string")
  );
  const extra = collectChildSessions(sandboxHome, sessionId).filter((c) => !inlineIds.has(c.id));
  return normalizeUsage({
    input: parts.input,
    output: parts.output,
    children: [...parts.children, ...extra],
  });
}

/**
 * Minimal PATH-only environment for the OUTER launcher (bwrap/prlimit/
 * systemd-run lookup). The agent env allowlist travels inside the sandbox
 * via --setenv instead, so host secrets never cross the boundary.
 */
export function outerSpawnEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv;
}

/** Find-or-create the org/project/session rows; returns the DB session id. */
export function ensureDbSession(slug: string, budget: number): number {
  runMigrations();
  const db = getDb();
  let org = db.prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as
    | { id: number }
    | undefined;
  if (!org) {
    org = db
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get(slug, slug) as { id: number };
  }
  let project = db
    .prepare("SELECT id FROM customization_projects WHERE organization_id = ? ORDER BY id LIMIT 1")
    .get(org.id) as { id: number } | undefined;
  if (!project) {
    project = db
      .prepare("INSERT INTO customization_projects (organization_id, name) VALUES (?, ?) RETURNING id")
      .get(org.id, slug) as { id: number };
  }
  let session = db
    .prepare("SELECT id FROM customization_sessions WHERE project_id = ? AND status = 'open' ORDER BY id LIMIT 1")
    .get(project.id) as { id: number } | undefined;
  if (!session) {
    session = db
      .prepare(
        "INSERT INTO customization_sessions (project_id, status, token_budget) VALUES (?, 'open', ?) RETURNING id"
      )
      .get(project.id, budget) as { id: number };
  }
  return session.id;
}

/**
 * Insert the agent_runs row for one turn, including the pipeline columns
 * (stage/model/attempt/iteration_id) only when the schema has them.
 * Task 5's migration adds stage/model/attempt *after* this task, so the
 * insert must tolerate the pre-migration schema (PRAGMA check per run —
 * agent turns are minutes long, and a cached check would go stale if the
 * migration lands mid-process). Remove the guard when Task 5 lands.
 */
function insertAgentRun(args: {
  sessionId: number;
  stage: string;
  model: string;
  attempt?: number;
  iterationId?: number;
}): number {
  const db = getDb();
  const cols = new Set(
    (db.prepare("PRAGMA table_info(agent_runs)").all() as { name: string }[]).map((r) => r.name)
  );
  const names = ["session_id"];
  const values: unknown[] = [args.sessionId];
  const add = (name: string, value: unknown): void => {
    if (!cols.has(name)) return;
    names.push(name);
    values.push(value);
  };
  add("stage", args.stage);
  add("model", args.model);
  add("attempt", args.attempt ?? null);
  add("iteration_id", args.iterationId ?? null);
  const row = db
    .prepare(`INSERT INTO agent_runs (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) RETURNING id`)
    .get(...values) as { id: number };
  return row.id;
}

function gitHead(cwd: string, env: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, env, encoding: "utf8" }).trim();
}

/**
 * Guarantee the agent's edits land in a commit — whether or not the agent
 * committed itself. If the tree is dirty at turn end (agent never
 * committed, or committed then kept editing), commit on its behalf
 * (prompt already instructs the agent to commit; some turns exit 0
 * without doing so — or after a first commit). Without this the pipeline
 * would validate/publish a recorded SHA whose tree silently differs from
 * the live worktree the preview build ran on (preview builds the live
 * tree; release rebuilds the frozen SHA — dirty leftovers would ship in
 * preview, get approved, and production would serve different code).
 * The worktree is dedicated to this org's agent pipeline, so anything
 * dirty at turn end is turn output; the validation gates still judge the
 * committed result. Returns the HEAD to record.
 */
export function ensureCommitted(worktree: string, env: NodeJS.ProcessEnv): string {
  const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: worktree, env, encoding: "utf8" }).trim();
  if (!dirty) return gitHead(worktree, env);
  execFileSync("git", ["add", "-A"], { cwd: worktree, env });
  execFileSync(
    "git",
    [
      "-c", "user.name=VEYRA Builder",
      "-c", "user.email=builder@localhost",
      "commit", "-qm", "veyra: agent changes (pipeline commit-on-behalf)",
    ],
    { cwd: worktree, env }
  );
  return gitHead(worktree, env);
}

interface Spawned {
  child: ChildProcess;
  done: Promise<{ code: number | null; stdout: string; stderr: string }>;
  onStdout: (cb: (chunk: string) => void) => void;
}

function spawnRun(
  args: string[],
  opts: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    home: string;
    /** Bind the worktree --ro-bind (plan/review). Default false. */
    readOnly?: boolean;
    /** Extra paths bound rw at the same path (review screenshot dir). */
    extraRwBinds?: string[];
  }
): Spawned {
  // Detached = own process group: wall-clock timeout and budget ticker
  // kill(-pgid) so grandchildren (npm, tool servers) die with the agent.
  // --new-session is deliberately NOT used inside bwrap (it would setsid
  // the child out of this group and group-kill would miss it).
  const boxed = sandboxedArgv({
    worktree: opts.cwd,
    home: opts.home,
    command: opencodeBin(),
    cmdArgs: args,
    sandboxEnv: opts.env,
    worktreeReadOnly: opts.readOnly ?? false,
    extraRwBinds: opts.extraRwBinds,
  });
  const child = spawn(boxed.argv[0], boxed.argv.slice(1), {
    // Direct fallback (VEYRA_SANDBOX=off only): pass the allowlisted
    // sandbox env (sandbox HOME, app-role DATABASE_URL, scoped key env)
    // instead of the PATH-only outer env — see exportSessionUsage.
    env: boxed.wrapper === "direct" ? opts.env : outerSpawnEnv(),
    cwd: opts.cwd,
    detached: true,
  });
  let stdout = "";
  let stderr = "";
  const listeners: ((chunk: string) => void)[] = [];
  child.stdout?.on("data", (d: Buffer) => {
    const s = d.toString("utf8");
    stdout += s;
    for (const cb of listeners) cb(s);
  });
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    }
  );
  return { child, done, onStdout: (cb) => listeners.push(cb) };
}

/**
 * Run one sandboxed agent turn for an org:
 * `opencode run --auto --format json --standalone` inside bwrap
 * (--unshare-pid --die-with-parent, ro /usr, rw worktree + sandbox HOME
 * only, host auth.json never mounted) under prlimit AS/CPU/NPROC, with an
 * allowlisted env (app-role DATABASE_URL only) plus the scoped single-key
 * credential, cwd set to the org worktree, a wall-clock timeout, an RSS
 * guard, and a 15s usage poll that SIGKILLs the whole process group on
 * budget breach.
 *
 * Reserves a pre-run estimate (prompt bytes + rolling average), then
 * records actuals parsed from `session export` (subagents rolled in) and
 * returns the worktree HEAD plus the opencode session id.
 *
 * Roles: `implement` (default) is the only writer (rw worktree,
 * DATABASE_URL, commit-on-behalf). `plan`/`review` run read-only —
 * ro-bound worktree, no DATABASE_URL, HEAD asserted unchanged after the
 * run, no commit-on-behalf — and review additionally gets a rw-bound
 * per-run screenshot dir. The last assistant text is returned as
 * `finalText` (plan/review stage artifacts are parsed from it).
 */
export async function runAgent(args: RunAgentArgs): Promise<AgentResult> {
  assertValidSlug(args.slug);
  if (!args.prompt || args.prompt.trim().length === 0) throw new Error("prompt must not be empty");
  if (!Number.isFinite(args.budget) || args.budget <= 0) {
    throw new Error(`budget must be a positive token count, got ${args.budget}`);
  }
  for (const file of args.files ?? []) {
    if (!existsSync(file)) throw new Error(`--file attachment not found: ${file}`);
  }
  const role: AgentRole = args.role ?? "implement";
  const readOnly = role !== "implement";
  // Explicit arg wins; otherwise the per-role env/default (lib/models).
  const model = args.model ?? modelForRole(role);
  assertModelId(model);
  // Fail before touching the worktree or ledger: without this file every
  // turn dies with a raw provider blob.
  assertAgentCredential();
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const { path: worktree } = ensureWorktree(args.slug);
  const dbName = dbNameFor(args.slug);
  const home = ensureAgentHome(args.slug, model);
  const env = {
    // Plan/review never see the app DB: no DATABASE_URL crosses.
    ...buildAgentEnv(args.slug, readOnly ? undefined : appDatabaseUrl(dbName), home),
    // /tmp inside the namespace is a fresh tmpfs — never the host TMPDIR.
    TMPDIR: "/tmp",
    TEMP: "/tmp",
    TMP: "/tmp",
    ...credentialEnvAdditions(readHostCredential(model)),
  };

  // Read-only roles: capture HEAD before spawn and assert it afterwards
  // (defense in depth behind the ro-bind — e.g. the direct sandbox-off
  // fallback, where a committing agent would otherwise slip through).
  const headBefore = readOnly ? gitHead(worktree, env) : null;
  // Review additionally gets a rw-bound dir for its screenshots (copies).
  let extraRwBinds: string[] | undefined;
  if (role === "review") {
    const reviewDir = join(
      dataDir(),
      "reviews",
      String(args.iterationId ?? 0),
      "attempt-" + (args.attempt ?? 0)
    );
    mkdirSync(reviewDir, { recursive: true });
    extraRwBinds = [reviewDir];
  }

  const dbSessionId = ensureDbSession(args.slug, args.budget);
  reserveTokens(dbSessionId, estimateTokens(args.prompt));
  const runId = insertAgentRun({
    sessionId: dbSessionId,
    stage: args.stage ?? role,
    model,
    attempt: args.attempt,
    iterationId: args.iterationId,
  });

  const cli: string[] = ["run", "--auto", "--format", "json", "--standalone", "--model", model];
  for (const file of args.files ?? []) cli.push("--file", file);
  cli.push(args.prompt);

  const tracker = { sessionId: null as string | null, lastTotal: 0 };
  const spawned = spawnRun(cli, { env, cwd: worktree, home, readOnly, extraRwBinds });
  spawned.onStdout((chunk) => {
    if (tracker.sessionId) return;
    for (const line of chunk.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        const e = JSON.parse(t) as Record<string, unknown>;
        const id =
          (e.sessionID as string | undefined) ?? (e.sessionId as string | undefined);
        if (typeof id === "string" && id.length > 0) {
          tracker.sessionId = id;
          return;
        }
      } catch {
        // keep scanning the stream
      }
    }
  });

  const stopPoll = pollUsageAndEnforce(
    spawned.child.pid as number,
    args.budget,
    () => {
      if (!tracker.sessionId) return tracker.lastTotal;
      try {
        const usage = exportSessionUsage(tracker.sessionId, env, worktree, home, {
          worktreeReadOnly: readOnly,
        });
        tracker.lastTotal = usage.total;
      } catch {
        // Export mid-run can fail (db lock); keep the last known total.
      }
      return tracker.lastTotal;
    },
    15_000,
    { killGroup: true }
  );
  // cgroup-less memory backstop for the whole tree (RLIMIT_AS is enforced
  // by the kernel per-process; this sees grandchildren too).
  const stopRss = startRssGuard(
    spawned.child.pid as number,
    sandboxLimits().asBytes,
    5000
  );

  let sessionId: string;
  let finalText = "";
  let timedOut = false;
  try {
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(spawned.child.pid as number, "SIGKILL");
    }, timeoutMs);
    // Timer must not hold the loop if the caller moves on; cleared below.
    timer.unref?.();
    const { code, stdout, stderr } = await spawned.done;
    clearTimeout(timer);
    if (code !== 0) {
      const why = timedOut ? ` (wall-clock timeout ${Math.round(timeoutMs / 1000)}s)` : " (SIGKILL: budget kill? see ledger)";
      throw new Error(`opencode run exited ${code}${why}: ${stderr.slice(-2000) || stdout.slice(-2000)}`);
    }
    sessionId = parseRunOutput(stdout);
    // Text is required for plan/review (stage artifacts are parsed from
    // it); an implement turn may legitimately emit no text part — fall
    // back to "" so its commit/ledger path below is unchanged.
    try {
      finalText = parseRunOutputText(stdout);
    } catch (err) {
      if (readOnly) throw err;
      finalText = "";
    }
  } catch (err) {
    killProcessGroup(spawned.child.pid as number, "SIGKILL");
    throw err;
  } finally {
    stopPoll();
    stopRss();
  }

  if (headBefore !== null) {
    const headAfter = gitHead(worktree, env);
    if (headAfter !== headBefore) {
      throw new Error(`${role} stage mutated the worktree (HEAD ${headBefore} -> ${headAfter})`);
    }
  }

  const usage = exportSessionUsage(sessionId, env, worktree, home, {
    worktreeReadOnly: readOnly,
  });
  recordActual(runId, usage);
  // Read-only roles never commit on behalf: their SHA is the unchanged
  // HEAD asserted above. Implement keeps the commit-on-behalf fallback:
  // never return a SHA that predates the agent's edits while the tree
  // carries them uncommitted.
  const commitSha = readOnly ? (headBefore as string) : ensureCommitted(worktree, env);
  getDb().prepare("UPDATE agent_runs SET commit_sha = ? WHERE id = ?").run(commitSha, runId);
  return { commitSha, sessionId, usage, finalText, role };
}
