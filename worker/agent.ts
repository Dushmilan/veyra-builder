import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { getDb, runMigrations } from "../lib/db";
import { guardIterationModelTurn } from "../lib/admission-barrier";
import {
  assertValidSlug,
  assertValidWorktreeGitState,
  dataDir,
  ensureWorktree,
  worktreePathFor,
} from "../lib/git";
import { assertValidTaskWorktree } from "../lib/task-worktrees";
import { agentTimeoutMs, assertModelId, modelForRole, type AgentRole } from "../lib/models";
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
import {
  linkExecutionAgentRun,
  recordExecutionMutations,
  recordExecutionUsage,
  recordToolCall,
  recordToolCallMutation,
} from "../lib/agent-trace";
import {
  WorkspaceMutationWatcher,
  type MutationEvent,
} from "../lib/workspace-mutation";
import {
  classifyFailure,
} from "../lib/learning/classify";
import {
  finishExperience,
  isCaptureEnabled,
  startExperience,
  storeExperienceArtifact,
  recordExperienceEvent,
  setExperienceKnowledgeRefs,
} from "../lib/learning/experience";
import {
  applyStrategyAppendix,
  getActiveStrategy,
  resolveAgentForTurn,
} from "../lib/learning/strategies";
import { injectKnowledgeIntoPrompt } from "../lib/learning/retrieval";
import {
  classifyToolName,
  emptyProgressSignals,
  evaluateProgress,
  resolveProgressPolicy,
  type ProgressCheckpoint,
} from "../lib/learning/progress";

export interface RunAgentArgs {
  slug: string;
  prompt: string;
  /** Hard cap: the 15s usage poll SIGKILLs the agent once sampled usage reaches this. */
  budget: number;
  /**
   * Wall-clock cap for the whole `opencode run`. When omitted, resolved per
   * role by `agentTimeoutMs(role)` (implement 20m; plan/review 5m; env
   * overrides BUILDER_*_TIMEOUT_MS).
   */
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
  /**
   * Explicit linked worktree for an isolated task turn (P2). When omitted,
   * the org worktree `data/worktrees/<slug>` is used. Must be a healthy
   * linked worktree sharing the org repo's common dir.
   */
  worktree?: string;
  /** Isolated sandbox HOME override (per-task parallel turns). */
  homeDir?: string;
  iterationId?: number;
  attempt?: number;
  /** Recorded on the agent_runs row; defaults to the role. */
  stage?: string;
  /** Optional agent_executions row to link this turn to (agent trace). */
  traceExecutionId?: string;
}

export interface AgentRunTelemetry {
  toolCalls: number;
  /** Raw edit-tool event count (edit/write/patch tool names). */
  editToolCalls: number;
  /** Effective edit count: observed mutations win over edit-tool events. */
  effectiveEditCalls: number;
  mutationEvents: number;
  mutationPaths: string[];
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
  /** Stream/mutation telemetry for per-task accounting (optional for fakes). */
  telemetry?: AgentRunTelemetry;
  /** agent_runs row id for this turn (learning capture correlation). */
  agentRunId?: number;
  /** Semantic progress checkpoint for the turn. */
  progress?: ProgressCheckpoint;
}

/** Default guardrail limits for implement-role turns. Env 0 disables a guard. */
export const DEFAULT_MAX_TOOL_CALLS_BEFORE_EDIT = 60;
export const DEFAULT_STAGNATION_MS = 3 * 60_000;
/**
 * Default review-stream inactivity budget (4 minutes). Review normally emits
 * model steps / tool events every few seconds to ~90s; a gap longer than this
 * means the run is stalled. Env 0 disables the watchdog.
 */
export const DEFAULT_REVIEW_IDLE_TIMEOUT_MS = 4 * 60_000;
/** Default max tool calls in a vision-only review turn (0 disables the guard). */
export const DEFAULT_REVIEW_MAX_TOOL_CALLS = 8;
/** Grace between SIGTERM and SIGKILL when a stagnation guard fires. */
export const STAGNATION_TERM_GRACE_MS = 1_000;
export const DEFAULT_USAGE_POLL_MS = 15_000;

function parseNonNegativeEnvInt(
  env: Partial<NodeJS.ProcessEnv>,
  key: string
): number | null {
  const raw = env[key];
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (trimmed.length === 0) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

/**
 * Max tool calls allowed before the first edit in an implement turn
 * (`BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT`, default 60). 0 disables the guard;
 * invalid values fall back to the default.
 */
export function maxToolCallsBeforeEdit(env: Partial<NodeJS.ProcessEnv> = process.env): number {
  return (
    parseNonNegativeEnvInt(env, "BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT") ??
    DEFAULT_MAX_TOOL_CALLS_BEFORE_EDIT
  );
}

/**
 * Idle/no-progress budget before the first edit in an implement turn
 * (`BUILDER_STAGNATION_MS`, default 3 minutes = 180_000 ms). The deadline is
 * refreshed by each new deduplicated tool event; it fires only when the
 * agent makes no new tool progress for this long without editing. 0 disables
 * the guard; invalid values fall back to the default.
 */
export function stagnationMs(env: Partial<NodeJS.ProcessEnv> = process.env): number {
  return parseNonNegativeEnvInt(env, "BUILDER_STAGNATION_MS") ?? DEFAULT_STAGNATION_MS;
}

/**
 * Review-role stream inactivity budget (`BUILDER_REVIEW_IDLE_TIMEOUT_MS`,
 * default 4 minutes = 240_000 ms). If no OpenCode JSON event arrives for
 * this long during a review turn, the process group is terminated and the
 * turn fails as a timeout. 0 disables the watchdog; invalid values fall back
 * to the default. Applies only to role `review`.
 */
export function reviewIdleTimeoutMs(env: Partial<NodeJS.ProcessEnv> = process.env): number {
  return (
    parseNonNegativeEnvInt(env, "BUILDER_REVIEW_IDLE_TIMEOUT_MS") ??
    DEFAULT_REVIEW_IDLE_TIMEOUT_MS
  );
}

/**
 * Max tool calls allowed in a review turn (`BUILDER_REVIEW_MAX_TOOL_CALLS`,
 * default 8). Review is vision-only; more tool calls than this kill the run.
 * 0 disables the guard; invalid values fall back to the default.
 */
export function reviewMaxToolCalls(env: Partial<NodeJS.ProcessEnv> = process.env): number {
  return (
    parseNonNegativeEnvInt(env, "BUILDER_REVIEW_MAX_TOOL_CALLS") ??
    DEFAULT_REVIEW_MAX_TOOL_CALLS
  );
}

/** Usage-poll cadence (`BUILDER_USAGE_POLL_MS`, default 15s). */
export function usagePollIntervalMs(env: Partial<NodeJS.ProcessEnv> = process.env): number {
  const value = parseNonNegativeEnvInt(env, "BUILDER_USAGE_POLL_MS");
  return value !== null && value > 0 ? value : DEFAULT_USAGE_POLL_MS;
}

const EDIT_TOOL_NAMES = new Set([
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multi_edit",
  "multiedit",
  "write_file",
  "edit_file",
  "patch_file",
  "create_file",
  "str_replace",
  "str_replace_editor",
  "replace",
  "replace_in_file",
  "delete_file",
  "notebook_edit",
]);

/**
 * Normalize an opencode tool name and decide whether it mutates files.
 * Handles namespaced MCP-style names too (`mcp__fs__write_file`).
 */
export function isEditToolName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  if (EDIT_TOOL_NAMES.has(lower)) return true;
  const withoutNamespace = lower.includes("__")
    ? lower.slice(lower.lastIndexOf("__") + 2)
    : lower;
  const leaf = withoutNamespace.split(/[.:/]/).pop() ?? withoutNamespace;
  return EDIT_TOOL_NAMES.has(leaf);
}

