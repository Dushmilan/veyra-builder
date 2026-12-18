import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Phase 2.1 sandbox hardening: least-privilege wrapper for agent children.
 *
 * Layers (outermost first):
 *   1. systemd-run --user --scope (BEST-EFFORT grouping only, OFF by default —
 *      see sandboxScopePrefix). The user manager in this env is `degraded`
 *      and MemoryMax on --user scopes is NOT enforced (a 2GiB hog under
 *      MemoryMax=50M survives), so scopes give visibility, not limits.
 *   2. prlimit: RLIMIT_AS / RLIMIT_CPU / RLIMIT_NPROC. RLIMIT_AS *is*
 *      enforced (a 2GiB hog under --as=200M dies, host unaffected) and is
 *      the real memory backstop here.
 *   3. bwrap user namespace: --unshare-pid --die-with-parent, read-only
 *      /usr + /etc/ssl, tmpfs /tmp, ONLY the org worktree + per-run home
 *      bound rw (worktree ro / extra binds only via SandboxTarget opt-in).
 *      The host auth.json is never bound; the parent reads it and
 *      injects a scoped copy + env key (single-key behavior preserved).
 *   4. Network: VEYRA_SANDBOX_NET=off (default) keeps host networking so the
 *      agent can reach the model provider + npm registry. =restricted adds
 *      bwrap --unshare-net (full blackout incl. loopback — verified
 *      ECONNREFUSED to a live 127.0.0.1 listener). A netns + CONNECT-proxy
 *      allowlist (provider + registry.npmjs.org only) is future work, not
 *      in this task.
 *   5. Process-group kill: agent children spawn detached (own pgid) and both
 *      the wall-clock timeout and the token-budget ticker kill(-pgid).
 *
 * IMPORTANT bwrap details learned empirically in this env (uid 1000,
 * bubblewrap 0.11.0, merged-/usr Ubuntu):
 * - The new root starts EMPTY: you must --ro-bind /usr /usr AND recreate
 *   the merged-usr symlinks (--symlink usr/bin /bin, usr/lib /lib,
 *   usr/lib64 /lib64, usr/sbin /sbin) or even /bin/true is ENOENT.
 * - NEVER pass --new-session: it setsid's the child out of our pgid and
 *   group-kill would miss it.
 * - --nproc must stay comfortably above the UID's live task count
 *   (RLIMIT_NPROC counts threads; this dev box runs ~2.4k). Lowering it to
 *   1024–2048 makes bwrap's userns creation fail with EAGAIN ("Resource
 *   temporarily unavailable"). sandboxNproc() clamps to the hard limit and
 *   omits the flag when no safe value exists.
 */

export type SandboxNetMode = "open" | "restricted";

/** Network posture: `restricted` only when explicitly opted in. */
export function sandboxNetMode(env: NodeJS.ProcessEnv = process.env): SandboxNetMode {
  return env.VEYRA_SANDBOX_NET === "restricted" ? "restricted" : "open";
}

/**
 * Explicit operator opt-out of the bwrap namespace: `VEYRA_SANDBOX=off`.
 * This is the ONLY path that may run a command unsandboxed (direct argv,
 * prlimit still applied, loudly logged — see buildSandboxArgv). Without
 * it, an unavailable bwrap FAILS CLOSED instead of silently spawning the
 * agent on the host with full filesystem access and the operator HOME.
 */
export function sandboxOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VEYRA_SANDBOX === "off";
}

export function bwrapBin(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.VEYRA_SANDBOX_BWRAP;
  return v !== undefined && v.length > 0 ? v : "bwrap";
}

let bwrapCache: boolean | null = null;
/** Tests reset this via resetSandboxProbeCache(). */
export function resetSandboxProbeCache(): void {
  bwrapCache = null;
  scopeCache = null;
}

/** True when `bwrap --version` runs (userns path usable). */
export function bwrapAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (bwrapCache !== null) return bwrapCache;
  try {
    const r = spawnSync(bwrapBin(env), ["--version"], { encoding: "utf8", timeout: 10_000 });
    bwrapCache = r.status === 0;
  } catch {
    bwrapCache = false;
  }
  return bwrapCache;
}

let scopeCache: boolean | null = null;
/**
 * Best-effort probe: can we create a --user scope? (Grouping only — NOT
 * enforcement. See module doc: MemoryMax is a no-op in this env.)
 * Opt-in via VEYRA_SANDBOX_SCOPE=on; default off to avoid an extra process
 * layer between the ticker and the agent.
 */
