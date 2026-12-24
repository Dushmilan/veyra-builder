import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import {
  agentHomeDir,
  assertAgentCredential,
  buildAgentEnv,
  collectChildUsage,
  ensureAgentHome,
  ensureCommitted,
  ensureDbSession,
  exportSessionUsage,
  isEditToolName,
  maxToolCallsBeforeEdit,
  opencodeBin,
  parseRunOutput,
  parseRunOutputText,
  parseSessionExport,
  parseToolCallEvent,
  DEFAULT_REVIEW_MAX_TOOL_CALLS,
  reviewIdleTimeoutMs,
  reviewMaxToolCalls,
  runAgent,
  stagnationMs,
  usagePollIntervalMs,
} from "./agent";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { dataDir, ensureWorktree } from "../lib/git";
import { resetSandboxProbeCache } from "../lib/sandbox";

// Same shared sandbox as lib/tokens.test.ts.
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task4-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task4-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

/** Minimal git checkout to serve as VEYRA_PATH for ensureWorktree(). */
function makeFixtureRepo(): { repo: string; head: string } {
  const repo = join(tmpdir(), `veyra-agent-src-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(repo, { recursive: true });
  // Explicit branch: ensureWorktree() branches new orgs from
  // origin/<BUILDER_SOURCE_REF> (default feat/builder-prereqs), so the
  // fixture must provide that ref like the real source does.
  execFileSync("git", ["init", "-q", "-b", "feat/builder-prereqs"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# fixture\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { repo, head };
}

/**
 * Fake `opencode` executable: answers `run` with canned JSONL and
 * `session export` with a canned export (main + inline children), and
 * dumps its environment to $HOME/env.dump for the allowlist assertion.
 */
const DEFAULT_EXPORT_BODY = `{"info": {"id": "ses_fake123", "tokens": {"input": 100, "output": 50}},
 "children": [{"input": 30, "output": 20}],
 "messages": []}`;

function makeFakeOpencode(exportBody: string = DEFAULT_EXPORT_BODY): string {
  const dir = join(tmpdir(), `veyra-fake-opencode-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "opencode");
  writeFileSync(
    bin,
    `#!/bin/sh
env > "$HOME/env.dump"
echo "$@" >> "$HOME/argv.dump"
if [ "$1" = "session" ]; then
  cat <<'EOF'
${exportBody}
EOF
  exit 0
fi
echo '{"type": "info", "timestamp": 1, "sessionID": "ses_fake123"}'
echo '{"type": "text", "timestamp": 2, "sessionID": "ses_fake123", "text": "ok"}'
`
  );
  chmodSync(bin, 0o755);
  return bin;
}

/**
 * Fake `opencode` that records argv and reads the prompt from stdin
 * (`opencode run` omits the positional message when stdin is piped).
 */
function makeStdinCaptureOpencode(): string {
  const dir = join(tmpdir(), `veyra-fake-opencode-stdin-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "opencode");
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$@" >> "$HOME/argv.dump"
if [ "$1" = "run" ]; then
  cat > "$HOME/stdin.dump"
fi
if [ "$1" = "session" ]; then
  cat <<'EOF'
${DEFAULT_EXPORT_BODY}
EOF
  exit 0
fi
echo '{"type": "info", "timestamp": 1, "sessionID": "ses_fake123"}'
echo '{"type": "text", "timestamp": 2, "sessionID": "ses_fake123", "text": "ok"}'
`
  );
  chmodSync(bin, 0o755);
  return bin;
}

/**
 * Fake `bwrap` (VEYRA_SANDBOX_BWRAP): logs one line per invocation (the
 * space-joined bwrap argv — the fake opencode never sees bwrap's argv) and
 * then execs the real bwrap. `--version` probes pass straight through.
 */
function makeLoggingBwrap(logPath: string): string {
  const real = execFileSync("sh", ["-c", "command -v bwrap"], { encoding: "utf8" }).trim();
  const dir = join(tmpdir(), `veyra-fake-bwrap-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "bwrap");
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then exec ${real} "$@"; fi
echo "$@" >> ${JSON.stringify(logPath)}
exec ${real} "$@"
`
  );
  chmodSync(bin, 0o755);
  return bin;
}

/**
 * Fake `opencode` that commits a change to the worktree (cwd) on `run`.
 * Under a real bwrap plan run the ro-bound worktree makes this commit
 * impossible, so the HEAD-unchanged test runs it under the VEYRA_SANDBOX=off
 * direct fallback to prove runAgent's defense-in-depth HEAD assertion fires.
 */
function makeMutatingOpencode(): string {
  const dir = join(tmpdir(), `veyra-fake-opencode-mutant-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "opencode");
  writeFileSync(
    bin,
    `#!/bin/sh
env > "$HOME/env.dump"
echo "$@" >> "$HOME/argv.dump"
if [ "$1" = "session" ]; then
  cat <<'EOF'
${DEFAULT_EXPORT_BODY}
EOF
  exit 0
fi
echo mutated > mutated.txt
git add mutated.txt
git -c user.name=t -c user.email=t@t.t commit -qm mutated
echo '{"type": "info", "timestamp": 1, "sessionID": "ses_fake123"}'
echo '{"type": "text", "timestamp": 2, "sessionID": "ses_fake123", "text": "ok"}'
`
  );
  chmodSync(bin, 0o755);
  return bin;
}

/**
 * Fake `opencode` that corrupts the worktree into a standalone repository
 * with a fresh root commit on `run` (reproducing the iteration-11 failure).
 */
function makeStandaloneRepoOpencode(): string {
  const dir = join(tmpdir(), `veyra-fake-opencode-standalone-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "opencode");
  writeFileSync(
    bin,
    `#!/bin/sh
env > "$HOME/env.dump"
echo "$@" >> "$HOME/argv.dump"
if [ "$1" = "session" ]; then
  cat <<'EOF'
${DEFAULT_EXPORT_BODY}
EOF
  exit 0
fi
rm -rf .git
git init -q
git config user.email t@t.t
git config user.name t
git add -A
git commit -qm "standalone root" --allow-empty
echo '{"type": "info", "timestamp": 1, "sessionID": "ses_fake123"}'
echo '{"type": "text", "timestamp": 2, "sessionID": "ses_fake123", "text": "ok"}'
`
  );
  chmodSync(bin, 0o755);
  return bin;
}

/**
 * Fake `opencode` that prints a fixed JSONL stream on `run` (then runs an
 * optional shell tail, e.g. `sleep 30` to simulate a hung agent) and serves
 * the default `session export` response.
 */
function makeScriptedOpencode(opts: {
  lines: Record<string, unknown>[];
  after?: string;
  ignoreTerm?: boolean;
  exportFails?: boolean;
}): string {
  const dir = join(
    tmpdir(),
    `veyra-fake-opencode-script-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  );
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "opencode");
  const body = opts.lines.map((l) => JSON.stringify(l)).join("\n");
  const exportBlock = opts.exportFails
    ? `  echo "session export failed" >&2
  exit 1`
    : `  cat <<'EOF'
${DEFAULT_EXPORT_BODY}
EOF
  exit 0`;
  writeFileSync(
    bin,
    `#!/bin/sh
env > "$HOME/env.dump"
echo "$@" >> "$HOME/argv.dump"
if [ "$1" = "session" ]; then
${exportBlock}
fi
${opts.ignoreTerm ? "trap '' TERM" : ""}
echo $$ > "$HOME/opencode.pid"
cat <<'EOF'
${body}
EOF
${opts.after ?? ""}
`
  );
  chmodSync(bin, 0o755);
  return bin;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Fake `opencode` that emits scripted JSONL events on `run` with optional
 * per-step delays (for progress-aware / inactivity-watchdog tests), then an
 * optional shell tail. `session export` serves the default export body.
 */
function makeTimedScriptedOpencode(opts: {
  steps: {
    delayMs?: number;
    line?: Record<string, unknown>;
    repeat?: { line: Record<string, unknown>; count: number; delayMs: number };
  }[];
  after?: string;
  ignoreTerm?: boolean;
}): string {
  const dir = join(
    tmpdir(),
    `veyra-fake-opencode-timed-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  );
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "opencode");
  const emitLine = (line: Record<string, unknown>): string =>
    `printf '%s\\n' ${shellSingleQuote(JSON.stringify(line))}`;
  const body = opts.steps
    .map((step) => {
      const parts: string[] = [];
      if (step.delayMs && step.delayMs > 0) {
        parts.push(`sleep ${(step.delayMs / 1000).toFixed(3)}`);
      }
      if (step.line) {
        parts.push(emitLine(step.line));
      }
      if (step.repeat) {
        parts.push(
          `i=0
while [ "$i" -lt ${step.repeat.count} ]; do
  sleep ${(step.repeat.delayMs / 1000).toFixed(3)}
  ${emitLine(step.repeat.line)}
  i=$((i + 1))
done`
        );
      }
      return parts.join("\n");
    })
    .filter(Boolean)
    .join("\n");
  writeFileSync(
    bin,
    `#!/bin/sh
env > "$HOME/env.dump"
echo "$@" >> "$HOME/argv.dump"
if [ "$1" = "session" ]; then
  cat <<'EOF'
${DEFAULT_EXPORT_BODY}
EOF
  exit 0
fi
${opts.ignoreTerm ? "trap '' TERM" : ""}
echo $$ > "$HOME/opencode.pid"
${body}
${opts.after ?? ""}
`
  );
  chmodSync(bin, 0o755);
  return bin;
}