export interface ToolCallEvent {
  id?: string;
  name: string;
  isEdit: boolean;
}

/**
 * Extract one tool invocation from an `opencode run --format json` event.
 * Real opencode emits `{"type":"tool_use","part":{"type":"tool","id":...,
 * "tool":"bash",...}}`; alternate spellings (`tool_call`, `part.name`,
 * `part.toolName`, top-level `name`/`tool`) are accepted for forward/backward
 * compatibility. Non-tool events (assistant text, info, step delimiters) never
 * count as tool calls even when their text mentions a tool name.
 */
export function parseToolCallEvent(event: unknown): ToolCallEvent | null {
  if (!event || typeof event !== "object") return null;
  const e = event as Record<string, unknown>;
  const part =
    e.part && typeof e.part === "object"
      ? (e.part as Record<string, unknown>)
      : undefined;
  const type = typeof e.type === "string" ? e.type : "";
  const partType = typeof part?.type === "string" ? part.type : "";
  // Tool events carry type tool_use/tool_call/tool and/or part.type "tool";
  // assistant text/reasoning/info/step events match neither and are ignored.
  const isToolEvent =
    partType === "tool" ||
    type === "tool_use" ||
    type === "tool_call" ||
    type === "tool";
  if (!isToolEvent) return null;
  const rawName =
    part?.tool ??
    part?.toolName ??
    part?.name ??
    (type === "tool_use" || type === "tool_call"
      ? e.name ?? e.tool ?? e.toolName
      : e.tool ?? e.toolName);
  if (typeof rawName !== "string") return null;
  const name = rawName.trim();
  if (!name) return null;
  const rawId =
    part?.id ?? part?.callID ?? part?.callId ?? e.id ?? e.callID ?? e.callId;
  const id =
    typeof rawId === "string" && rawId.length > 0
      ? rawId
      : typeof rawId === "number"
        ? String(rawId)
        : undefined;
  const call: ToolCallEvent = { name, isEdit: isEditToolName(name) };
  if (id !== undefined) call.id = id;
  return call;
}

export interface AgentStreamStats {
  sessionId: string | null;
  toolCalls: number;
  /** Edit-tool event count (fallback signal; observed mutations win when present). */
  editCalls: number;
  firstEditMs: number | null;
  /** Filesystem mutation events observed independently of tool category. */
  mutationEvents: number;
  firstMutationMs: number | null;
  mutationPaths: string[];
}

/**
 * Effective edit telemetry: actual filesystem mutations observed by the
 * workspace watcher take precedence over edit-tool event counts. The tool
 * fallback keeps deterministic scripted tests and roles without a watcher
 * working; shell/python/sed/patch mutations are now counted as edits.
 */
export function effectiveEditTelemetry(stats: AgentStreamStats): {
  editCalls: number;
  firstEditMs: number | null;
  mutationEvents: number;
  firstMutationMs: number | null;
  mutationPaths: string[];
} {
  const hasMutations = stats.mutationEvents > 0;
  return {
    editCalls: hasMutations ? stats.mutationEvents : stats.editCalls,
    firstEditMs: hasMutations ? stats.firstMutationMs : stats.firstEditMs,
    mutationEvents: stats.mutationEvents,
    firstMutationMs: stats.firstMutationMs,
    mutationPaths: [...stats.mutationPaths],
  };
}

function eventSessionId(event: Record<string, unknown>): string | null {
  const top =
    (event.sessionID as string | undefined) ??
    (event.sessionId as string | undefined) ??
    (event.session_id as string | undefined);
  if (typeof top === "string" && top.length > 0) return top;
  const info = event.info as { id?: unknown } | undefined;
  if (typeof info?.id === "string" && info.id.length > 0) return info.id;
  const session = event.session as { id?: unknown } | undefined;
  if (typeof session?.id === "string" && session.id.length > 0) return session.id;
  return null;
}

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

