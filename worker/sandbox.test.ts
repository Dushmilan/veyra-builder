import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  bwrapAvailable,
  buildSandboxArgv,
  credentialEnvAdditions,
  groupRss,
  killProcessGroup,
  providerForModel,
  readHostCredential,
  resetSandboxProbeCache,
  rssOf,
  sandboxLimits,
  sandboxNetMode,
  sandboxedArgv,
  startRssGuard,
  writeScopedCredential,
} from "../lib/sandbox";
import { pollUsageAndEnforce } from "../lib/tokens";

const HAS_BWRAP = bwrapAvailable();
const describeSandbox = HAS_BWRAP ? describe : describe.skip;

function mkScratch(tag: string): { root: string; work: string; home: string } {
  const root = join(tmpdir(), `veyra-sandbox-${tag}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  const work = join(root, "work");
  const home = join(root, "home");
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, work, home };
}

/** Run a command through the full wrapper (prlimit + bwrap). */
function runBoxed(opts: {
  work: string;
  home: string;
  command: string;
  cmdArgs: string[];
  sandboxEnv: Record<string, string | undefined>;
  net?: "open" | "restricted";
  env?: NodeJS.ProcessEnv;
  timeout?: number;
}): { status: number | null; stdout: string; stderr: string } {
  const boxed = sandboxedArgv(
    {
      worktree: opts.work,
      home: opts.home,
      command: opts.command,
      cmdArgs: opts.cmdArgs,
      net: opts.net ?? "open",
      sandboxEnv: opts.sandboxEnv,
    },
    opts.env ?? process.env
  );
  expect(boxed.wrapper).toBe("bwrap");
  const outer = { PATH: process.env.PATH ?? "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv;
  const r = spawnSync(boxed.argv[0], boxed.argv.slice(1), {
    env: outer,
    cwd: opts.work,
    encoding: "utf8",
    timeout: opts.timeout ?? 30_000,
  });
  return { status: r.status, stdout: (r.stdout ?? "").toString(), stderr: (r.stderr ?? "").toString() };
}

describe("sandbox config", () => {
  const prevNet = process.env.VEYRA_SANDBOX_NET;
  const prevScope = process.env.VEYRA_SANDBOX_SCOPE;
  beforeEach(() => {
    delete process.env.VEYRA_SANDBOX_NET;
    delete process.env.VEYRA_SANDBOX_SCOPE;
  });
  afterEach(() => {
    if (prevNet === undefined) delete process.env.VEYRA_SANDBOX_NET;
    else process.env.VEYRA_SANDBOX_NET = prevNet;
    if (prevScope === undefined) delete process.env.VEYRA_SANDBOX_SCOPE;
    else process.env.VEYRA_SANDBOX_SCOPE = prevScope;
  });

  test("net mode defaults to open, opt-in restricted", () => {
    expect(sandboxNetMode()).toBe("open");
    expect(sandboxNetMode({ ...process.env, VEYRA_SANDBOX_NET: "restricted" })).toBe("restricted");
    expect(sandboxNetMode({ ...process.env, VEYRA_SANDBOX_NET: "weird" })).toBe("open");
  });

  test("provider id parsed from model spec", () => {
    expect(providerForModel("opencode-go/muse-ember-1.1-free")).toBe("opencode-go");
    expect(providerForModel("anthropic/claude")).toBe("anthropic");
    expect(providerForModel("")).toBe("opencode-go");
  });

  test("credential env injects only the provider key var", () => {
    const add = credentialEnvAdditions({ provider: "opencode-go", key: "k123" });
    expect(add).toEqual({ OPENCODE_GO_API_KEY: "k123" });
  });

  test("limits carry prlimit-relevant defaults", () => {
    const l = sandboxLimits({ ...process.env });
    expect(l.asBytes).toBeGreaterThan(0);
    expect(l.cpuSec).toBeGreaterThan(0);
    // null (=omit) is a valid safe answer on tiny boxes; a number must be sane.
    expect(l.nproc === null || l.nproc >= 4096).toBe(true);
  });

  test("limits honor env overrides", () => {
    const l = sandboxLimits({
      ...process.env,
      VEYRA_SANDBOX_AS_BYTES: "123456",
      VEYRA_SANDBOX_CPU_SEC: "77",
    });
    expect(l.asBytes).toBe(123456);
    expect(l.cpuSec).toBe(77);
  });
});

describe("scoped credential (parent side)", () => {
  test("readHostCredential prefers the model provider, keeps single key", () => {
    const p = join(tmpdir(), `veyra-cred-${process.pid}.json`);
    writeFileSync(
      p,
      JSON.stringify({ other: { type: "api", key: "nope" }, "opencode-go": { type: "api", key: "yes" } }),
      "utf8"
    );
    try {
      expect(readHostCredential("opencode-go/m", p)).toEqual({ provider: "opencode-go", key: "yes" });
      expect(readHostCredential("unknown/m", p).key).toBe("nope");
    } finally {
      rmSync(p, { force: true });
    }
  });

  test("readHostCredential rejects missing/empty/keyless files", () => {
    expect(() => readHostCredential("opencode-go/m", join(tmpdir(), "veyra-nope-auth.json"))).toThrow(
      /missing.*opencode auth login/
    );
    const empty = join(tmpdir(), `veyra-empty-${process.pid}.json`);
    writeFileSync(empty, "\n", "utf8");
    expect(() => readHostCredential("opencode-go/m", empty)).toThrow(/empty.*opencode auth login/);
    const keyless = join(tmpdir(), `veyra-keyless-${process.pid}.json`);
    writeFileSync(keyless, JSON.stringify({ "opencode-go": { type: "oauth" } }), "utf8");
    expect(() => readHostCredential("opencode-go/m", keyless)).toThrow(/no usable API key/);
    rmSync(empty, { force: true });
    rmSync(keyless, { force: true });
  });

  test("writeScopedCredential is a 0600 copy, never a symlink", () => {
    const home = join(tmpdir(), `veyra-schome-${process.pid}`);
    mkdirSync(home, { recursive: true });
    try {
      const dest = writeScopedCredential(home, { provider: "opencode-go", key: "k" });
      expect(lstatSync(dest).isSymbolicLink()).toBe(false);
      expect(JSON.parse(readFileSync(dest, "utf8"))).toEqual({
        "opencode-go": { type: "api", key: "k" },
      });
      expect(lstatSync(dest).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("writeScopedCredential replaces a pre-existing symlink instead of writing through it (I-4)", () => {
    // Pre-2.1 homes hold auth.json as a symlink to the HOST credential.
    // Writing through it would overwrite the host file with the scoped
    // single-key JSON (and chmod the host file). The link must be replaced.
    const root = join(tmpdir(), `veyra-slink-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    const home = join(root, "home");
    const hostAuth = join(root, "host-auth.json");
    const hostBytes = JSON.stringify({
      "opencode-go": { type: "api", key: "host-key" },
      anthropic: { type: "api", key: "host-second-provider" },
    });
    const dir = join(home, ".local", "share", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(hostAuth, hostBytes, "utf8");
    symlinkSync(hostAuth, join(dir, "auth.json"));
    try {
      const dest = writeScopedCredential(home, { provider: "opencode-go", key: "scoped-k" });
      expect(lstatSync(dest).isSymbolicLink()).toBe(false);
      expect(JSON.parse(readFileSync(dest, "utf8"))).toEqual({
        "opencode-go": { type: "api", key: "scoped-k" },
      });
      expect(lstatSync(dest).mode & 0o777).toBe(0o600);
      // Host credential untouched — both providers intact.
      expect(readFileSync(hostAuth, "utf8")).toBe(hostBytes);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("bwrap unavailable fails closed (I-3)", () => {
  const NO_BWRAP = "/nonexistent-veyra/bwrap-nope";
  afterEach(() => {
    resetSandboxProbeCache();
  });

  test("buildSandboxArgv throws when bwrap is unavailable and no opt-in is set", () => {
    resetSandboxProbeCache();
    const env: NodeJS.ProcessEnv = { ...process.env, VEYRA_SANDBOX_BWRAP: NO_BWRAP };
    delete env.VEYRA_SANDBOX;
    expect(() =>
      buildSandboxArgv(
        { worktree: "/tmp", home: "/tmp", command: "/bin/sh", cmdArgs: ["-c", "true"] },
        env
      )
    ).toThrow(/bwrap unavailable/i);
  });

  test("sandboxedArgv throws when bwrap is unavailable and no opt-in is set", () => {
    resetSandboxProbeCache();
    const env: NodeJS.ProcessEnv = { ...process.env, VEYRA_SANDBOX_BWRAP: NO_BWRAP };
    delete env.VEYRA_SANDBOX;
    expect(() =>
      sandboxedArgv(
        { worktree: "/tmp", home: "/tmp", command: "/bin/sh", cmdArgs: ["-c", "true"] },
        env
      )
    ).toThrow(/bwrap unavailable/i);
  });

  test("unresolvable command also fails closed without the opt-in", () => {
    resetSandboxProbeCache();
    const env = { ...process.env };
    delete env.VEYRA_SANDBOX;
    expect(() =>
      buildSandboxArgv(
        {
          worktree: "/tmp",
          home: "/tmp",
          command: "/nonexistent-veyra/cmd-nope",
          cmdArgs: [],
        },
        env
      )
    ).toThrow(/bwrap unavailable|unresolvable|cannot resolve/i);
  });

  test("VEYRA_SANDBOX=off falls back to direct argv WITH prlimit and a loud warning", () => {
    resetSandboxProbeCache();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const env = { ...process.env, VEYRA_SANDBOX_BWRAP: NO_BWRAP, VEYRA_SANDBOX: "off" };
      const boxed = sandboxedArgv(
        { worktree: "/tmp", home: "/tmp", command: "/bin/sh", cmdArgs: ["-c", "true"] },
        env
      );
      expect(boxed.wrapper).toBe("direct");
      // prlimit still applied in the retained fallback.
      expect(boxed.argv[0]).toBe("prlimit");
      expect(boxed.argv.join(" ")).toContain("--as=");
      expect(boxed.argv).toContain("/bin/sh");
      expect(warn).toHaveBeenCalled();
      const warned = warn.mock.calls.map((c) => String(c[0] ?? "")).join("\n");
      expect(warned).toMatch(/VEYRA_SANDBOX=off/);
      expect(warned).toMatch(/unsandboxed|no sandbox/i);
    } finally {
      warn.mockRestore();
    }
  });
});

describeSandbox("sandbox filesystem isolation", () => {
  test("host auth file and other org worktree are not visible; own work is", () => {
    const s = mkScratch("fs");
    const fakeHostAuth = join(s.root, "host-auth.json");
    writeFileSync(fakeHostAuth, JSON.stringify({ "opencode-go": { type: "api", key: "x" } }), "utf8");
    const otherOrg = join(s.root, "other-org-worktree");
    mkdirSync(otherOrg, { recursive: true });
    writeFileSync(join(otherOrg, "secret.txt"), "nope", "utf8");
    writeFileSync(join(s.work, "ok.txt"), "yep", "utf8");
    try {
      const r = runBoxed({
        work: s.work,
        home: s.home,
        command: "/bin/sh",
        cmdArgs: [
          "-c",
          [
            `test -e ${JSON.stringify(fakeHostAuth)} && echo HOSTAUTH-VISIBLE || echo HOSTAUTH-HIDDEN`,
            `test -e ${JSON.stringify(join(otherOrg, "secret.txt"))} && echo OTHER-VISIBLE || echo OTHER-HIDDEN`,
            `test -e ${JSON.stringify(join(s.work, "ok.txt"))} && echo OWN-VISIBLE || echo OWN-HIDDEN`,
            "echo done-marker",
          ].join("\n"),
        ],
        sandboxEnv: { PATH: "/usr/bin:/bin", HOME: s.home },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("HOSTAUTH-HIDDEN");
      expect(r.stdout).toContain("OTHER-HIDDEN");
      expect(r.stdout).toContain("OWN-VISIBLE");
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("linked worktree .git gitfile is read-only inside the sandbox", () => {
    const s = mkScratch("gitfile");
    const gitfile = join(s.work, ".git");
    const original = "gitdir: /host/mirror.git/worktrees/demo\n";
    writeFileSync(gitfile, original, "utf8");
    try {
      const r = runBoxed({
        work: s.work,
        home: s.home,
        command: "/bin/sh",
        cmdArgs: [
          "-c",
          "rm -f .git 2>/dev/null; printf tamper > .git 2>/dev/null; cat .git",
        ],
        sandboxEnv: { PATH: "/usr/bin:/bin", HOME: s.home },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(original.trim());
      expect(readFileSync(gitfile, "utf8")).toBe(original);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("sandbox env is allowlisted: host secrets do not cross", () => {
    const s = mkScratch("env");
    try {
      const r = runBoxed({
        work: s.work,
        home: s.home,
        command: "/bin/sh",
        cmdArgs: ["-c", "env | sort"],
        sandboxEnv: { PATH: "/usr/bin:/bin", HOME: s.home, DATABASE_URL: "postgres://x" },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("DATABASE_URL=postgres://x");
      expect(r.stdout).not.toContain("BUILDER_PGPASSWORD");
      // Outer-only marker must not leak even when present in the parent.
      process.env.VEYRA_SANDBOX_PROBE_SECRET = "probe-secret-123";
      const r2 = runBoxed({
        work: s.work,
        home: s.home,
        command: "/bin/sh",
        cmdArgs: ["-c", "env | sort"],
        sandboxEnv: { PATH: "/usr/bin:/bin", HOME: s.home },
      });
      expect(r2.stdout).not.toContain("probe-secret-123");
    } finally {
      delete process.env.VEYRA_SANDBOX_PROBE_SECRET;
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});

describeSandbox("sandbox network restriction (flag-gated scaffold)", () => {
  test("restricted net cannot reach a live localhost listener; open can", async () => {
    // NOTE: the listener must live in a SEPARATE process — spawnSync blocks
    // this process's event loop, so an in-process server could never accept.
    const srvSrc = `
      const net = require("net");
      const srv = net.createServer((s) => s.end("hi"));
      srv.listen(0, "127.0.0.1", () => console.log("READY " + srv.address().port));
    `;
    const srv = spawn(process.execPath, ["-e", srvSrc], { stdio: ["ignore", "pipe", "pipe"] });
    const port = await new Promise<number>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("server never became ready")), 10_000);
      let buf = "";
      srv.stdout?.on("data", (d: Buffer) => {
        buf += d.toString();
        const m = buf.match(/READY (\d+)/);
        if (m) {
          clearTimeout(t);
          resolve(Number(m[1]));
        }
      });
    });
    const s = mkScratch("net");
    const probe = `require("net").connect(${port},"127.0.0.1").on("data",()=>{console.log("REACHED");process.exit(0)}).on("error",(e)=>{console.log("BLOCKED:"+e.code);process.exit(3)});setTimeout(()=>{console.log("TIMEOUT");process.exit(4)},8000);`;
    try {
      const blocked = runBoxed({
        work: s.work,
        home: s.home,
        command: process.execPath,
        cmdArgs: ["-e", probe],
        sandboxEnv: { PATH: "/usr/bin:/bin", HOME: s.home },
        net: "restricted",
        timeout: 20_000,
      });
      expect(blocked.stdout).toMatch(/BLOCKED:(ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)/);
      expect(blocked.status).toBe(3);

      const open = runBoxed({
        work: s.work,
        home: s.home,
        command: process.execPath,
        cmdArgs: ["-e", probe],
        sandboxEnv: { PATH: "/usr/bin:/bin", HOME: s.home },
        net: "open",
        timeout: 20_000,
      });
      expect(open.stdout).toContain("REACHED");
      expect(open.status).toBe(0);
    } finally {
      srv.kill("SIGKILL");
      rmSync(s.root, { recursive: true, force: true });
    }
  }, 60_000);

  test("restricted argv carries --unshare-net; open does not", () => {
    const s = mkScratch("argv");
    try {
      const restricted = buildSandboxArgv({
        worktree: s.work,
        home: s.home,
        command: "/bin/sh",
        cmdArgs: ["-c", "true"],
        net: "restricted",
      });
      expect(restricted.argv).toContain("--unshare-net");
      const open = buildSandboxArgv({
        worktree: s.work,
        home: s.home,
        command: "/bin/sh",
        cmdArgs: ["-c", "true"],
        net: "open",
      });
      expect(open.argv).not.toContain("--unshare-net");
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});

describeSandbox("sandbox bind profiles", () => {
  // "/bin/true", not the brief's "true": resolveCommandPath fails closed on
  // the shell builtin (command -v true => "true", not a path).
  test("read-only worktree binds ro", () => {
    const { argv } = buildSandboxArgv({ worktree: "/wt", home: "/home", command: "/bin/true", cmdArgs: [], worktreeReadOnly: true });
    // Slice offsets corrected from the brief's -2/+1 (that window is
    // [prev, flag, src] and can never equal the 3-tuple below).
    expect(argv.slice(argv.indexOf("/wt") - 1, argv.indexOf("/wt") + 2)).toEqual(["--ro-bind", "/wt", "/wt"]);
    // Brief asserted no "--bind" anywhere, but Step 3 keeps home rw-bound;
    // the intent is the worktree is not rw — here home is the only --bind.
    expect(argv.filter((a) => a === "--bind")).toEqual(["--bind"]);
    expect(argv[argv.indexOf("/home") - 1]).toBe("--bind");
  });
  test("extra rw bind emitted after home", () => {
    const { argv } = buildSandboxArgv({ worktree: "/wt", home: "/h", command: "/bin/true", cmdArgs: [], extraRwBinds: ["/shots"] });
    expect(argv.slice(argv.indexOf("/shots") - 1, argv.indexOf("/shots") + 1)).toEqual(["--bind", "/shots"]);
    expect(argv.indexOf("/shots")).toBeGreaterThan(argv.indexOf("/h"));
  });
  test("extra ro binds emitted before home", () => {
    const { argv } = buildSandboxArgv({ worktree: "/wt", home: "/h", command: "/bin/true", cmdArgs: [], extraRoBinds: ["/ref"] });
    expect(argv.slice(argv.indexOf("/ref") - 1, argv.indexOf("/ref") + 1)).toEqual(["--ro-bind", "/ref"]);
    expect(argv.indexOf("/ref")).toBeLessThan(argv.indexOf("/h"));
  });
});

describe("process-group kill", () => {
  test("killProcessGroup takes down a detached tree (leader + grandchild)", async () => {
    const child = spawn("sh", ["-c", "sleep 60 & sleep 60"], {
      detached: true,
      stdio: "ignore",
    });
    const pgid = child.pid as number;
    // Give the backgrounded grandchild a moment to exist.
    await new Promise((r) => setTimeout(r, 500));
    const before = groupRss(pgid);
    expect(before).not.toBeNull();
    expect(killProcessGroup(pgid, "SIGKILL")).toBe(true);
    await new Promise((r) => setTimeout(r, 800));
    expect(groupRss(pgid)).toBeNull();
    try {
      process.kill(pgid, 0);
      expect.unreachable("leader should be dead");
    } catch {
      // dead — expected
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // already reaped
    }
  });

  test("pollUsageAndEnforce group mode kills the whole tree on breach", async () => {
    const child = spawn("sh", ["-c", "sleep 60 & sleep 60"], {
      detached: true,
      stdio: "ignore",
    });
    const pgid = child.pid as number;
    await new Promise((r) => setTimeout(r, 300));
    const stop = pollUsageAndEnforce(pgid, 100, () => 200, 25, { killGroup: true });
    await new Promise((r) => setTimeout(r, 800));
    stop();
    expect(groupRss(pgid)).toBeNull();
    try {
      child.kill("SIGKILL");
    } catch {
      // already dead
    }
  });

  test("rss helpers read live processes and null the dead", async () => {
    expect(rssOf(process.pid)).toBeGreaterThan(0);
    expect(rssOf(999_999_999)).toBeNull();
    // Own group (leader = a detached sleeper): visible while alive.
    const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const pgid = child.pid as number;
    try {
      await new Promise((r) => setTimeout(r, 200));
      expect(groupRss(pgid)).not.toBeNull();
    } finally {
      killProcessGroup(pgid, "SIGKILL");
    }
    await new Promise((r) => setTimeout(r, 500));
    expect(groupRss(pgid)).toBeNull();
  });

  test("startRssGuard kills a group past its ceiling, leaves others alone", async () => {
    const hog = spawn(process.execPath, ["-e", "const a=[]; for(;;) a.push(Buffer.alloc(1024*1024));"], {
      detached: true,
      stdio: "ignore",
    });
    const pgid = hog.pid as number;
    const stop = startRssGuard(pgid, 60 * 1024 * 1024, 250);
    await new Promise((r) => setTimeout(r, 2500));
    stop();
    expect(groupRss(pgid)).toBeNull();
    expect(rssOf(process.pid)).toBeGreaterThan(0);
    try {
      hog.kill("SIGKILL");
    } catch {
      // already dead
    }
  }, 15_000);
});

describeSandbox("sandbox memory limit fails the run, not the host", () => {
  test("prlimit AS kills a hog inside the sandbox; host allocates fine", () => {
    const s = mkScratch("mem");
    // Python has a tiny startup footprint, so a small AS cap still lets the
    // interpreter start (marker printed) but kills the 1GiB alloc.
    const py = spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf8" });
    const python = py.stdout.toString().trim();
    expect(python.length).toBeGreaterThan(0);
    const limitedEnv = {
      ...process.env,
      VEYRA_SANDBOX_AS_BYTES: String(256 * 1024 * 1024),
      VEYRA_SANDBOX_CPU_SEC: "120",
    };
    try {
      const boxed = runBoxed({
        work: s.work,
        home: s.home,
        command: python,
        cmdArgs: ["-c", "print('py-started', flush=True); x = bytearray(1024**3); print('py-alloc-ok')"],
        sandboxEnv: { PATH: "/usr/bin:/bin", HOME: s.home },
        env: limitedEnv,
        timeout: 30_000,
      });
      expect(boxed.stdout).toContain("py-started");
      expect(boxed.stdout).not.toContain("py-alloc-ok");
      expect(boxed.status).not.toBe(0);

      const host = spawnSync(
        python,
        ["-c", "print('host-alloc-ok', flush=True); x = bytearray(256*1024*1024); print('host-done')"],
        { encoding: "utf8", timeout: 30_000 }
      );
      expect(host.status).toBe(0);
      expect(host.stdout).toContain("host-done");
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  }, 60_000);
});