export function systemdScopeUsable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.VEYRA_SANDBOX_SCOPE !== "on") return false;
  if (scopeCache !== null) return scopeCache;
  try {
    const r = spawnSync("systemd-run", ["--user", "--scope", "--", "true"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    scopeCache = r.status === 0;
  } catch {
    scopeCache = false;
  }
  return scopeCache;
}

// ---------------------------------------------------------------------------
// Scoped credential: host auth.json is read IN THE PARENT only. The sandbox
// gets a 0600 per-run copy plus an env key — the host path is never bound.
// ---------------------------------------------------------------------------

export interface ScopedCredential {
  provider: string;
  key: string;
}

/** Host path of the operator's opencode credential file (parent side only). */
export function hostAuthPath(): string {
  return join(homedir(), ".local", "share", "opencode", "auth.json");
}

/** Provider id for a `provider/model` spec (BUILDER_AGENT_MODEL shape). */
export function providerForModel(model: string): string {
  const slash = model.indexOf("/");
  const p = (slash >= 0 ? model.slice(0, slash) : model).trim();
  return p.length > 0 ? p : "opencode-go";
}

/**
 * Read + parse the host auth.json in the parent. Keeps single-key behavior:
 * prefers the entry for the configured model provider, else the first entry
 * with a non-empty key. Throws the same fix-it error shape as
 * assertAgentCredential for missing/empty files.
 */
export function readHostCredential(
  model: string = process.env.BUILDER_AGENT_MODEL ?? "opencode-go/deepseek-v4.1-flash",
  source: string = hostAuthPath()
): ScopedCredential {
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
  let doc: unknown;
  try {
    doc = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`agent credential at ${source} is not valid JSON — re-run \`opencode auth login\``);
  }
  const entries = Object.entries((doc ?? {}) as Record<string, unknown>);
  const want = providerForModel(model);
  const pick = (name: string): ScopedCredential | null => {
    for (const [k, v] of entries) {
      if (k !== name) continue;
      const key =
        typeof v === "string"
          ? v
          : typeof (v as { key?: unknown } | null)?.key === "string"
            ? ((v as { key: string }).key as string)
            : "";
      if (key.length > 0) return { provider: k, key };
    }
    return null;
  };
  const exact = pick(want);
  if (exact) return exact;
  for (const [k, v] of entries) {
    const key =
      typeof v === "string"
        ? v
        : typeof (v as { key?: unknown } | null)?.key === "string"
          ? ((v as { key: string }).key as string)
          : "";
    if (key.length > 0) return { provider: k, key };
  }
  throw new Error(`agent credential at ${source} has no usable API key — re-run \`opencode auth login\``);
}

/**
 * Write the scoped per-run credential copy (0600, NOT a symlink) into the
 * sandbox home. Same single-provider shape the host file uses, so rotation
 * takes effect on the next run and no stale copy is ever shared across orgs.
 *
 * The destination is unlinked first: pre-2.1 homes hold `auth.json` as a
 * SYMLINK to the host credential, and writing that path without unlinking
 * would write THROUGH the link, overwriting the host file (I-4). `rmSync`
 * on a symlink removes the link itself, never its target.
 */
export function writeScopedCredential(home: string, cred: ScopedCredential): string {
  const dir = join(home, ".local", "share", "opencode");
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, "auth.json");
  rmSync(dest, { force: true });
  writeFileSync(dest, JSON.stringify({ [cred.provider]: { type: "api", key: cred.key } }), {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(dest, 0o600);
  } catch {
    // Best effort (e.g. odd umask/fs); content is already written.
  }
  return dest;
}

/**
 * Env passthrough for the sandboxed proc. The auth.json copy above is the
 * authoritative credential today (opencode resolves provider auth from it);
 * OPENCODE_GO_API_KEY-style injection is the forward path and costs nothing.
 * Only the entry for the model provider is injected — never the whole file.
 */
export function credentialEnvAdditions(cred: ScopedCredential): Record<string, string> {
  const upper = cred.provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const out: Record<string, string> = {};
  if (upper.length > 0) out[`${upper}_API_KEY`] = cred.key;
  return out;
}

// ---------------------------------------------------------------------------
// Resource limits (prlimit prefix + scope grouping + RSS guard).
// ---------------------------------------------------------------------------