/** Isolated HOME for one parallel task turn (P2). */
export function taskAgentHomeDir(
  slug: string,
  iterationId: number,
  attempt: number,
  taskIndex: number,
  taskId: string
): string {
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "task";
  return join(
    dataDir(),
    "agent-home",
    "tasks",
    slug,
    `iteration-${iterationId}`,
    `attempt-${attempt}`,
    `${taskIndex}-${safeId}`
  );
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
export function ensureAgentHomeAt(
  home: string,
  model: string = process.env.BUILDER_AGENT_MODEL ?? "opencode-go/deepseek-v4.1-flash"
): string {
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

export function ensureAgentHome(
  slug: string,
  model: string = process.env.BUILDER_AGENT_MODEL ?? "opencode-go/deepseek-v4.1-flash"
): string {
  return ensureAgentHomeAt(agentHomeDir(slug), model);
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
    // --standalone exports embed file attachments (review screenshots are
    // base64 inlined), so a vision session's export easily exceeds the
    // 1MB default maxBuffer — spawnSync then kills with ENOBUFS and an
    // empty stderr. Allow generous headroom for attachment-bearing exports.
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) {
    const detail =
      (res.stderr ?? "").toString().slice(0, 500) || res.error?.message || `exit ${res.status}`;
    throw new Error(`session export ${sessionId} failed: ${detail}`);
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
 * Persist the run's latest stream/event activity timestamp while it is
 * running (best-effort: telemetry must never fail the agent turn).
 */
function touchAgentRunActivity(runId: number): void {
  try {
    getDb()
      .prepare("UPDATE agent_runs SET last_activity_at = ? WHERE id = ?")
      .run(new Date().toISOString(), runId);
  } catch {
    // Best-effort live telemetry; the finish stamp below still records completion.
  }
}

/**
 * Insert the agent_runs row for one turn. The pipeline columns
 * (stage/model/attempt) ship with migration 000009, and ensureDbSession's
 * runMigrations() above guarantees the schema before this runs — so the
 * insert is static (nullable columns are NULL when not supplied).
 * Migration 000012 adds last_activity_at + timeout_ms for live progress.
 */
function insertAgentRun(args: {
  sessionId: number;
  stage: string;
  model: string;
  attempt?: number;
  iterationId?: number;
  timeoutMs: number;
}): number {
  const row = getDb()
    .prepare(
      `INSERT INTO agent_runs
         (session_id, stage, model, attempt, iteration_id, status, last_activity_at, timeout_ms)
       VALUES (?, ?, ?, ?, ?, 'running', ?, ?) RETURNING id`
    )
    .get(
      args.sessionId,
      args.stage,
      args.model,
      args.attempt ?? null,
      args.iterationId ?? null,
      new Date().toISOString(),
      args.timeoutMs
    ) as { id: number };
  return row.id;
}

/** Persist finish telemetry for one agent_runs row (migrations 000010/000012). */
function finishAgentRun(
  runId: number,
  fields: {
    status: "success" | "failed" | "timeout" | "stagnation";
    startedAt: number;
    stats: AgentStreamStats;
    error?: unknown;
  }
): void {
  let errorMessage: string | null = null;
  if (fields.error !== undefined && fields.error !== null) {
    errorMessage =
      fields.error instanceof Error ? fields.error.message : String(fields.error);
  }
  const finishedAt = new Date().toISOString();
  const telemetry = effectiveEditTelemetry(fields.stats);
  getDb()
    .prepare(
      `UPDATE agent_runs
       SET finished_at = ?, duration_ms = ?, status = ?, tool_calls = ?,
           edit_calls = ?, first_edit_ms = ?, error = ?, last_activity_at = ?,
           mutation_events = ?, first_mutation_ms = ?, mutation_paths_json = ?
       WHERE id = ?`
    )
    .run(
      finishedAt,
      Math.max(0, Date.now() - fields.startedAt),
      fields.status,
      fields.stats.toolCalls,
      telemetry.editCalls,
      telemetry.firstEditMs,
      errorMessage,
      finishedAt,
      telemetry.mutationEvents,
      telemetry.firstMutationMs,
      JSON.stringify(telemetry.mutationPaths),
      runId
    );
}

function gitHead(cwd: string, env: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, env, encoding: "utf8" }).trim();
}

function orgWorktreeCommonDir(slug: string): string | undefined {
  const org = worktreePathFor(slug);
  if (!existsSync(join(org, ".git"))) return undefined;
  try {
    const raw = execFileSync("git", ["-C", org, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!raw) return undefined;
    return resolve(org, raw);
  } catch {
    return undefined;
  }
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
    /** Prompt delivered over stdin when too large for one argv entry (E2BIG). */
    stdinPrompt?: string;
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
  if (opts.stdinPrompt !== undefined) {
    // `opencode run` reads stdin as the prompt when no positional message is
    // passed. The child may exit before consuming it, so ignore EPIPE here.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.stdinPrompt);
  }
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
 * Copy `--file` attachments into the sandbox home so they exist inside
 * the bwrap namespace. The sandbox binds only the worktree + agent home;
 * evidence screenshots live under data/reviews (host paths), which are
 * absent in-namespace and made `opencode run` exit 1 with "File not
 * found" before the agent ever started. Basenames are preserved (the
 * correction prompt maps defects by filename); colliding basenames get
 * a numeric suffix.
 */
export function stageAgentAttachments(home: string, files: string[]): string[] {
  if (files.length === 0) return [];
  const dir = join(home, ".veyra-evidence");
  mkdirSync(dir, { recursive: true });
  const used = new Set<string>();
  return files.map((file) => {
    let name = basename(file);
    let n = 1;
    while (used.has(name)) {
      n += 1;
      name = `${n}-${basename(file)}`;
    }
    used.add(name);
    const dest = join(dir, name);
    copyFileSync(file, dest);
    return dest;
  });
}

/**
 * Run one sandboxed agent turn for an org:
 * `opencode run --auto --format json --standalone` inside bwrap
 * (--unshare-pid --die-with-parent, ro /usr, rw worktree + sandbox HOME
 * only, host auth.json never mounted) under prlimit AS/CPU/NPROC, with an
 * allowlisted env (app-role DATABASE_URL only) plus the scoped single-key
 * credential, cwd set to the org worktree, a wall-clock timeout, an RSS
 * guard, and a usage poll (default 15s, `BUILDER_USAGE_POLL_MS`) that
 * SIGKILLs the whole process group on budget breach.
 *
 * Implement-role guardrails: the stdout JSONL stream is parsed incrementally
 * for tool events. If the agent makes more than
 * `BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT` (default 60) tool calls without an
 * edit, or makes no new deduplicated tool progress (and no edit) for
 * `BUILDER_STAGNATION_MS` (default 3m), the process group gets SIGTERM then
 * SIGKILL and the run fails fast with `agent stagnation: ...`. Each new
 * tool event refreshes the stagnation deadline, so healthy long exploration
 * is not killed; the hard tool-call cap still applies. Env 0 disables a
 * guard. Plan/review are legitimately read-only and are never
 * stagnation-killed.
 *
 * Review-role stall watchdog: if no OpenCode JSON event arrives for
 * `BUILDER_REVIEW_IDLE_TIMEOUT_MS` (default 4m, 0 disables), the process
 * group is terminated and the turn fails with a timeout-class error (status
 * `timeout`, error containing `review idle timeout`), which the pipeline
 * handles as an infrastructure failure (pause / retry). Only role `review`
 * gets this watchdog; implement turns can run long silent tool/build steps.
 * The overall per-role wall timeout still applies to every role.
 *
 * Reserves a pre-run estimate (prompt bytes + rolling average), then
 * records actuals parsed from `session export` (subagents rolled in) and
 * returns the worktree HEAD plus the opencode session id. Telemetry columns
 * (finished_at/duration_ms/status/tool_calls/edit_calls/first_edit_ms/error)
 * are stamped on agent_runs at run finish. Actual usage is also captured on
 * failure paths (wall timeout, review idle timeout, stagnation, non-zero
 * exit, post-spawn failures) whenever a session id was observed; that
 * export/recording is bounded and best-effort so telemetry errors can never
 * mask the primary agent error.
 *
 * Roles: `implement` (default) is the only writer (rw worktree,
 * DATABASE_URL, commit-on-behalf). `plan`/`review` run read-only —
 * ro-bound worktree, no DATABASE_URL, HEAD asserted unchanged after the
 * run, no commit-on-behalf — and review additionally gets a rw-bound
 * per-run screenshot dir. The last assistant text is returned as
 * `finalText` (plan/review stage artifacts are parsed from it).
 */
async function runAgentInternal(args: RunAgentArgs): Promise<AgentResult> {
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
  // Explicit timeoutMs wins; otherwise per-role env/default (lib/models).
  const timeoutMs = args.timeoutMs ?? agentTimeoutMs(role);

  // Per-turn admission guard: when enforcement is active, re-verify the exact
  // frozen manifest/ledger/authorization before any model call or state change.
  const orgRow = getDb()
    .prepare("SELECT id FROM organizations WHERE slug = ?")
    .get(args.slug) as { id: number } | undefined;
  if (orgRow) {
    const turnGuard = guardIterationModelTurn({
      organizationId: orgRow.id,
      iterationId: args.iterationId,
    });
    if (turnGuard.checked && !turnGuard.allowed) {
      throw new Error(
        `admission guard refused model turn: ${turnGuard.reasonClasses.join(", ")} (${
          turnGuard.blockingCode ?? "REFUSED"
        })`,
      );
    }
  }

  // Explicit task worktrees are validated against the org repo's common dir;
  // the default org worktree keeps the existing linked-mirror guard.
  const explicitWorktree = args.worktree !== undefined;
  const worktree = explicitWorktree ? resolve(args.worktree as string) : ensureWorktree(args.slug).path;
  const expectedCommonDir = explicitWorktree ? orgWorktreeCommonDir(args.slug) : undefined;
  if (explicitWorktree) {
    // Pre-run guard: refuse to spawn in a corrupted/standalone task worktree
    // before touching the ledger.
    assertValidTaskWorktree(worktree, expectedCommonDir ? { expectedCommonDir } : {});
  } else {
    // Pre-run guard: refuse to spawn the agent in a corrupted/standalone
    // worktree (e.g. `.git` replaced by a standalone repo) before touching the
    // ledger or opening gates.
    assertValidWorktreeGitState(args.slug);
  }
  const dbName = dbNameFor(args.slug);
  const home = args.homeDir
    ? ensureAgentHomeAt(resolve(args.homeDir), model)
    : ensureAgentHome(args.slug, model);
  const env: NodeJS.ProcessEnv = {
    // Plan/review never see the app DB: no DATABASE_URL crosses.
    ...buildAgentEnv(args.slug, readOnly ? undefined : appDatabaseUrl(dbName), home),
    // /tmp inside the namespace is a fresh tmpfs — never the host TMPDIR.
    TMPDIR: "/tmp",
    TEMP: "/tmp",
    TMP: "/tmp",
    ...credentialEnvAdditions(readHostCredential(model)),
  };
  // Make the worktree's own toolchain resolvable to the agent (preflight
  // ensures it exists) so `tsc`/`vitest` do not fail with "not found".
  const frontendBin = join(worktree, "frontend", "node_modules", ".bin");
  if (existsSync(frontendBin)) {
    env.PATH = `${frontendBin}${delimiter}${env.PATH ?? ""}`;
  }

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
  const startedAt = Date.now();
  const runId = insertAgentRun({
    sessionId: dbSessionId,
    stage: args.stage ?? role,
    model,
    attempt: args.attempt,
    iterationId: args.iterationId,
    timeoutMs,
  });
  if (args.traceExecutionId) {
    linkExecutionAgentRun(args.traceExecutionId, { agentRunId: runId, model });
  }

  const cli: string[] = ["run", "--auto", "--format", "json", "--standalone", "--model", model];
  for (const file of stageAgentAttachments(home, args.files ?? [])) cli.push("--file", file);
  // Linux caps a single argv entry at 128 KiB (MAX_ARG_STRLEN). Iteration
  // prompts embed the contract + brief (blueprint/setup/seed) and can exceed
  // it, so oversized prompts go over stdin instead of argv.
  const MAX_PROMPT_ARGV_BYTES = 64 * 1024;
  const stdinPrompt =
    Buffer.byteLength(args.prompt, "utf8") > MAX_PROMPT_ARGV_BYTES ? args.prompt : undefined;
  if (stdinPrompt === undefined) cli.push(args.prompt);

  const stats: AgentStreamStats = {
    sessionId: null,
    toolCalls: 0,
    editCalls: 0,
    firstEditMs: null,
    mutationEvents: 0,
    firstMutationMs: null,
    mutationPaths: [],
  };
  const progressSignals = emptyProgressSignals();
  let mutationWatcher: WorkspaceMutationWatcher | null = null;
  const hasObservedEdit = (): boolean =>
    stats.firstEditMs !== null || stats.firstMutationMs !== null;
  const stopMutationWatcher = (): void => {
    if (!mutationWatcher) return;
    try {
      mutationWatcher.stop();
    } catch {
      // Telemetry best-effort.
    }
    mutationWatcher = null;
  };
  const seenToolIds = new Set<string>();
  const maxBeforeEdit = maxToolCallsBeforeEdit(process.env);
  const noEditBudgetMs = stagnationMs(process.env);
  const reviewIdleBudgetMs = reviewIdleTimeoutMs(process.env);
  const reviewToolBudget = reviewMaxToolCalls(process.env);
  const pollMs = usagePollIntervalMs(process.env);
  let polledTotal = 0;
  let lastActivityWrite = 0;

  let stagnationError: Error | null = null;
  let reviewIdleError: Error | null = null;
  let reviewToolError: Error | null = null;
  let timedOut = false;
  let childClosed = false;
  let spawned: Spawned | null = null;
  let stopPoll: (() => void) | null = null;
  let stopRss: (() => void) | null = null;
  let stagnationTimer: NodeJS.Timeout | null = null;
  let reviewIdleTimer: NodeJS.Timeout | null = null;
  let wallTimer: NodeJS.Timeout | null = null;
  let escalationTimer: NodeJS.Timeout | null = null;
  let usageRecorded = false;

  /**
   * Failure-path usage capture: only when the stream already revealed a
   * session id, and never allowed to throw into the primary error path.
   * exportSessionUsage is itself bounded (spawnSync timeout) and
   * recordActual is transactional; if either fails we leave usage_json
   * empty and still persist finish telemetry below.
   */
  const recordObservedUsageBestEffort = (): void => {
    if (usageRecorded || !stats.sessionId) return;
    try {
      const usage = exportSessionUsage(stats.sessionId, env, worktree, home, {
        worktreeReadOnly: readOnly,
      });
      recordActual(runId, usage);
      usageRecorded = true;
      if (args.traceExecutionId) {
        const editTelemetry = effectiveEditTelemetry(stats);
        recordExecutionUsage(args.traceExecutionId, {
          input: usage.input,
          output: usage.output,
          total: usage.total,
          toolCallCount: stats.toolCalls,
          editCallCount: editTelemetry.editCalls,
          model,
        });
        recordExecutionMutations(args.traceExecutionId, {
          mutationEvents: editTelemetry.mutationEvents,
          paths: editTelemetry.mutationPaths,
        });
      }
    } catch {
      // Best-effort telemetry: never mask the primary run error.
    }
  };

  const failStagnation = (message: string): void => {
    if (stagnationError || hasObservedEdit()) return;
    const elapsed = Date.now() - startedAt;
    stagnationError = new Error(
      `${message} (tool_calls=${stats.toolCalls}, edit_calls=${stats.editCalls}, elapsed_ms=${elapsed})`
    );
    if (stagnationTimer) {
      clearTimeout(stagnationTimer);
      stagnationTimer = null;
    }
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = null;
    }
    const pid = spawned?.child.pid;
    if (pid && !childClosed) {
      killProcessGroup(pid, "SIGTERM");
      escalationTimer = setTimeout(() => {
        if (!childClosed) killProcessGroup(pid, "SIGKILL");
      }, STAGNATION_TERM_GRACE_MS);
    }
  };

  const clearReviewIdleTimer = (): void => {
    if (reviewIdleTimer) {
      clearTimeout(reviewIdleTimer);
      reviewIdleTimer = null;
    }
  };

  const failReviewIdle = (): void => {
    if (reviewIdleError || timedOut || childClosed) return;
    const elapsed = Date.now() - startedAt;
    reviewIdleError = new Error(
      `review idle timeout: no OpenCode event for ${reviewIdleBudgetMs}ms (BUILDER_REVIEW_IDLE_TIMEOUT_MS, elapsed_ms=${elapsed})`
    );
    clearReviewIdleTimer();
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = null;
    }
    const pid = spawned?.child.pid;
    if (pid && !childClosed) {
      killProcessGroup(pid, "SIGTERM");
      escalationTimer = setTimeout(() => {
        if (!childClosed) killProcessGroup(pid, "SIGKILL");
      }, STAGNATION_TERM_GRACE_MS);
    }
  };

  const failReviewToolBudget = (): void => {
    if (reviewToolError || timedOut || childClosed) return;
    reviewToolError = new Error(
      `review tool-call budget exceeded: ${stats.toolCalls} tool calls (BUILDER_REVIEW_MAX_TOOL_CALLS=${reviewToolBudget})`
    );
    clearReviewIdleTimer();
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = null;
    }
    const pid = spawned?.child.pid;
    if (pid && !childClosed) {
      killProcessGroup(pid, "SIGTERM");
      escalationTimer = setTimeout(() => {
        if (!childClosed) killProcessGroup(pid, "SIGKILL");
      }, STAGNATION_TERM_GRACE_MS);
    }
  };

  const armReviewIdleTimer = (): void => {
    if (role !== "review" || reviewIdleBudgetMs <= 0) return;
    if (reviewIdleError || timedOut || childClosed) return;
    clearReviewIdleTimer();
    reviewIdleTimer = setTimeout(() => {
      reviewIdleTimer = null;
      failReviewIdle();
    }, reviewIdleBudgetMs);
    reviewIdleTimer.unref?.();
  };

  const armImplementStagnationTimer = (delayMs: number): void => {
    if (role !== "implement" || noEditBudgetMs <= 0) return;
    if (stagnationError || hasObservedEdit() || childClosed) return;
    if (stagnationTimer) {
      clearTimeout(stagnationTimer);
      stagnationTimer = null;
    }
    stagnationTimer = setTimeout(() => {
      stagnationTimer = null;
      if (hasObservedEdit()) return;
      failStagnation(
        `agent stagnation: no edit within ${noEditBudgetMs}ms without new tool progress (BUILDER_STAGNATION_MS)`
      );
    }, Math.max(0, delayMs));
    stagnationTimer.unref?.();
  };

  try {
    if (!readOnly && process.env.BUILDER_MUTATION_TELEMETRY !== "0") {
      const pollRaw = Number(process.env.BUILDER_MUTATION_POLL_MS ?? "500");
      const mutationPollMs = Number.isFinite(pollRaw) && pollRaw >= 50 ? pollRaw : 500;
      mutationWatcher = new WorkspaceMutationWatcher(worktree, {
        intervalMs: mutationPollMs,
        onMutation: (event: MutationEvent) => {
          stats.mutationEvents += 1;
          if (stats.firstMutationMs === null) stats.firstMutationMs = event.atMs;
          progressSignals.mutationEvents += 1;
          if (progressSignals.firstMutationMs === null) progressSignals.firstMutationMs = event.atMs;
          for (const path of event.paths) {
            if (!stats.mutationPaths.includes(path)) stats.mutationPaths.push(path);
          }
          if (stagnationTimer) {
            clearTimeout(stagnationTimer);
            stagnationTimer = null;
          }
          if (args.traceExecutionId) {
            recordToolCallMutation(
              args.traceExecutionId,
              stats.toolCalls > 0 ? stats.toolCalls : null,
              event.paths
            );
          }
        },
      });
      mutationWatcher.start();
    }
    const spawnedRun = spawnRun(cli, {
      env,
      cwd: worktree,
      home,
      readOnly,
      extraRwBinds,
      ...(stdinPrompt !== undefined ? { stdinPrompt } : {}),
    });
    spawned = spawnedRun;
    // Track close completion for cleanup/guard races without creating an
    // unhandled rejection (the original promise is awaited below).
    void spawnedRun.done.then(
      () => {
        childClosed = true;
      },
      () => {
        childClosed = true;
      }
    );

    let lineBuf = "";
    const processLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!event || typeof event !== "object") return;
      // Any parsed OpenCode JSON event proves liveness. Persist it as the
      // live activity timestamp (throttled to avoid a write per token event);
      // finishAgentRun stamps the terminal timestamp.
      const activityNow = Date.now();
      if (activityNow - lastActivityWrite >= 250) {
        lastActivityWrite = activityNow;
        touchAgentRunActivity(runId);
      }
      // Review stall watchdog: any parsed OpenCode JSON event proves liveness.
      if (role === "review") armReviewIdleTimer();
      if (!stats.sessionId) {
        const id = eventSessionId(event);
        if (id) stats.sessionId = id;
      }
      const tool = parseToolCallEvent(event);
      if (!tool) return;
      if (tool.id !== undefined) {
        if (seenToolIds.has(tool.id)) return;
        seenToolIds.add(tool.id);
      }
      stats.toolCalls += 1;
      progressSignals.toolCalls += 1;
      const toolKind = classifyToolName(tool.name);
      if (toolKind === "read") progressSignals.readCalls += 1;
      else if (toolKind === "search") progressSignals.searchCalls += 1;
      else if (toolKind === "edit") progressSignals.editToolCalls += 1;
      else if (toolKind === "exec") progressSignals.execCalls += 1;
      else if (toolKind === "validation") progressSignals.validationCalls += 1;
      if (args.traceExecutionId) {
        recordToolCall(args.traceExecutionId, {
          toolCallId: tool.id ?? null,
          name: tool.name,
          isEdit: tool.isEdit,
          sequence: stats.toolCalls,
        });
      }
      if (
        role === "review" &&
        reviewToolBudget > 0 &&
        stats.toolCalls > reviewToolBudget
      ) {
        failReviewToolBudget();
        return;
      }
      if (tool.isEdit) {
        stats.editCalls += 1;
        if (stats.firstEditMs === null) {
          stats.firstEditMs = Date.now() - startedAt;
          if (stagnationTimer) {
            clearTimeout(stagnationTimer);
            stagnationTimer = null;
          }
        }
        if (progressSignals.firstEditMs === null) progressSignals.firstEditMs = Date.now() - startedAt;
        return;
      }
      // Progress-aware implement guard: each NEW deduplicated tool event
      // refreshes the no-edit idle deadline. Duplicate tool ids returned
      // above and never count as progress.
      if (
        role === "implement" &&
        !hasObservedEdit() &&
        !stagnationError &&
        noEditBudgetMs > 0
      ) {
        armImplementStagnationTimer(noEditBudgetMs);
      }
      if (
        role === "implement" &&
        !hasObservedEdit() &&
        maxBeforeEdit > 0 &&
        stats.toolCalls > maxBeforeEdit
      ) {
        failStagnation(
          `agent stagnation: ${stats.toolCalls} tool calls without an edit (BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT=${maxBeforeEdit})`
        );
      }
    };
    spawnedRun.onStdout((chunk) => {
      lineBuf += chunk;
      let newline = lineBuf.indexOf("\n");
      while (newline >= 0) {
        const line = lineBuf.slice(0, newline);
        lineBuf = lineBuf.slice(newline + 1);
        processLine(line);
        newline = lineBuf.indexOf("\n");
      }
    });

    stopPoll = pollUsageAndEnforce(
      spawnedRun.child.pid as number,
      args.budget,
      () => {
        if (!stats.sessionId) return polledTotal;
        try {
          const usage = exportSessionUsage(stats.sessionId, env, worktree, home, {
            worktreeReadOnly: readOnly,
          });
          polledTotal = usage.total;
        } catch {
          // Export mid-run can fail (db lock); keep the last known total.
        }
        return polledTotal;
      },
      pollMs,
      { killGroup: true }
    );
    // cgroup-less memory backstop for the whole tree (RLIMIT_AS is enforced
    // by the kernel per-process; this sees grandchildren too).
    stopRss = startRssGuard(
      spawnedRun.child.pid as number,
      sandboxLimits().asBytes,
      5000
    );

    // Implement-only no-first-edit idle budget. Starts at run start and is
    // refreshed on each new deduplicated tool event; cleared as soon as an
    // edit tool event arrives or the child exits. Progress never bypasses
    // the hard tool-call cap above.
    if (role === "implement" && noEditBudgetMs > 0) {
      const remaining = Math.max(0, noEditBudgetMs - (Date.now() - startedAt));
      armImplementStagnationTimer(remaining);
    }
    // Review-only stream inactivity watchdog: armed at spawn, refreshed on
    // every parsed OpenCode JSON event in processLine.
    if (role === "review" && reviewIdleBudgetMs > 0) {
      armReviewIdleTimer();
    }

    let sessionId: string;
    let finalText = "";
    wallTimer = setTimeout(() => {
      timedOut = true;
      clearReviewIdleTimer();
      killProcessGroup(spawnedRun.child.pid as number, "SIGKILL");
    }, timeoutMs);
    // Timer must not hold the loop if the caller moves on; cleared below.
    wallTimer.unref?.();

    const { code, stdout, stderr } = await spawnedRun.done;
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = null;
    }
    childClosed = true;
    // Flush a trailing JSONL line that arrived without a newline.
    if (lineBuf.length > 0) {
      processLine(lineBuf);
      lineBuf = "";
    }
    stopMutationWatcher();
    if (stagnationTimer) {
      clearTimeout(stagnationTimer);
      stagnationTimer = null;
    }
    clearReviewIdleTimer();
    if (escalationTimer) {
      clearTimeout(escalationTimer);
      escalationTimer = null;
    }
    if (stagnationError) throw stagnationError;
    if (reviewToolError) throw reviewToolError;
    if (reviewIdleError) throw reviewIdleError;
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

    if (headBefore !== null) {
      const headAfter = gitHead(worktree, env);
      if (headAfter !== headBefore) {
        throw new Error(`${role} stage mutated the worktree (HEAD ${headBefore} -> ${headAfter})`);
      }
    }

    if (!stats.sessionId) stats.sessionId = sessionId;
    const usage = exportSessionUsage(sessionId, env, worktree, home, {
      worktreeReadOnly: readOnly,
    });
    recordActual(runId, usage);
    usageRecorded = true;
    if (args.traceExecutionId) {
      const editTelemetry = effectiveEditTelemetry(stats);
      recordExecutionUsage(args.traceExecutionId, {
        input: usage.input,
        output: usage.output,
        total: usage.total,
        toolCallCount: stats.toolCalls,
        editCallCount: editTelemetry.editCalls,
        model,
      });
      recordExecutionMutations(args.traceExecutionId, {
        mutationEvents: editTelemetry.mutationEvents,
        paths: editTelemetry.mutationPaths,
      });
    }
    // Read-only roles never commit on behalf: their SHA is the unchanged
    // HEAD asserted above. Implement keeps the commit-on-behalf fallback:
    // never return a SHA that predates the agent's edits while the tree
    // carries them uncommitted.
    const commitSha = readOnly ? (headBefore as string) : ensureCommitted(worktree, env);
    // Post-run guard: an agent must not have turned the linked worktree into
    // a standalone repository or committed a root commit that the org repo /
    // mirror cannot resolve. Fail with diagnostics before gates record it.
    if (explicitWorktree) {
      assertValidTaskWorktree(worktree, {
        ...(expectedCommonDir ? { expectedCommonDir } : {}),
        commitSha,
      });
    } else {
      assertValidWorktreeGitState(args.slug, { commitSha });
    }
    getDb().prepare("UPDATE agent_runs SET commit_sha = ? WHERE id = ?").run(commitSha, runId);
    finishAgentRun(runId, { status: "success", startedAt, stats });
    const finalTelemetry = effectiveEditTelemetry(stats);
    const progress = evaluateProgress(progressSignals, resolveProgressPolicy(role));
    return {
      commitSha,
      sessionId,
      usage,
      finalText,
      role,
      agentRunId: runId,
      progress,
      telemetry: {
        toolCalls: stats.toolCalls,
        editToolCalls: stats.editCalls,
        effectiveEditCalls: finalTelemetry.editCalls,
        mutationEvents: finalTelemetry.mutationEvents,
        mutationPaths: finalTelemetry.mutationPaths,
      },
    };
  } catch (err) {
    if (spawned && !childClosed) {
      killProcessGroup(spawned.child.pid as number, "SIGKILL");
      await spawned.done.catch(() => {});
    }
    stopMutationWatcher();
    const status = stagnationError || reviewToolError
      ? "stagnation"
      : reviewIdleError
        ? "timeout"
        : timedOut
          ? "timeout"
          : "failed";
    const reported = stagnationError ?? reviewToolError ?? reviewIdleError ?? err;
    // Capture session usage for every failure path where a session id was
    // observed. Keep this independent of finishAgentRun so a failing export
    // or ledger write can never drop status/duration/count/error telemetry.
    recordObservedUsageBestEffort();
    if (args.traceExecutionId && !usageRecorded) {
      const editTelemetry = effectiveEditTelemetry(stats);
      recordExecutionUsage(args.traceExecutionId, {
        toolCallCount: stats.toolCalls,
        editCallCount: editTelemetry.editCalls,
        model,
      });
      recordExecutionMutations(args.traceExecutionId, {
        mutationEvents: editTelemetry.mutationEvents,
        paths: editTelemetry.mutationPaths,
      });
    }
    try {
      finishAgentRun(runId, { status, startedAt, stats, error: reported });
    } catch {
      // Telemetry is best-effort on failure paths; never mask the run error.
    }
    try {
      const annotated = reported as Error & { agentRunId?: number; progress?: ProgressCheckpoint };
      annotated.agentRunId = runId;
      annotated.progress = evaluateProgress(progressSignals, resolveProgressPolicy(role));
    } catch {
      // Learning correlation is best-effort.
    }
    throw reported;
  } finally {
    stopMutationWatcher();
    if (wallTimer) clearTimeout(wallTimer);
    if (stagnationTimer) clearTimeout(stagnationTimer);
    if (reviewIdleTimer) clearTimeout(reviewIdleTimer);
    if (escalationTimer) clearTimeout(escalationTimer);
    stopPoll?.();
    stopRss?.();
  }
}