function scriptedInfo(sessionID = "ses_scripted"): Record<string, unknown> {
  return { type: "info", timestamp: 1, sessionID };
}

function scriptedTool(
  id: string,
  tool: string,
  sessionID = "ses_scripted"
): Record<string, unknown> {
  return {
    type: "tool_use",
    timestamp: 2,
    sessionID,
    part: {
      id,
      sessionID,
      messageID: "msg_1",
      type: "tool",
      tool,
      state: { status: "completed", input: {}, output: "" },
    },
  };
}

function scriptedText(text = "done", sessionID = "ses_scripted"): Record<string, unknown> {
  return {
    type: "text",
    timestamp: 3,
    sessionID,
    part: { type: "text", text },
  };
}

function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    prev[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  return fn().finally(() => {
    for (const key of Object.keys(vars)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  });
}

interface RunTelemetryRow {
  status: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  tool_calls: number | null;
  edit_calls: number | null;
  first_edit_ms: number | null;
  mutation_events: number | null;
  first_mutation_ms: number | null;
  mutation_paths_json: string | null;
  error: string | null;
  commit_sha: string | null;
  usage_json: string | null;
}

function readRunTelemetry(slug: string): RunTelemetryRow | undefined {
  return getDb()
    .prepare(
      `SELECT ar.status, ar.finished_at, ar.duration_ms, ar.tool_calls,
              ar.edit_calls, ar.first_edit_ms, ar.mutation_events,
              ar.first_mutation_ms, ar.mutation_paths_json, ar.error,
              ar.commit_sha, ar.usage_json
         FROM agent_runs ar
         JOIN customization_sessions cs ON cs.id = ar.session_id
         JOIN customization_projects cp ON cp.id = cs.project_id
         JOIN organizations o ON o.id = cp.organization_id
        WHERE o.slug = ?
        ORDER BY ar.id DESC LIMIT 1`
    )
    .get(slug) as RunTelemetryRow | undefined;
}

function readActualLedgerCount(slug: string): number {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS count
         FROM session_token_ledger l
         JOIN customization_sessions cs ON cs.id = l.session_id
         JOIN customization_projects cp ON cp.id = cs.project_id
         JOIN organizations o ON o.id = cp.organization_id
        WHERE o.slug = ? AND l.kind = 'actual'`
    )
    .get(slug) as { count: number };
  return row.count;
}

const FAKE_EXPORT_USAGE = { input: 130, output: 70, total: 200 };

function expectFailureUsageRecorded(slug: string): void {
  const row = readRunTelemetry(slug);
  expect(row?.usage_json).toBeTruthy();
  expect(JSON.parse(row?.usage_json as string)).toEqual(FAKE_EXPORT_USAGE);
  expect(readActualLedgerCount(slug)).toBe(1);
}

/**
 * Fake `opencode` whose `run` output carries a session id but NO text part
 * (info line only), after dirtying the worktree without committing — the
 * implement turn that exits 0, edits, and never emits assistant text.
 */
function makeInfoOnlyOpencode(): string {
  const dir = join(tmpdir(), `veyra-fake-opencode-infoonly-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "opencode");
  writeFileSync(
    bin,
    `#!/bin/sh
env > "$HOME/env.dump"
echo "$@" >> "$HOME/argv.dump"
if [ "$1" = "session" ]; then
  cat <<'EOF'
${DEFAULT_EXPORT_BODY}
EOF
  exit 0
fi
echo change > change.txt
echo '{"type": "info", "timestamp": 1, "sessionID": "ses_fake123"}'
`
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("agent credential", () => {
  test("assertAgentCredential throws a fix-it error when the file is missing", () => {
    expect(() => assertAgentCredential(join(tmpdir(), "veyra-no-such-auth.json"))).toThrow(
      /agent credential missing.*opencode auth login/
    );
  });

  test("assertAgentCredential throws a fix-it error when the file is empty", () => {
    const p = join(tmpdir(), `veyra-empty-auth-${process.pid}.json`);
    writeFileSync(p, "  \n", "utf8");
    expect(() => assertAgentCredential(p)).toThrow(/agent credential empty.*opencode auth login/);
    rmSync(p, { force: true });
  });

  test("assertAgentCredential returns the path when a credential exists", () => {
    const p = join(tmpdir(), `veyra-good-auth-${process.pid}.json`);
    writeFileSync(p, JSON.stringify({ "opencode-go": { type: "api", key: "x" } }), "utf8");
    expect(assertAgentCredential(p)).toBe(p);
    rmSync(p, { force: true });
  });

  test("ensureAgentHome writes a scoped 0600 copy, never a symlink to host auth", () => {
    const home = ensureAgentHome("cred-link-probe");
    const dest = join(home, ".local", "share", "opencode", "auth.json");
    // Phase 2.1: the host path must not be linked or mounted — the sandbox
    // gets a private copy + env key instead.
    expect(lstatSync(dest).isSymbolicLink()).toBe(false);
    expect(readFileSync(dest, "utf8")).toContain("opencode-go");
    expect(lstatSync(dest).mode & 0o777).toBe(0o600);
    expect(agentHomeDir("cred-link-probe")).toBe(home);
  });
});

describe("agent runner", () => {
  test("opencodeBin resolves via env override with PATH fallback", () => {
    const prev = process.env.OPENCODE_BIN;
    process.env.OPENCODE_BIN = "/tmp/fake-opencode-bin";
    expect(opencodeBin()).toBe("/tmp/fake-opencode-bin");
    delete process.env.OPENCODE_BIN;
    // No machine-specific paths baked in: plain PATH lookup.
    expect(opencodeBin()).toBe("opencode");
    if (prev !== undefined) process.env.OPENCODE_BIN = prev;
  });

  test("parseRunOutput extracts the session id from JSONL", () => {
    const out = [
      '{"type": "info", "timestamp": 1, "sessionID": "ses_abc123"}',
      '{"type": "text", "timestamp": 2, "sessionID": "ses_abc123", "text": "ok"}',
      "not json noise",
    ].join("\n");
    expect(parseRunOutput(out)).toBe("ses_abc123");
  });

  test("parseRunOutput throws on error events", () => {
    const out = JSON.stringify({
      type: "error",
      sessionID: "ses_x",
      error: { message: "Model unavailable: nope" },
    });
    expect(() => parseRunOutput(out)).toThrow(/Model unavailable/);
  });

  test("parseRunOutput accepts alternate session id spellings", () => {
    expect(parseRunOutput('{"type":"info","sessionId":"ses_alt"}')).toBe("ses_alt");
    expect(parseRunOutput('{"info": {"id": "ses_nested"}}')).toBe("ses_nested");
  });

  test("parseSessionExport reads tokens and rolls children in", () => {
    const usage = parseSessionExport({
      info: { id: "ses_fake123", tokens: { input: 100, output: 50 } },
      children: [{ input: 30, output: 20 }],
      messages: [],
    });
    expect(usage).toEqual({ input: 130, output: 70, total: 200 });
  });

  test("parseSessionExport handles the real export shape", () => {
    const raw = readFileSync(
      new URL("./fixtures/session-export.json", import.meta.url),
      "utf8"
    );
    const usage = parseSessionExport(JSON.parse(raw));
    expect(usage.input).toBe(531702);
    expect(usage.output).toBe(41903);
    expect(usage.total).toBe(531702 + 41903);
  });

  // I-2: some exports report tokens.input INCLUSIVE of cache reads/writes
  // (a single demo step logged cache.read 55156 inside input and tripped
  // the ticker at the old 50k default). Cache tokens are excluded from
  // budget accounting when the export carries them that way.
  test("parseSessionExport excludes cache read/write tokens from input (I-2)", () => {
    const usage = parseSessionExport({
      info: {
        id: "ses_cache",
        tokens: { input: 60_000, output: 1_000, cache: { read: 55_156, write: 0 } },
      },
      children: [],
      messages: [],
    });
    expect(usage.input).toBe(60_000 - 55_156);
    expect(usage.output).toBe(1_000);
    expect(usage.total).toBe(60_000 - 55_156 + 1_000);
  });

  test("parseSessionExport excludes cache.write too and never goes negative (I-2)", () => {
    const usage = parseSessionExport({
      info: {
        id: "ses_cache2",
        tokens: { input: 10_000, output: 500, cache: { read: 3_000, write: 2_000 } },
      },
      children: [],
      messages: [],
    });
    expect(usage.input).toBe(5_000);
    expect(usage.total).toBe(5_500);
  });

  test("parseSessionExport keeps input when cache is reported outside input (I-2)", () => {
    // Fixture shape: cache.read (3.6M) exceeds input (531k), so input
    // cannot contain it — subtracting would corrupt real accounting.
    const usage = parseSessionExport({
      info: {
        id: "ses_cache3",
        tokens: { input: 531_702, output: 41_903, cache: { read: 3_642_717, write: 0 } },
      },
      children: [],
      messages: [],
    });
    expect(usage.input).toBe(531_702);
    expect(usage.total).toBe(531_702 + 41_903);
  });

  test("buildAgentEnv carries app creds only, never owner secrets", () => {
    process.env.BUILDER_PGPASSWORD = "super-secret-owner-pw";
    process.env.MINIO_ROOT_PASSWORD = "super-secret-minio";
    const env = buildAgentEnv("acme", "postgres://bop_app:devpassword@localhost:5440/bop_org_acme");
    expect(env.DATABASE_URL).toBe(
      "postgres://bop_app:devpassword@localhost:5440/bop_org_acme"
    );
    const dumped = JSON.stringify(env);
    expect(dumped).not.toContain("super-secret-owner-pw");
    expect(dumped).not.toContain("super-secret-minio");
    expect(env.HOME ?? "").toContain("agent-home");
    delete process.env.BUILDER_PGPASSWORD;
    delete process.env.MINIO_ROOT_PASSWORD;
  });

  test("collectChildUsage sums parent_id rows from the sandbox opencode.db", async () => {
    const Database = (await import("better-sqlite3")).default;
    const home = join(tmpdir(), `veyra-childhome-${process.pid}`);
    mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
    const db = new Database(join(home, ".local", "share", "opencode", "opencode.db"));
    db.exec(
      "CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0)"
    );
    db.exec(
      "INSERT INTO session (id, parent_id, tokens_input, tokens_output) VALUES " +
        "('ses_parent', NULL, 10, 5), ('ses_kid1', 'ses_parent', 30, 20), ('ses_kid2', 'ses_parent', 3, 2)"
    );
    db.close();
    expect(collectChildUsage(home, "ses_parent")).toEqual([
      { input: 30, output: 20 },
      { input: 3, output: 2 },
    ]);
    expect(collectChildUsage(home, "ses_missing")).toEqual([]);
    expect(collectChildUsage(join(tmpdir(), "veyra-nohome-here"), "ses_parent")).toEqual([]);
    rmSync(home, { recursive: true, force: true });
  });

  test("exportSessionUsage counts a child present inline and in db only once", async () => {
    const Database = (await import("better-sqlite3")).default;
    const home = join(tmpdir(), `veyra-duphome-${process.pid}`);
    mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
    const db = new Database(join(home, ".local", "share", "opencode", "opencode.db"));
    db.exec(
      "CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0)"
    );
    db.exec(
      "INSERT INTO session (id, parent_id, tokens_input, tokens_output) VALUES " +
        "('ses_dup', NULL, 100, 50), " +
        "('ses_k1', 'ses_dup', 30, 20), " +
        "('ses_k2', 'ses_dup', 3, 2)"
    );
    db.close();
    const prev = process.env.OPENCODE_BIN;
    process.env.OPENCODE_BIN = makeFakeOpencode(
      `{"info": {"id": "ses_dup", "tokens": {"input": 100, "output": 50}},
        "children": [{"id": "ses_k1", "input": 30, "output": 20}],
        "messages": []}`
    );
    try {
      const usage = exportSessionUsage("ses_dup", process.env, tmpdir(), home);
      // ses_k1 is inline AND a parent_id row: counted once. ses_k2 only via db.
      expect(usage).toEqual({ input: 133, output: 72, total: 205 });
    } finally {
      if (prev !== undefined) process.env.OPENCODE_BIN = prev;
      else delete process.env.OPENCODE_BIN;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("exportSessionUsage runs standalone to avoid the shared service port", () => {
    const home = join(tmpdir(), `veyra-argvhome-${process.pid}`);
    mkdirSync(home, { recursive: true });
    const prev = process.env.OPENCODE_BIN;
    process.env.OPENCODE_BIN = makeFakeOpencode();
    try {
      exportSessionUsage("ses_fake123", { ...process.env, HOME: home }, tmpdir(), home);
      expect(readFileSync(join(home, "argv.dump"), "utf8")).toContain("--standalone");
    } finally {
      if (prev !== undefined) process.env.OPENCODE_BIN = prev;
      else delete process.env.OPENCODE_BIN;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("exportSessionUsage handles >1MB exports (attachment-bearing vision sessions)", () => {
    const home = join(tmpdir(), `veyra-bighome-${process.pid}`);
    mkdirSync(home, { recursive: true });
    const prev = process.env.OPENCODE_BIN;
    // >1MB payload: review sessions inline screenshot attachments in the
    // standalone export, which used to blow the default spawnSync maxBuffer.
    const pad = "x".repeat(2 * 1024 * 1024);
    process.env.OPENCODE_BIN = makeFakeOpencode(
      `{"info": {"id": "ses_big", "tokens": {"input": 10, "output": 5}}, "children": [], "messages": [{"pad": "${pad}"}]}`
    );
    try {
      const usage = exportSessionUsage("ses_big", { ...process.env, HOME: home }, tmpdir(), home);
      expect(usage).toEqual({ input: 10, output: 5, total: 15 });
    } finally {
      if (prev !== undefined) process.env.OPENCODE_BIN = prev;
      else delete process.env.OPENCODE_BIN;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("runAgent end-to-end with fake opencode", async () => {
    const { repo, head } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    process.env.OPENCODE_BIN = makeFakeOpencode();
    try {
      const res = await runAgent({ slug: "agent-e2e", prompt: "Say ok.", budget: 100_000 });
      expect(res.sessionId).toBe("ses_fake123");
      expect(res.commitSha).toBe(head);
      expect(res.usage).toEqual({ input: 130, output: 70, total: 200 });
      // Env allowlist: the fake opencode dumped its env to the sandbox HOME.
      const dump = readFileSync(
        join(process.env.BUILDER_DATA_DIR as string, "agent-home", "agent-e2e", "env.dump"),
        "utf8"
      );
      expect(dump).toContain("DATABASE_URL=");
      expect(dump).not.toContain("BUILDER_PGPASSWORD");
    } finally {
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
    }
  }, 60_000);

  test("parseRunOutputText returns last text part", () => {
    const out = '{"type":"text","part":{"text":"first"}}\n{"type":"text","part":{"text":"{\\"ok\\":true}"}}\n';
    expect(parseRunOutputText(out)).toBe('{"ok":true}');
  });

  test("parseRunOutputText falls back to top-level text and part.text, throws when none", () => {
    expect(parseRunOutputText('{"type":"text","text":"hello"}')).toBe("hello");
    expect(parseRunOutputText('{"type":"message","part":{"text":"hi"}}')).toBe("hi");
    expect(() => parseRunOutputText('{"type":"info","sessionID":"ses_x"}\n')).toThrow(/text/);
    expect(() => parseRunOutputText("")).toThrow(/text/);
  });

  test("invalid model id is rejected before spawn", async () => {
    await expect(
      runAgent({ slug: "bad-model", prompt: "x", budget: 100_000, model: "nope" })
    ).rejects.toThrow(/invalid model id/);
  });

  test("missing --file attachment fails fast", async () => {
    await expect(
      runAgent({
        slug: "plan-missing",
        prompt: "x",
        budget: 100_000,
        role: "plan",
        files: [join(tmpdir(), "veyra-no-such-attachment-xyz.png")],
      })
    ).rejects.toThrow(/--file|not found/);
  });

  test("plan role binds worktree read-only and omits DATABASE_URL", async () => {
    const { repo, head } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    const logPath = join(tmpdir(), `veyra-bwrap-log-${process.pid}-plan.log`);
    rmSync(logPath, { force: true });
    const prevBwrap = process.env.VEYRA_SANDBOX_BWRAP;
    process.env.VEYRA_SANDBOX_BWRAP = makeLoggingBwrap(logPath);
    resetSandboxProbeCache();
    process.env.OPENCODE_BIN = makeFakeOpencode();
    try {
      const res = await runAgent({ slug: "plan-ro", prompt: "plan it", budget: 100_000, role: "plan" });
      expect(res.role).toBe("plan");
      expect(res.commitSha).toBe(head);
      expect(res.finalText).toBe("ok");
      const { path: worktree } = ensureWorktree("plan-ro");
      const lines = readFileSync(logPath, "utf8").trim().split("\n");
      // The --auto line is the agent `run` invocation (the later line is
      // the session-export sandbox).
      const runLine = lines.find((l) => l.includes("--auto"));
      expect(runLine).toBeDefined();
      expect(runLine).toContain(`--ro-bind ${worktree} ${worktree}`);
      // The usage-export sandbox (session export) binds ro too for plan —
      // no rw worktree surface anywhere in a read-only stage.
      const exportLines = lines.filter((l) => l.includes("session export"));
      expect(exportLines.length).toBeGreaterThan(0);
      for (const line of exportLines) {
        expect(line).toContain(`--ro-bind ${worktree} ${worktree}`);
        expect(line).not.toContain(`--bind ${worktree} ${worktree}`);
      }
      const dump = readFileSync(
        join(process.env.BUILDER_DATA_DIR as string, "agent-home", "plan-ro", "env.dump"),
        "utf8"
      );
      expect(dump).not.toContain("DATABASE_URL=");
    } finally {
      if (prevBwrap !== undefined) process.env.VEYRA_SANDBOX_BWRAP = prevBwrap;
      else delete process.env.VEYRA_SANDBOX_BWRAP;
      resetSandboxProbeCache();
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
      rmSync(logPath, { force: true });
    }
  }, 60_000);

  test("oversized prompts are piped via stdin instead of argv (E2BIG)", async () => {
    const { repo, head } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    process.env.OPENCODE_BIN = makeStdinCaptureOpencode();
    try {
      const prompt = `BEGIN-${"x".repeat(140_000)}-END`;
      const res = await runAgent({ slug: "plan-big-prompt", prompt, budget: 1_000_000, role: "plan" });
      expect(res.role).toBe("plan");
      expect(res.commitSha).toBe(head);
      expect(res.finalText).toBe("ok");
      const home = join(process.env.BUILDER_DATA_DIR as string, "agent-home", "plan-big-prompt");
      const argv = readFileSync(join(home, "argv.dump"), "utf8").trim().split("\n")[0];
      expect(argv).toContain("--model");
      expect(argv).not.toContain("BEGIN-");
      expect(readFileSync(join(home, "stdin.dump"), "utf8")).toBe(prompt);
    } finally {
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
    }
  }, 60_000);

  test("files are passed as --file before the prompt", async () => {
    const { repo } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    const png = join(tmpdir(), `veyra-shot-${process.pid}.png`);
    writeFileSync(png, "fake-png");
    process.env.OPENCODE_BIN = makeFakeOpencode();
    try {
      // Create the iteration row first: agent_runs.iteration_id is an FK.
      ensureDbSession("review-files", 100_000);
      const orgId = (
        getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get("review-files") as {
          id: number;
        }
      ).id;
      const iterationId = (
        getDb()
          .prepare("INSERT INTO customization_iterations (organization_id) VALUES (?) RETURNING id")
          .get(orgId) as { id: number }
      ).id;
      const res = await runAgent({
        slug: "review-files",
        prompt: "review it",
        budget: 100_000,
        role: "review",
        files: [png],
        iterationId,
        attempt: 1,
      });
      expect(res.role).toBe("review");
      expect(res.finalText).toBe("ok");
      // First argv.dump line is the `run` invocation (append-mode dump).
      const home = join(process.env.BUILDER_DATA_DIR as string, "agent-home", "review-files");
      const runLine = readFileSync(join(home, "argv.dump"), "utf8").trim().split("\n")[0];
      // Attachments are copied into the sandbox home (the only bound rw
      // surface besides the worktree) — host paths under data/reviews do
      // not exist inside bwrap, so opencode must receive the staged path.
      const staged = join(home, ".veyra-evidence", `veyra-shot-${process.pid}.png`);
      expect(runLine).toContain(`--file ${staged}`);
      expect(runLine).not.toContain(`--file ${png}`);
      expect(readFileSync(staged, "utf8")).toBe("fake-png");
      expect(runLine.indexOf("--file")).toBeLessThan(runLine.lastIndexOf("review it"));
      expect(runLine.endsWith("review it")).toBe(true);
      // Review gets its rw screenshot dir, created before spawn.
      expect(
        existsSync(join(dataDir(), "reviews", String(iterationId), "attempt-1"))
      ).toBe(true);
      const row = getDb()
        .prepare(
          "SELECT iteration_id, stage, model, attempt FROM agent_runs WHERE iteration_id = ? ORDER BY id DESC LIMIT 1"
        )
        .get(iterationId) as
        | { iteration_id: number; stage: string; model: string; attempt: number }
        | undefined;
      expect(row?.iteration_id).toBe(iterationId);
      // The stage/model/attempt columns (migration 000009) are populated
      // statically — stage defaults to the role, model to the role default.
      expect(row?.stage).toBe("review");
      expect(row?.model).toBe("opencode-go/deepseek-v4.1-flash");
      expect(row?.attempt).toBe(1);
    } finally {
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
      rmSync(png, { force: true });
    }
  }, 60_000);

  test("plan role asserts HEAD unchanged", async () => {
    // A real bwrap plan run cannot commit (ro-bind), so this exercises the
    // HEAD assertion via the direct fallback (bwrap unavailable +
    // VEYRA_SANDBOX=off is the only path that runs unsandboxed) with a
    // committing fake binary.
    const { repo } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    const prevSandbox = process.env.VEYRA_SANDBOX;
    const prevBwrap = process.env.VEYRA_SANDBOX_BWRAP;
    process.env.VEYRA_SANDBOX = "off";
    process.env.VEYRA_SANDBOX_BWRAP = "/nonexistent-veyra/bwrap-nope";
    resetSandboxProbeCache();
    process.env.OPENCODE_BIN = makeMutatingOpencode();
    try {
      await expect(
        runAgent({ slug: "plan-head", prompt: "x", budget: 100_000, role: "plan" })
      ).rejects.toThrow(/HEAD|mutated/);
    } finally {
      if (prevSandbox !== undefined) process.env.VEYRA_SANDBOX = prevSandbox;
      else delete process.env.VEYRA_SANDBOX;
      if (prevBwrap !== undefined) process.env.VEYRA_SANDBOX_BWRAP = prevBwrap;
      else delete process.env.VEYRA_SANDBOX_BWRAP;
      resetSandboxProbeCache();
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
    }
  }, 60_000);

  test("plan run scopes credential to the resolved planner provider, not the implement model", async () => {
    const { repo } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    // Two-provider host auth fixture, found via $HOME (hostAuthPath seam).
    const hostHome = join(tmpdir(), `veyra-hosthome-${process.pid}-plancred`);
    const authDir = join(hostHome, ".local", "share", "opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, "auth.json"),
      JSON.stringify({
        "opencode-go": { type: "api", key: "implement-key" },
        openrouter: { type: "api", key: "planner-key" },
      })
    );
    const prevHome = process.env.HOME;
    const prevAgentModel = process.env.BUILDER_AGENT_MODEL;
    process.env.HOME = hostHome;
    process.env.BUILDER_AGENT_MODEL = "opencode-go/muse-ember-1.1-free";
    process.env.OPENCODE_BIN = makeFakeOpencode();
    try {
      const res = await runAgent({
        slug: "plan-cred",
        prompt: "plan it",
        budget: 100_000,
        role: "plan",
        model: "openrouter/z-ai/glm-5.3",
      });
      expect(res.role).toBe("plan");
      const scoped = readFileSync(
        join(agentHomeDir("plan-cred"), ".local", "share", "opencode", "auth.json"),
        "utf8"
      );
      expect(scoped).toContain("openrouter");
      expect(scoped).toContain("planner-key");
      expect(scoped).not.toContain("implement-key");
      const dump = readFileSync(
        join(process.env.BUILDER_DATA_DIR as string, "agent-home", "plan-cred", "env.dump"),
        "utf8"
      );
      expect(dump).toContain("OPENROUTER_API_KEY=planner-key");
      expect(dump).not.toContain("OPENCODE_GO_API_KEY=");
    } finally {
      if (prevHome !== undefined) process.env.HOME = prevHome;
      else delete process.env.HOME;
      if (prevAgentModel !== undefined) process.env.BUILDER_AGENT_MODEL = prevAgentModel;
      else delete process.env.BUILDER_AGENT_MODEL;
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
      rmSync(hostHome, { recursive: true, force: true });
    }
  }, 60_000);

  test("implement run with no text part still commits and returns empty finalText", async () => {
    const { repo, head } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    process.env.OPENCODE_BIN = makeInfoOnlyOpencode();
    try {
      const res = await runAgent({ slug: "impl-info-only", prompt: "edit it", budget: 100_000 });
      expect(res.role).toBe("implement");
      expect(res.finalText).toBe("");
      // The dirty edit is committed on behalf (implement behavior unchanged).
      expect(res.commitSha).not.toBe(head);
      expect(res.usage).toEqual({ input: 130, output: 70, total: 200 });
      const { path: worktree } = ensureWorktree("impl-info-only");
      const status = execFileSync("git", ["status", "--porcelain"], {
        cwd: worktree,
        encoding: "utf8",
      }).trim();
      expect(status).toBe("");
    } finally {
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
    }
  }, 60_000);

  test("plan run with no text part still fails (text required for read-only stages)", async () => {
    const { repo } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    process.env.OPENCODE_BIN = makeInfoOnlyOpencode();
    try {
      await expect(
        runAgent({ slug: "plan-info-only", prompt: "plan it", budget: 100_000, role: "plan" })
      ).rejects.toThrow(/no assistant text/);
    } finally {
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
    }
  }, 60_000);

  test("runAgent rejects a corrupted/standalone worktree before spawning the agent", async () => {
    const { repo } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    process.env.OPENCODE_BIN = makeFakeOpencode();
    try {
      const { path: worktree } = ensureWorktree("agent-standalone-pre");
      rmSync(join(worktree, ".git"), { recursive: true, force: true });
      execFileSync("git", ["init", "-q"], { cwd: worktree });
      execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: worktree });
      execFileSync("git", ["config", "user.name", "t"], { cwd: worktree });
      execFileSync("git", ["commit", "--allow-empty", "-qm", "root"], { cwd: worktree });
      const root = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();

      await expect(
        runAgent({ slug: "agent-standalone-pre", prompt: "edit it", budget: 100_000 })
      ).rejects.toThrow(/invalid worktree git state/);
      await expect(
        runAgent({ slug: "agent-standalone-pre", prompt: "edit it", budget: 100_000 })
      ).rejects.toThrow(new RegExp(`standalone root commit ${root}|standalone`));
      // The agent fake never ran: no argv dump was written into its home.
      expect(
        existsSync(join(process.env.BUILDER_DATA_DIR as string, "agent-home", "agent-standalone-pre", "argv.dump"))
      ).toBe(false);
    } finally {
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
    }
  }, 60_000);

  test("runAgent rejects post-run standalone repository/root commit before returning a commit SHA", async () => {
    const { repo } = makeFixtureRepo();
    process.env.VEYRA_PATH = repo;
    const prevSandbox = process.env.VEYRA_SANDBOX;
    const prevBwrap = process.env.VEYRA_SANDBOX_BWRAP;
    process.env.VEYRA_SANDBOX = "off";
    process.env.VEYRA_SANDBOX_BWRAP = "/nonexistent-veyra/bwrap-nope";
    resetSandboxProbeCache();
    process.env.OPENCODE_BIN = makeStandaloneRepoOpencode();
    try {
      const { path: worktree } = ensureWorktree("agent-standalone-post");
      let caught: unknown;
      try {
        await runAgent({ slug: "agent-standalone-post", prompt: "edit it", budget: 100_000 });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/invalid worktree git state/);
      expect((caught as Error).message).toMatch(/standalone|root commit/);
      // The worktree really was converted into a standalone repo with a root commit.
      const root = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
      const parents = execFileSync("git", ["rev-list", "--parents", "-n", "1", root], {
        cwd: worktree,
        encoding: "utf8",
      }).trim();
      expect(parents.split(/\s+/)).toHaveLength(1);
      // Run telemetry records the failure.
      const row = getDb()
        .prepare("SELECT status, error FROM agent_runs ORDER BY id DESC LIMIT 1")
        .get() as { status: string; error: string | null } | undefined;
      expect(row?.status).toBe("failed");
      expect(row?.error).toMatch(/standalone|invalid worktree git state/);
    } finally {
      if (prevSandbox !== undefined) process.env.VEYRA_SANDBOX = prevSandbox;
      else delete process.env.VEYRA_SANDBOX;
      if (prevBwrap !== undefined) process.env.VEYRA_SANDBOX_BWRAP = prevBwrap;
      else delete process.env.VEYRA_SANDBOX_BWRAP;
      resetSandboxProbeCache();
      delete process.env.VEYRA_PATH;
      delete process.env.OPENCODE_BIN;
    }
  }, 60_000);
});

describe("agent stream parser and guard config", () => {
  test("parseToolCallEvent reads the real opencode tool_use JSONL shape", () => {
    const out = [
      '{"type":"step_start","timestamp":1,"sessionID":"ses_x","part":{"id":"msg1","sessionID":"ses_x","messageID":"m1","type":"step-start"}}',
      '{"type":"tool_use","timestamp":2,"sessionID":"ses_x","part":{"id":"call_bash","sessionID":"ses_x","messageID":"m1","type":"tool","tool":"bash","state":{"status":"completed","input":{"command":"ls"},"output":"ok"}}}',
      '{"type":"tool_use","timestamp":3,"sessionID":"ses_x","part":{"id":"call_write","sessionID":"ses_x","messageID":"m1","type":"tool","tool":"write","state":{"status":"completed","input":{"filePath":"a.ts"},"output":""}}}',
      '{"type":"text","timestamp":4,"sessionID":"ses_x","part":{"type":"text","text":"I used edit, write, patch and apply_patch"}}',
      '{"type":"step_finish","timestamp":5,"sessionID":"ses_x","part":{"type":"step-finish","reason":"stop"}}',
    ];
    const tools = out
      .map((line) => parseToolCallEvent(JSON.parse(line)))
      .filter((t): t is NonNullable<typeof t> => t !== null);
    expect(tools).toEqual([
      { id: "call_bash", name: "bash", isEdit: false },
      { id: "call_write", name: "write", isEdit: true },
    ]);
    // Assistant text mentioning tool names is never a tool call.
    expect(
      parseToolCallEvent({
        type: "text",
        text: "apply_patch write edit",
        part: { type: "text", text: "apply_patch" },
      })
    ).toBeNull();
    expect(parseToolCallEvent({ type: "text", tool: "edit" })).toBeNull();
    expect(parseToolCallEvent({ type: "step_start", part: { type: "step-start" } })).toBeNull();
  });

  test("parseToolCallEvent accepts alternate spellings and namespaced edit tools", () => {
    expect(parseToolCallEvent({ type: "tool_use", id: "c1", name: "apply_patch" })).toEqual({
      id: "c1",
      name: "apply_patch",
      isEdit: true,
    });
    expect(parseToolCallEvent({ type: "tool_call", part: { toolName: "read" } })).toEqual({
      name: "read",
      isEdit: false,
    });
    expect(parseToolCallEvent({ part: { type: "tool", tool: "mcp__fs__write_file" } })).toEqual({
      name: "mcp__fs__write_file",
      isEdit: true,
    });
    expect(isEditToolName("Patch")).toBe(true);
    expect(isEditToolName("str_replace_editor")).toBe(true);
    expect(isEditToolName("bash")).toBe(false);
    expect(isEditToolName("read")).toBe(false);
    expect(isEditToolName("editor")).toBe(false);
  });

  test("guard config env resolvers use defaults, allow 0 to disable, ignore invalid", () => {
    expect(maxToolCallsBeforeEdit({})).toBe(60);
    expect(maxToolCallsBeforeEdit({ BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "7" })).toBe(7);
    expect(maxToolCallsBeforeEdit({ BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0" })).toBe(0);
    expect(maxToolCallsBeforeEdit({ BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "-1" })).toBe(60);
    expect(maxToolCallsBeforeEdit({ BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "nope" })).toBe(60);
    expect(stagnationMs({})).toBe(180_000);
    expect(stagnationMs({ BUILDER_STAGNATION_MS: "1234" })).toBe(1234);
    expect(stagnationMs({ BUILDER_STAGNATION_MS: "0" })).toBe(0);
    expect(stagnationMs({ BUILDER_STAGNATION_MS: "-5" })).toBe(180_000);
    expect(usagePollIntervalMs({})).toBe(15_000);
    expect(usagePollIntervalMs({ BUILDER_USAGE_POLL_MS: "2500" })).toBe(2500);
    expect(usagePollIntervalMs({ BUILDER_USAGE_POLL_MS: "0" })).toBe(15_000);
    expect(usagePollIntervalMs({ BUILDER_USAGE_POLL_MS: "-1" })).toBe(15_000);
    expect(usagePollIntervalMs({ BUILDER_USAGE_POLL_MS: "abc" })).toBe(15_000);
    expect(reviewIdleTimeoutMs({})).toBe(240_000);
    expect(reviewIdleTimeoutMs({ BUILDER_REVIEW_IDLE_TIMEOUT_MS: "1234" })).toBe(1234);
    expect(reviewIdleTimeoutMs({ BUILDER_REVIEW_IDLE_TIMEOUT_MS: "0" })).toBe(0);
    expect(reviewIdleTimeoutMs({ BUILDER_REVIEW_IDLE_TIMEOUT_MS: "-1" })).toBe(240_000);
    expect(reviewIdleTimeoutMs({ BUILDER_REVIEW_IDLE_TIMEOUT_MS: "abc" })).toBe(240_000);
    expect(reviewMaxToolCalls({})).toBe(DEFAULT_REVIEW_MAX_TOOL_CALLS);
    expect(reviewMaxToolCalls({ BUILDER_REVIEW_MAX_TOOL_CALLS: "4" })).toBe(4);
    expect(reviewMaxToolCalls({ BUILDER_REVIEW_MAX_TOOL_CALLS: "0" })).toBe(0);
    expect(reviewMaxToolCalls({ BUILDER_REVIEW_MAX_TOOL_CALLS: "-1" })).toBe(
      DEFAULT_REVIEW_MAX_TOOL_CALLS
    );
    expect(reviewMaxToolCalls({ BUILDER_REVIEW_MAX_TOOL_CALLS: "abc" })).toBe(
      DEFAULT_REVIEW_MAX_TOOL_CALLS
    );
  });
});

describe("agent guardrails and telemetry", () => {
  test("persists live activity and timeout budget while the agent turn is still running", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeTimedScriptedOpencode({
          steps: [
            { delayMs: 400, line: scriptedInfo("ses_live_activity") },
            { delayMs: 400, line: scriptedText("ok", "ses_live_activity") },
          ],
        }),
        BUILDER_STAGNATION_MS: "0",
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
      },
      async () => {
        ensureDbSession("live-activity", 100_000);
        const orgId = (
          getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get("live-activity") as {
            id: number;
          }
        ).id;
        const iterationId = (
          getDb()
            .prepare("INSERT INTO customization_iterations (organization_id) VALUES (?) RETURNING id")
            .get(orgId) as { id: number }
        ).id;
        const readLive = () =>
          getDb()
            .prepare(
              `SELECT status, created_at, last_activity_at, timeout_ms
               FROM agent_runs WHERE iteration_id = ? ORDER BY id DESC LIMIT 1`
            )
            .get(iterationId) as
            | {
                status: string | null;
                created_at: string;
                last_activity_at: string | null;
                timeout_ms: number | null;
              }
            | undefined;

        const runPromise = runAgent({
          slug: "live-activity",
          prompt: "edit it",
          budget: 100_000,
          role: "plan",
          iterationId,
          attempt: 2,
          timeoutMs: 123_456,
        });
        try {
          let initial: ReturnType<typeof readLive>;
          for (let i = 0; i < 100; i++) {
            initial = readLive();
            if (initial) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          expect(initial?.status).toBe("running");
          expect(initial?.timeout_ms).toBe(123_456);
          expect(initial?.last_activity_at).toMatch(/Z$/);

          // The first streamed JSONL event arrives ~400ms after spawn while
          // the process is still running; the activity stamp must advance.
          let live: ReturnType<typeof readLive>;
          for (let i = 0; i < 100; i++) {
            live = readLive();
            if (
              live?.status === "running" &&
              live.last_activity_at &&
              Date.parse(live.last_activity_at) > Date.parse(initial!.last_activity_at!)
            ) {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          expect(live?.status).toBe("running");
          expect(Date.parse(live!.last_activity_at!)).toBeGreaterThan(
            Date.parse(initial!.last_activity_at!)
          );

          const res = await runPromise;
          expect(res.role).toBe("plan");
          const done = readLive();
          expect(done).toMatchObject({
            status: "success",
            timeout_ms: 123_456,
          });
          expect(done?.last_activity_at).toMatch(/Z$/);
        } finally {
          await runPromise.catch(() => {});
        }
      }
    );
  }, 60_000);

  test("records success telemetry and counts tools/edits from streamed JSONL", async () => {
    const { repo, head } = makeFixtureRepo();
    const before = Date.now();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [
            scriptedInfo("ses_tel_ok"),
            {
              type: "text",
              timestamp: 1,
              sessionID: "ses_tel_ok",
              part: { type: "text", text: "I will edit/write/patch the files" },
            },
            scriptedTool("call_bash", "bash", "ses_tel_ok"),
            scriptedTool("call_write", "write", "ses_tel_ok"),
            scriptedText("ok", "ses_tel_ok"),
          ],
        }),
      },
      async () => {
        const res = await runAgent({
          slug: "telemetry-success",
          prompt: "edit it",
          budget: 100_000,
        });
        expect(res.sessionId).toBe("ses_tel_ok");
        expect(res.commitSha).toBe(head);
        const row = readRunTelemetry("telemetry-success");
        expect(row).toBeDefined();
        expect(row?.status).toBe("success");
        expect(row?.tool_calls).toBe(2);
        expect(row?.edit_calls).toBe(1);
        expect(row?.first_edit_ms).not.toBeNull();
        expect(row?.first_edit_ms as number).toBeGreaterThanOrEqual(0);
        expect(row?.first_edit_ms as number).toBeLessThanOrEqual(row?.duration_ms as number);
        expect(row?.duration_ms as number).toBeGreaterThanOrEqual(0);
        expect(row?.finished_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
        expect(Date.parse(row?.finished_at as string)).toBeGreaterThanOrEqual(before);
        expect(row?.error).toBeNull();
        expect(row?.commit_sha).toBe(head);
      }
    );
  }, 60_000);

  test("counts shell-driven file mutations even when no edit tool was invoked", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        BUILDER_MUTATION_POLL_MS: "60000",
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [
            scriptedInfo("ses_shell_mutation"),
            scriptedTool("call_bash", "bash", "ses_shell_mutation"),
            scriptedText("done", "ses_shell_mutation"),
          ],
          after: "echo shell-mutated > README.md",
        }),
      },
      async () => {
        await runAgent({
          slug: "shell-mutation",
          prompt: "edit via shell",
          budget: 100_000,
        });
        const row = readRunTelemetry("shell-mutation");
        expect(row?.status).toBe("success");
        expect(row?.tool_calls).toBe(1);
        expect(row?.mutation_events).toBe(1);
        expect(row?.first_mutation_ms).not.toBeNull();
        expect(row?.edit_calls).toBe(1);
        expect(row?.first_edit_ms).not.toBeNull();
        expect(JSON.parse(row?.mutation_paths_json ?? "[]")).toContain("README.md");
      }
    );
  }, 60_000);

  test("implement stagnation count guard kills early and records stagnation telemetry", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [
            scriptedInfo("ses_stag_count"),
            scriptedTool("c1", "bash", "ses_stag_count"),
            scriptedTool("c2", "read", "ses_stag_count"),
            scriptedTool("c3", "grep", "ses_stag_count"),
          ],
          after: "sleep 30",
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "2",
        BUILDER_STAGNATION_MS: "0",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({
            slug: "stagnation-count",
            prompt: "edit it",
            budget: 100_000,
            timeoutMs: 10_000,
          })
        ).rejects.toThrow(/^agent stagnation:.*3 tool calls without an edit.*tool_calls=3.*elapsed_ms=\d+/);
        expect(Date.now() - started).toBeLessThan(5_000);
        const row = readRunTelemetry("stagnation-count");
        expect(row?.status).toBe("stagnation");
        expect(row?.tool_calls).toBe(3);
        expect(row?.edit_calls).toBe(0);
        expect(row?.first_edit_ms).toBeNull();
        expect(row?.error).toMatch(/^agent stagnation:/);
        expect(row?.finished_at).toMatch(/Z$/);
        expect(row?.duration_ms as number).toBeGreaterThanOrEqual(0);
        expectFailureUsageRecorded("stagnation-count");
      }
    );
  }, 60_000);

  test("implement no-edit time guard fails fast without waiting for wall timeout", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [scriptedInfo("ses_stag_time"), scriptedTool("c1", "bash", "ses_stag_time")],
          after: "sleep 30",
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "250",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({
            slug: "stagnation-time",
            prompt: "edit it",
            budget: 100_000,
            timeoutMs: 10_000,
          })
        ).rejects.toThrow(
          /^agent stagnation: no edit within 250ms.*tool_calls=\d+.*edit_calls=0.*elapsed_ms=\d+/
        );
        expect(Date.now() - started).toBeLessThan(5_000);
        const row = readRunTelemetry("stagnation-time");
        expect(row?.status).toBe("stagnation");
        expect(row?.tool_calls).not.toBeNull();
        expect(row?.edit_calls).toBe(0);
        expect(row?.first_edit_ms).toBeNull();
        expect(row?.error).toMatch(/^agent stagnation: no edit within 250ms/);
      }
    );
  }, 60_000);

  test("implement stagnation guard is progress-aware: new tool events refresh the no-edit deadline", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeTimedScriptedOpencode({
          steps: [
            { line: scriptedInfo("ses_progress") },
            { line: scriptedTool("c1", "bash", "ses_progress") },
            { delayMs: 120, line: scriptedTool("c2", "read", "ses_progress") },
            { delayMs: 120, line: scriptedTool("c3", "grep", "ses_progress") },
            { delayMs: 120, line: scriptedTool("c4", "bash", "ses_progress") },
            { delayMs: 120, line: scriptedTool("c5", "read", "ses_progress") },
            { delayMs: 120, line: scriptedTool("c6", "write", "ses_progress") },
            { line: scriptedText("ok", "ses_progress") },
          ],
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "350",
      },
      async () => {
        const started = Date.now();
        const res = await runAgent({
          slug: "stagnation-progress",
          prompt: "edit it",
          budget: 100_000,
          timeoutMs: 10_000,
        });
        expect(Date.now() - started).toBeGreaterThan(350);
        expect(res.sessionId).toBe("ses_progress");
        expect(res.finalText).toBe("ok");
        const row = readRunTelemetry("stagnation-progress");
        expect(row?.status).toBe("success");
        expect(row?.tool_calls).toBe(6);
        expect(row?.edit_calls).toBe(1);
        expect(row?.first_edit_ms).not.toBeNull();
        expect(row?.first_edit_ms as number).toBeGreaterThanOrEqual(500);
      }
    );
  }, 60_000);

  test("implement no-edit guard still kills after progress stops", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeTimedScriptedOpencode({
          steps: [
            { line: scriptedInfo("ses_stall_after") },
            { line: scriptedTool("c1", "bash", "ses_stall_after") },
            { delayMs: 200, line: scriptedTool("c2", "read", "ses_stall_after") },
          ],
          after: "sleep 30",
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "350",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({
            slug: "stagnation-stall-after",
            prompt: "edit it",
            budget: 100_000,
            timeoutMs: 10_000,
          })
        ).rejects.toThrow(
          /^agent stagnation: no edit within 350ms.*tool_calls=\d+.*edit_calls=0.*elapsed_ms=\d+/
        );
        const elapsed = Date.now() - started;
        // The second tool call arrived ~200ms in and refreshed the 350ms
        // deadline; killing at ~550ms proves the reset (old fixed-from-start
        // timer killed at ~350ms).
        expect(elapsed).toBeGreaterThanOrEqual(450);
        expect(elapsed).toBeLessThan(5_000);
        const row = readRunTelemetry("stagnation-stall-after");
        expect(row?.status).toBe("stagnation");
        expect(row?.tool_calls).toBe(2);
        expect(row?.edit_calls).toBe(0);
        expect(row?.first_edit_ms).toBeNull();
        expect(row?.error).toMatch(/^agent stagnation: no edit within 350ms/);
      }
    );
  }, 60_000);

  test("implement stagnation guard ignores duplicate tool-call IDs (no progress refresh)", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeTimedScriptedOpencode({
          steps: [
            { line: scriptedInfo("ses_dup_id") },
            { line: scriptedTool("dup-1", "bash", "ses_dup_id") },
            // Keep re-sending the same tool-call id faster than the budget.
            // Only a NEW deduplicated tool event may refresh the deadline, so
            // the run must still stagnation-kill instead of reaching wall timeout.
            {
              repeat: {
                line: scriptedTool("dup-1", "bash", "ses_dup_id"),
                count: 20,
                delayMs: 100,
              },
            },
          ],
          after: "sleep 30",
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "300",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({
            slug: "stagnation-duplicate-id",
            prompt: "edit it",
            budget: 100_000,
            timeoutMs: 2_500,
          })
        ).rejects.toThrow(
          /^agent stagnation: no edit within 300ms.*tool_calls=1.*edit_calls=0.*elapsed_ms=\d+/
        );
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(200);
        expect(elapsed).toBeLessThan(2_000);
        const row = readRunTelemetry("stagnation-duplicate-id");
        expect(row?.status).toBe("stagnation");
        expect(row?.tool_calls).toBe(1);
        expect(row?.edit_calls).toBe(0);
        expect(row?.first_edit_ms).toBeNull();
        expect(row?.error).toMatch(/^agent stagnation: no edit within 300ms/);
      }
    );
  }, 60_000);

  test("implement stagnation guard ignores non-tool JSON events (no progress refresh)", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeTimedScriptedOpencode({
          steps: [
            { line: scriptedInfo("ses_non_tool") },
            { line: scriptedTool("real-1", "read", "ses_non_tool") },
            // Non-tool events (text/info/step boundaries) are not tool
            // progress and must not keep the no-edit deadline alive.
            {
              repeat: {
                line: {
                  type: "text",
                  timestamp: 5,
                  sessionID: "ses_non_tool",
                  part: { type: "text", text: "still exploring, no edit yet" },
                },
                count: 20,
                delayMs: 100,
              },
            },
          ],
          after: "sleep 30",
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "300",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({
            slug: "stagnation-non-tool",
            prompt: "edit it",
            budget: 100_000,
            timeoutMs: 2_500,
          })
        ).rejects.toThrow(
          /^agent stagnation: no edit within 300ms.*tool_calls=1.*edit_calls=0.*elapsed_ms=\d+/
        );
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(200);
        expect(elapsed).toBeLessThan(2_000);
        const row = readRunTelemetry("stagnation-non-tool");
        expect(row?.status).toBe("stagnation");
        expect(row?.tool_calls).toBe(1);
        expect(row?.edit_calls).toBe(0);
        expect(row?.first_edit_ms).toBeNull();
        expect(row?.error).toMatch(/^agent stagnation: no edit within 300ms/);
      }
    );
  }, 60_000);

  test("review inactivity watchdog kills a silent review as a timeout", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeTimedScriptedOpencode({
          steps: [{ line: scriptedInfo("ses_review_silent") }],
          after: "sleep 30",
        }),
        BUILDER_REVIEW_IDLE_TIMEOUT_MS: "300",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({
            slug: "review-idle-silent",
            prompt: "review it",
            budget: 100_000,
            role: "review",
            timeoutMs: 2_500,
          })
        ).rejects.toThrow(/^review idle timeout: no OpenCode event for 300ms/);
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(150);
        expect(elapsed).toBeLessThan(1_800);
        const row = readRunTelemetry("review-idle-silent");
        expect(row?.status).toBe("timeout");
        expect(row?.error).toMatch(/^review idle timeout: no OpenCode event for 300ms/);
        expect(row?.tool_calls).toBe(0);
        expect(row?.edit_calls).toBe(0);
        expect(row?.first_edit_ms).toBeNull();
        expect(row?.finished_at).toMatch(/Z$/);
        expect(row?.duration_ms as number).toBeGreaterThanOrEqual(0);
        expectFailureUsageRecorded("review-idle-silent");
      }
    );
  }, 60_000);

  test("review inactivity watchdog is refreshed by periodic OpenCode events (and ignores implement guards)", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeTimedScriptedOpencode({
          steps: [
            { line: scriptedInfo("ses_review_alive") },
            { delayMs: 120, line: scriptedTool("r1", "bash", "ses_review_alive") },
            { delayMs: 120, line: scriptedTool("r2", "read", "ses_review_alive") },
            { delayMs: 120, line: scriptedTool("r3", "grep", "ses_review_alive") },
            { delayMs: 120, line: scriptedText("review done", "ses_review_alive") },
          ],
        }),
        BUILDER_REVIEW_IDLE_TIMEOUT_MS: "350",
        // Plan/review stay read-only: implement stagnation guards must not fire.
        BUILDER_STAGNATION_MS: "100",
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "1",
      },
      async () => {
        const started = Date.now();
        const res = await runAgent({
          slug: "review-idle-periodic",
          prompt: "review it",
          budget: 100_000,
          role: "review",
          timeoutMs: 10_000,
        });
        expect(Date.now() - started).toBeGreaterThan(350);
        expect(res.role).toBe("review");
        expect(res.finalText).toBe("review done");
        const row = readRunTelemetry("review-idle-periodic");
        expect(row?.status).toBe("success");
        expect(row?.tool_calls).toBe(3);
        expect(row?.edit_calls).toBe(0);
      }
    );
  }, 60_000);

  test("review tool-call budget kills an over-budget vision review and records telemetry", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [
            scriptedInfo("ses_review_budget"),
            scriptedTool("r1", "bash", "ses_review_budget"),
            scriptedTool("r2", "read", "ses_review_budget"),
            scriptedTool("r3", "grep", "ses_review_budget"),
          ],
          after: "sleep 30",
        }),
        BUILDER_REVIEW_MAX_TOOL_CALLS: "2",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({
            slug: "review-tool-budget",
            prompt: "review it",
            budget: 100_000,
            role: "review",
            timeoutMs: 10_000,
          })
        ).rejects.toThrow(
          /^review tool-call budget exceeded: 3 tool calls \(BUILDER_REVIEW_MAX_TOOL_CALLS=2\)/
        );
        expect(Date.now() - started).toBeLessThan(5_000);
        const row = readRunTelemetry("review-tool-budget");
        expect(row?.status).toBe("stagnation");
        expect(row?.tool_calls).toBe(3);
        expect(row?.edit_calls).toBe(0);
        expect(row?.error).toMatch(/^review tool-call budget exceeded:/);
        expect(row?.finished_at).toMatch(/Z$/);
        expectFailureUsageRecorded("review-tool-budget");
      }
    );
  }, 60_000);

  test("implement is not killed by the review inactivity watchdog", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeTimedScriptedOpencode({
          steps: [
            { line: scriptedInfo("ses_impl_slow") },
            { line: scriptedTool("c1", "bash", "ses_impl_slow") },
            { delayMs: 500, line: scriptedTool("c2", "write", "ses_impl_slow") },
            { line: scriptedText("ok", "ses_impl_slow") },
          ],
        }),
        BUILDER_REVIEW_IDLE_TIMEOUT_MS: "100",
        BUILDER_STAGNATION_MS: "0",
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
      },
      async () => {
        const res = await runAgent({
          slug: "review-watchdog-not-implement",
          prompt: "edit it",
          budget: 100_000,
          timeoutMs: 10_000,
        });
        expect(res.sessionId).toBe("ses_impl_slow");
        expect(res.finalText).toBe("ok");
        const row = readRunTelemetry("review-watchdog-not-implement");
        expect(row?.status).toBe("success");
        expect(row?.edit_calls).toBe(1);
      }
    );
  }, 60_000);

  test("review idle timeout env 0 disables watchdog and keeps wall-clock timeout", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeTimedScriptedOpencode({
          steps: [{ line: scriptedInfo("ses_review_wall") }],
          after: "sleep 30",
        }),
        BUILDER_REVIEW_IDLE_TIMEOUT_MS: "0",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({
            slug: "review-idle-disabled",
            prompt: "review it",
            budget: 100_000,
            role: "review",
            timeoutMs: 250,
          })
        ).rejects.toThrow(/wall-clock timeout/);
        expect(Date.now() - started).toBeLessThan(4_000);
        const row = readRunTelemetry("review-idle-disabled");
        expect(row?.status).toBe("timeout");
        expect(row?.error).toMatch(/wall-clock timeout/);
      }
    );
  }, 60_000);

  test("stagnation kill escalates SIGTERM to SIGKILL and reaps the process group", async () => {
    const { repo } = makeFixtureRepo();
    const slug = "stagnation-escalate";
    const pidPath = join(agentHomeDir(slug), "opencode.pid");
    rmSync(pidPath, { force: true });
    try {
      await withEnv(
        {
          VEYRA_PATH: repo,
          OPENCODE_BIN: makeScriptedOpencode({
            lines: [
              scriptedInfo("ses_stag_esc"),
              scriptedTool("c1", "bash", "ses_stag_esc"),
            ],
            after: "sleep 30",
            ignoreTerm: true,
          }),
          VEYRA_SANDBOX: "off",
          VEYRA_SANDBOX_BWRAP: "/nonexistent-veyra/bwrap-nope",
          BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
          BUILDER_STAGNATION_MS: "100",
        },
        async () => {
          resetSandboxProbeCache();
          const started = Date.now();
          await expect(
            runAgent({
              slug,
              prompt: "edit it",
              budget: 100_000,
              timeoutMs: 10_000,
            })
          ).rejects.toThrow(/^agent stagnation:/);
          const elapsed = Date.now() - started;
          // TERM is ignored, so the SIGKILL escalation (1s grace) must land.
          expect(elapsed).toBeGreaterThanOrEqual(800);
          expect(elapsed).toBeLessThan(6_000);
          const pid = Number(readFileSync(pidPath, "utf8").trim());
          expect(pid).toBeGreaterThan(0);
          let alive = true;
          try {
            process.kill(pid, 0);
          } catch {
            alive = false;
          }
          expect(alive).toBe(false);
          const row = readRunTelemetry(slug);
          expect(row?.status).toBe("stagnation");
          expect(row?.error).toMatch(/^agent stagnation:/);
        }
      );
    } finally {
      resetSandboxProbeCache();
      rmSync(pidPath, { force: true });
    }
  }, 60_000);

  test("plan role is read-only and never stagnation-killed", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [
            scriptedInfo("ses_plan_ok"),
            scriptedTool("c1", "bash", "ses_plan_ok"),
            scriptedTool("c2", "read", "ses_plan_ok"),
            scriptedTool("c3", "grep", "ses_plan_ok"),
            scriptedText("plan done", "ses_plan_ok"),
          ],
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "1",
        BUILDER_STAGNATION_MS: "100",
      },
      async () => {
        const res = await runAgent({
          slug: "plan-guard-off",
          prompt: "plan it",
          budget: 100_000,
          role: "plan",
        });
        expect(res.finalText).toBe("plan done");
        const row = readRunTelemetry("plan-guard-off");
        expect(row?.status).toBe("success");
        expect(row?.tool_calls).toBe(3);
        expect(row?.edit_calls).toBe(0);
        expect(row?.first_edit_ms).toBeNull();
        expect(row?.error).toBeNull();
      }
    );
  }, 60_000);

  test("env 0 disables both implement stagnation guards", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [
            scriptedInfo("ses_guard_off"),
            scriptedTool("c1", "bash", "ses_guard_off"),
            scriptedTool("c2", "read", "ses_guard_off"),
            scriptedTool("c3", "grep", "ses_guard_off"),
            scriptedTool("c4", "edit", "ses_guard_off"),
            scriptedText("ok", "ses_guard_off"),
          ],
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "0",
      },
      async () => {
        const res = await runAgent({
          slug: "guards-disabled",
          prompt: "edit it",
          budget: 100_000,
        });
        expect(res.sessionId).toBe("ses_guard_off");
        const row = readRunTelemetry("guards-disabled");
        expect(row?.status).toBe("success");
        expect(row?.tool_calls).toBe(4);
        expect(row?.edit_calls).toBe(1);
        expect(row?.first_edit_ms).not.toBeNull();
      }
    );
  }, 60_000);

  test("role timeout env controls wall timeout and records timeout telemetry", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [scriptedInfo("ses_timeout"), scriptedTool("c1", "bash", "ses_timeout")],
          after: "sleep 30",
        }),
        BUILDER_IMPLEMENT_TIMEOUT_MS: "250",
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "0",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({ slug: "telemetry-timeout", prompt: "edit it", budget: 100_000 })
        ).rejects.toThrow(/wall-clock timeout/);
        expect(Date.now() - started).toBeLessThan(5_000);
        const row = readRunTelemetry("telemetry-timeout");
        expect(row?.status).toBe("timeout");
        expect(row?.error).toMatch(/wall-clock timeout/);
        expect(row?.finished_at).toMatch(/Z$/);
        expect(row?.duration_ms as number).toBeGreaterThanOrEqual(0);
        expect(row?.tool_calls).not.toBeNull();
        expect(row?.edit_calls).toBe(0);
        expectFailureUsageRecorded("telemetry-timeout");
      }
    );
  }, 60_000);

  test("explicit timeoutMs wins over role timeout env", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [scriptedInfo("ses_explicit_timeout")],
          after: "sleep 30",
        }),
        BUILDER_IMPLEMENT_TIMEOUT_MS: "60000",
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "0",
      },
      async () => {
        const started = Date.now();
        await expect(
          runAgent({
            slug: "explicit-timeout",
            prompt: "edit it",
            budget: 100_000,
            timeoutMs: 150,
          })
        ).rejects.toThrow(/wall-clock timeout/);
        expect(Date.now() - started).toBeLessThan(4_000);
        const row = readRunTelemetry("explicit-timeout");
        expect(row?.status).toBe("timeout");
      }
    );
  }, 60_000);

  test("non-zero exit records failed status, duration, counts, and session usage", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [
            scriptedInfo("ses_nonzero"),
            scriptedTool("c1", "bash", "ses_nonzero"),
            scriptedTool("c2", "edit", "ses_nonzero"),
          ],
          after: "exit 3",
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "0",
      },
      async () => {
        const before = Date.now();
        await expect(
          runAgent({
            slug: "telemetry-nonzero",
            prompt: "edit it",
            budget: 100_000,
            timeoutMs: 10_000,
          })
        ).rejects.toThrow(/opencode run exited 3/);
        const row = readRunTelemetry("telemetry-nonzero");
        expect(row?.status).toBe("failed");
        expect(row?.error).toMatch(/opencode run exited 3/);
        expect(row?.tool_calls).toBe(2);
        expect(row?.edit_calls).toBe(1);
        expect(row?.duration_ms as number).toBeGreaterThanOrEqual(0);
        expect(row?.finished_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
        expect(Date.parse(row?.finished_at as string)).toBeGreaterThanOrEqual(before);
        expectFailureUsageRecorded("telemetry-nonzero");
      }
    );
  }, 60_000);

  test("failure-path telemetry export failure never masks the primary error", async () => {
    const { repo } = makeFixtureRepo();
    await withEnv(
      {
        VEYRA_PATH: repo,
        OPENCODE_BIN: makeScriptedOpencode({
          lines: [scriptedInfo("ses_export_fail"), scriptedTool("c1", "bash", "ses_export_fail")],
          after: "sleep 30",
          exportFails: true,
        }),
        BUILDER_MAX_TOOL_CALLS_BEFORE_EDIT: "0",
        BUILDER_STAGNATION_MS: "0",
      },
      async () => {
        await expect(
          runAgent({
            slug: "telemetry-export-fail",
            prompt: "edit it",
            budget: 100_000,
            timeoutMs: 200,
          })
        ).rejects.toThrow(/wall-clock timeout/);
        const row = readRunTelemetry("telemetry-export-fail");
        expect(row?.status).toBe("timeout");
        expect(row?.error).toMatch(/wall-clock timeout/);
        expect(row?.tool_calls).toBe(1);
        expect(row?.edit_calls).toBe(0);
        expect(row?.duration_ms as number).toBeGreaterThanOrEqual(0);
        expect(row?.finished_at).toMatch(/Z$/);
        expect(JSON.parse(row?.usage_json ?? "{}")).toEqual({});
        expect(readActualLedgerCount("telemetry-export-fail")).toBe(0);
      }
    );
  }, 60_000);
});