export interface SandboxLimits {
  /** RLIMIT_AS bytes. Default 8GiB. */
  asBytes: number;
  /** RLIMIT_CPU seconds. Default 1800. 0 = omit. */
  cpuSec: number;
  /** RLIMIT_NPROC. Resolved via sandboxNproc(); null = omit (unsafe here). */
  nproc: number | null;
  /** RLIMIT_RSS bytes. 0/null = omit (largely unenforced on modern kernels). */
  rssBytes: number;
}

function numEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.length === 0) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Hard RLIMIT_NPROC ceiling for this process (null when unreadable). */
export function nprocHardLimit(): number | null {
  try {
    const r = spawnSync("prlimit", ["--raw", "--noheadings", "--output=HARD", "--nproc"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const n = Number((r.stdout ?? "").toString().trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Safe --nproc value or null (omit the flag). Must fit under the hard limit
 * (non-root cannot raise it) while staying well above live task usage —
 * empirically bwrap userns creation EAGAINs below ~2x the UID task count.
 */
export function sandboxNproc(
  env: NodeJS.ProcessEnv = process.env,
  hard: number | null = nprocHardLimit()
): number | null {
  const want = Math.max(1, Math.floor(numEnv(env, "VEYRA_SANDBOX_NPROC", 32768)));
  if (hard === null) return want >= 4096 ? want : null;
  const clamped = Math.min(want, hard);
  return clamped >= 4096 ? clamped : null;
}

export function sandboxLimits(env: NodeJS.ProcessEnv = process.env): SandboxLimits {
  return {
    asBytes: Math.floor(numEnv(env, "VEYRA_SANDBOX_AS_BYTES", 8 * 1024 ** 3)),
    cpuSec: Math.floor(numEnv(env, "VEYRA_SANDBOX_CPU_SEC", 1800)),
    nproc: sandboxNproc(env),
    rssBytes: Math.floor(numEnv(env, "VEYRA_SANDBOX_RSS_BYTES", 0)),
  };
}

/** prlimit prefix argv (["prlimit", flags..., "--"] or [] when nothing to set). */
export function prlimitPrefix(limits: SandboxLimits): string[] {
  const out: string[] = [];
  if (limits.asBytes > 0) out.push(`--as=${limits.asBytes}`);
  if (limits.cpuSec > 0) out.push(`--cpu=${limits.cpuSec}`);
  if (limits.nproc !== null && limits.nproc > 0) out.push(`--nproc=${limits.nproc}`);
  if (limits.rssBytes > 0) out.push(`--rss=${limits.rssBytes}`);
  return out.length > 0 ? ["prlimit", ...out, "--"] : [];
}

/** systemd scope grouping prefix (best-effort only) or []. */
export function systemdScopePrefix(
  limits: SandboxLimits,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (!systemdScopeUsable(env)) return [];
  const args = ["systemd-run", "--user", "--scope", "--collect"];
  // Grouping only: MemoryMax on --user scopes is NOT enforced in this env
  // (verified: a 2GiB hog survives MemoryMax=50M), so this is visibility,
  // not a limit. Real enforcement is prlimit + the RSS guard.
  args.push(`-pMemoryMax=${limits.asBytes}`);
  args.push("--");
  return args;
}

// ---------------------------------------------------------------------------
// bwrap argv.
// ---------------------------------------------------------------------------

export interface SandboxTarget {
  /** Org worktree, bound rw at the same path (ro when worktreeReadOnly). */
  worktree: string;
  /** Per-run sandbox HOME, bound rw at the same path. */
  home: string;
  /** Host path of the binary to execute inside the sandbox. */
  command: string;
  /** Args for the command (NOT including argv[0]). */
  cmdArgs: string[];
  /** Bind the worktree --ro-bind instead of --bind. Default false. */
  worktreeReadOnly?: boolean;
  /** Extra paths bound rw at the same path, after home. Default []. */
  extraRwBinds?: string[];
  /** Extra paths bound ro at the same path, after the worktree, before home. Default []. */
  extraRoBinds?: string[];
  net?: SandboxNetMode;
  /**
   * Exact environment for the inner proc. Emitted as --clearenv + --setenv
   * (bwrap otherwise inherits the parent environ wholesale, which would
   * leak host secrets past the agent.ts allowlist). Typed as a plain record
   * (not ProcessEnv: Next augments that with a required NODE_ENV).
   */
  sandboxEnv?: Record<string, string | undefined>;
}

export interface SandboxArgv {
  /** "bwrap" when namespaced; "direct" ONLY under the VEYRA_SANDBOX=off opt-in. */
  wrapper: "bwrap" | "direct";
  /** Full spawn argv (argv[0] = executable). */
  argv: string[];
}

/** Resolve a command to a bindable absolute host path (handles PATH lookup). */
export function resolveCommandPath(cmd: string): string | null {
  try {
    if (cmd.includes("/")) return realpathSync(cmd);
    const r = spawnSync("sh", ["-c", `command -v ${JSON.stringify(cmd)}`], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const p = (r.stdout ?? "").toString().trim().split("\n")[0] ?? "";
    if (!p) return null;
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** Extra read-only system paths bound when present (TLS, DNS, users, git). */
const OPTIONAL_RO_BINDS = [
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/host.conf",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/group",
  "/etc/gitconfig",
  "/etc/gitattributes",
] as const;

/**
 * Build the sandboxed argv for one command. Bind surface, by design:
 * ro /usr (+ merged-usr symlinks), ro system files above, worktree (rw, or
 * ro when worktreeReadOnly), extraRoBinds (ro), rw home, extraRwBinds (rw),
 * tmpfs /tmp, ro dir of the command binary (+ node runtime dir when the
 * command is a script). Everything else — other org worktrees, the data
 * dir, the host auth.json — is simply absent from the namespace.
 */
export function buildSandboxArgv(
  target: SandboxTarget,
  env: NodeJS.ProcessEnv = process.env
): SandboxArgv {
  const net = target.net ?? sandboxNetMode(env);
  const cmdPath = resolveCommandPath(target.command);
  if (!bwrapAvailable(env) || cmdPath === null) {
    // Fail closed (I-3): without bwrap there is no namespace, no --clearenv,
    // and the allowlisted sandboxEnv would be dropped by the outer spawn —
    // the command would run on the host with the operator HOME/auth. The
    // only sanctioned escape is the explicit VEYRA_SANDBOX=off opt-in,
    // which logs loudly; sandboxedArgv still applies prlimit there.
    if (sandboxOff(env)) {
      console.warn(
        "WARNING: VEYRA_SANDBOX=off — running UNSANDBOXED (no bwrap namespace; prlimit only, host filesystem/HOME visible). Set VEYRA_SANDBOX unset and install bubblewrap to restore isolation."
      );
      return { wrapper: "direct", argv: [target.command, ...target.cmdArgs] };
    }
    const why = cmdPath === null
      ? `cannot resolve command ${JSON.stringify(target.command)} to an absolute path`
      : "bwrap unavailable";
    throw new Error(
      `${why} — refusing to run ${JSON.stringify(target.command)} unsandboxed (install bubblewrap, or explicitly opt out with VEYRA_SANDBOX=off)`
    );
  }
  const args: string[] = [
    "--unshare-pid",
    "--die-with-parent",
    "--clearenv",
  ];
  if (target.sandboxEnv) {
    for (const [k, v] of Object.entries(target.sandboxEnv)) {
      if (v !== undefined) args.push("--setenv", k, v);
    }
  }
  args.push(
    "--ro-bind",
    "/usr",
    "/usr",
    "--symlink",
    "usr/bin",
    "/bin",
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--symlink",
    "usr/sbin",
    "/sbin",
    "--symlink",
    "usr/lib32",
    "/lib32",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp"
  );
  for (const p of OPTIONAL_RO_BINDS) {
    if (existsSync(p)) args.push("--ro-bind", p, p);
  }
  // Command binary (and its containing dir, so script interpreters and
  // sibling runtimes resolve — e.g. node under ~/.nvm for shims).
  args.push("--ro-bind", cmdPath, cmdPath);
  const cmdDir = dirname(cmdPath);
  if (cmdDir !== "/usr/bin" && cmdDir !== "/usr/sbin" && existsSync(cmdDir)) {
    args.push("--ro-bind", cmdDir, cmdDir);
  }
  // A script command (#!/bin/sh, #!/usr/bin/env node) needs its interpreter:
  // bind the current node runtime dir too when it lives outside /usr.
  try {
    const nodePath = realpathSync(process.execPath);
    if (!nodePath.startsWith("/usr/") && existsSync(dirname(nodePath))) {
      args.push("--ro-bind", dirname(nodePath), dirname(nodePath));
    }
  } catch {
    // Non-fatal: non-node commands don't need this.
  }
  args.push(target.worktreeReadOnly ? "--ro-bind" : "--bind", target.worktree, target.worktree);
  // Linked-worktree metadata is a host gitfile pointing outside the sandbox.
  // Re-bind it read-only over the rw worktree bind so an agent cannot delete
  // or replace it with a standalone `git init` repository.
  if (!target.worktreeReadOnly) {
    const gitEntry = join(target.worktree, ".git");
    try {
      if (lstatSync(gitEntry).isFile()) args.push("--ro-bind", gitEntry, gitEntry);
    } catch {
      // Missing .git is handled fail-closed by the pre-run worktree guard.
    }
  }
  for (const p of target.extraRoBinds ?? []) args.push("--ro-bind", p, p);
  args.push("--bind", target.home, target.home);
  for (const p of target.extraRwBinds ?? []) args.push("--bind", p, p);
  if (net === "restricted") args.push("--unshare-net");
  return { wrapper: "bwrap", argv: [bwrapBin(env), ...args, cmdPath, ...target.cmdArgs] };
}

/**
 * Full launch prefix: [systemd-run ...] [prlimit ...] [bwrap ...] — composed
 * here so agent.ts stays thin. Returns argv for spawn/spawnSync.
 */
export function sandboxedArgv(
  target: SandboxTarget,
  env: NodeJS.ProcessEnv = process.env
): SandboxArgv {
  const inner = buildSandboxArgv(target, env);
  if (inner.wrapper === "direct") {
    // Retained fallback (VEYRA_SANDBOX=off only): prlimit still applies.
    const limits = sandboxLimits(env);
    return { wrapper: "direct", argv: [...prlimitPrefix(limits), ...inner.argv] };
  }
  const limits = sandboxLimits(env);
  const rest = inner.argv.slice(1); // drop bare "bwrap"; prefixes re-add it
  return {
    wrapper: "bwrap",
    argv: [...systemdScopePrefix(limits, env), ...prlimitPrefix(limits), bwrapBin(env), ...rest],
  };
}

// ---------------------------------------------------------------------------
// Process-group kill + peak-RSS guard (cgroup-less memory backstop).
// ---------------------------------------------------------------------------

/**
 * Kill a whole process group (agent children spawn detached, so pid is the
 * pgid leader). Falls back to a direct pid kill for non-detached processes
 * (e.g. unit tests that spawn without `detached: true`). Returns true when a
 * signal was delivered.
 */
export function killProcessGroup(pid: number, sig: NodeJS.Signals = "SIGKILL"): boolean {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  }
}

/** Resident bytes of one pid (null when unreadable/exited). */
export function rssOf(pid: number): number | null {
  try {
    const raw = readFileSync(`/proc/${pid}/status`, "utf8");
    const line = raw.split("\n").find((l) => l.startsWith("VmRSS:"));
    if (!line) return null;
    const kb = Number(line.split(/\s+/)[1]);
    return Number.isFinite(kb) ? kb * 1024 : null;
  } catch {
    return null;
  }
}

function pgrpOf(pid: number): number | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8").trim();
    const after = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
    // fields after comm: state(1) ppid(2) pgrp(3) ...
    const pgrp = Number(after[2]);
    return Number.isFinite(pgrp) ? pgrp : null;
  } catch {
    return null;
  }
}

/** Sum of RSS over every live process in the group (best-effort). */
export function groupRss(pgid: number): number | null {
  let total = 0;
  let seen = 0;
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return null;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pgrpOf(pid) !== pgid) continue;
    const rss = rssOf(pid);
    if (rss !== null) {
      total += rss;
      seen += 1;
    }
  }
  return seen > 0 ? total : null;
}

/**
 * cgroup-less memory backstop: poll group RSS every `intervalMs` and
 * SIGKILL the whole group past `maxBytes`. Complements RLIMIT_AS (which the
 * kernel enforces per-process); this one sees the whole tree. Returns stop().
 */
export function startRssGuard(
  pgid: number,
  maxBytes: number,
  intervalMs = 5000
): () => void {
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    let total: number | null;
    try {
      total = groupRss(pgid);
    } catch {
      return;
    }
    if (total === null) {
      stopped = true;
      clearInterval(timer);
      return;
    }
    if (total >= maxBytes) {
      killProcessGroup(pgid, "SIGKILL");
      stopped = true;
      clearInterval(timer);
    }
  }, Math.max(250, intervalMs));
  if (typeof (timer as unknown as { unref?: () => void }).unref === "function") {
    (timer as unknown as { unref: () => void }).unref();
  }
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