function orgIdForLearning(slug: string): number | null {
  try {
    const row = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as { id: number } | undefined;
    return row?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Public agent entry point with best-effort learning capture.
 *
 * When capture is enabled, the wrapper resolves the active strategy version,
 * optionally injects bounded retrieved knowledge, prepares the effective
 * prompt, records a durable experience row and finish telemetry (including
 * failures/timeouts/stagnation) without altering execution semantics. Any
 * learning-store failure is swallowed; the agent turn proceeds unchanged.
 */
export async function runAgent(args: RunAgentArgs): Promise<AgentResult> {
  if (!isCaptureEnabled()) return runAgentInternal(args);
  const role: AgentRole = args.role ?? "implement";
  const stage = args.stage ?? role;
  const agent = resolveAgentForTurn(stage, args.attempt);
  const startedAt = Date.now();
  let experienceId: string | null = null;
  let strategyVersion: string | null = null;
  let effectiveArgs = args;
  let preparationOverheadMs = 0;
  let organizationId: number | null = null;
  try {
    const prepStart = Date.now();
    organizationId = orgIdForLearning(args.slug);
    const strategy = getActiveStrategy(agent);
    strategyVersion = strategy.version;
    experienceId = startExperience({
      slug: args.slug,
      organizationId,
      iterationId: args.iterationId ?? null,
      stage,
      role,
      agent,
      taskType: stage,
      strategyVersion,
      model: args.model ?? modelForRole(role),
      objective: args.prompt.slice(0, 1000),
      metadata: {
        attempt: args.attempt ?? null,
        budget: args.budget,
        timeoutMs: args.timeoutMs ?? null,
        worktree: args.worktree ?? null,
      },
    });
    let effectivePrompt = args.prompt;
    if (process.env.BUILDER_LEARNING_RETRIEVAL) {
      const injected = injectKnowledgeIntoPrompt({
        prompt: effectivePrompt,
        organizationId,
        agent,
        role,
        taskType: stage,
        objective: args.prompt.slice(0, 2000),
        env: process.env,
        experienceId,
      });
      effectivePrompt = injected.prompt;
      if (injected.retrievedIds.length > 0) {
        setExperienceKnowledgeRefs(experienceId, injected.retrievedIds);
        recordExperienceEvent(experienceId, "knowledge_retrieved", {
          ids: injected.retrievedIds,
          tokens: injected.tokens,
        });
      }
    }
    effectivePrompt = applyStrategyAppendix(agent, effectivePrompt).prompt;
    effectiveArgs = { ...args, prompt: effectivePrompt };
    preparationOverheadMs = Date.now() - prepStart;
    if (experienceId) {
      storeExperienceArtifact({
        experienceId,
        organizationId,
        kind: "prompt",
        mime: "text/plain",
        content: args.prompt,
        redact: true,
      });
    }
  } catch {
    // Learning capture must never alter agent execution.
  }
  let result: AgentResult;
  try {
    result = await runAgentInternal(effectiveArgs);
  } catch (err) {
    try {
      if (experienceId) {
        const classification = classifyFailure(err);
        const status =
          classification.code === "agent_stagnation"
            ? "stagnation"
            : classification.code === "agent_timeout"
              ? "timeout"
              : "failed";
        const annotated = err as { agentRunId?: number; progress?: ProgressCheckpoint };
        finishExperience(experienceId, {
          status,
          outcome: status,
          error: err,
          agentRunId: annotated.agentRunId ?? null,
          strategyVersion,
          metadata: {
            attempt: args.attempt ?? null,
            captureOverheadMs: preparationOverheadMs,
            progress: annotated.progress ?? null,
          },
        });
        recordExperienceEvent(experienceId, "failure", {
          message: err instanceof Error ? err.message : String(err),
          progress: annotated.progress ?? null,
        });
      }
    } catch {
      // Never mask the agent failure.
    }
    throw err;
  }
  try {
    if (experienceId) {
      finishExperience(experienceId, {
        status: "success",
        outcome: "success",
        inputTokens: result.usage.input,
        outputTokens: result.usage.output,
        totalTokens: result.usage.total,
        toolCalls: result.telemetry?.toolCalls ?? null,
        editCalls: result.telemetry?.effectiveEditCalls ?? null,
        mutationEvents: result.telemetry?.mutationEvents ?? null,
        agentRunId: result.agentRunId ?? null,
        strategyVersion,
        metadata: {
          attempt: args.attempt ?? null,
          captureOverheadMs: preparationOverheadMs,
          progress: result.progress ?? null,
        },
      });
      recordExperienceEvent(experienceId, "outcome", {
        status: "success",
        commitSha: result.commitSha,
        progress: result.progress ?? null,
      });
      if (result.finalText) {
        storeExperienceArtifact({
          experienceId,
          kind: "response",
          mime: "text/plain",
          content: result.finalText,
          redact: true,
        });
      }
    }
  } catch {
    // Best-effort finish capture.
  }
  return result;
}