describe("ensureCommitted (agent commit fallback)", () => {
  function tmpRepo(): { dir: string; head: string } {
    const dir = join(tmpdir(), `veyra-commit-fallback-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "a.txt"), "baseline\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "baseline"], { cwd: dir });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    return { dir, head };
  }

  const env = (): NodeJS.ProcessEnv => ({ ...process.env });

  test("clean tree at the same HEAD: returns HEAD, creates no commit", () => {
    const { dir, head } = tmpRepo();
    try {
      expect(ensureCommitted(dir, env())).toBe(head);
      const n = execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
      expect(n).toBe("1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dirty tree at the same HEAD: commits the edits and returns the new SHA", () => {
    const { dir, head } = tmpRepo();
    try {
      writeFileSync(join(dir, "a.txt"), "changed\n");
      writeFileSync(join(dir, "b.txt"), "new\n");
      const sha = ensureCommitted(dir, env());
      expect(sha).not.toBe(head);
      const status = execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).trim();
      expect(status).toBe("");
      const shown = execFileSync("git", ["show", `${sha}:a.txt`], { cwd: dir, encoding: "utf8" });
      expect(shown).toContain("changed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("HEAD already moved: returns the new HEAD untouched", () => {
    const { dir, head } = tmpRepo();
    try {
      writeFileSync(join(dir, "a.txt"), "agent commit\n");
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-qm", "agent"], { cwd: dir });
      const moved = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
      expect(ensureCommitted(dir, env())).toBe(moved);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("HEAD moved AND tree dirty: leftovers are committed too (no preview/prod skew)", () => {
    const { dir } = tmpRepo();
    try {
      // Agent commits its main edit, then keeps editing and exits dirty:
      // the recorded SHA must include the leftovers, or preview (live
      // worktree build) and release (frozen-SHA clean checkout) diverge.
      writeFileSync(join(dir, "a.txt"), "agent commit\n");
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-qm", "agent"], { cwd: dir });
      const agentHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
      writeFileSync(join(dir, "a.txt"), "leftover edit\n");
      writeFileSync(join(dir, "c.txt"), "leftover new file\n");
      const sha = ensureCommitted(dir, env());
      expect(sha).not.toBe(agentHead);
      const status = execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).trim();
      expect(status).toBe("");
      expect(execFileSync("git", ["show", `${sha}:a.txt`], { cwd: dir, encoding: "utf8" })).toContain("leftover edit");
      expect(execFileSync("git", ["show", `${sha}:c.txt`], { cwd: dir, encoding: "utf8" })).toContain("leftover new file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
