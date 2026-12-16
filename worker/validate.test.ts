import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { mirrorPath } from "../lib/git";
import {
  defaultRunCheck,
  ensureValidateWorktree,
  installFrontendDeps,
  recordVersion,
  validateCommit,
  validateWorktreeDir,
  type RunCheck,
} from "./validate";

// Isolated sqlite + worktree roots so the task-5 suite never touches the
// developer checkout's data/ dir (same pattern as tasks 3-4).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task5-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task5-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

/** Fixture git repo acting as a VEYRA checkout; returns dir + HEAD. */
function makeFixtureRepo(extraCommits: Record<string, string>[] = []): {
  dir: string;
  sha: string;
} {
  const dir = join(tmpdir(), `veyra-validate-src-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  const commits: Record<string, string>[] = [{ "backend/main.go": "package main\n" }];
  for (const files of [...commits, ...extraCommits]) {
    for (const [path, body] of Object.entries(files)) {
      const full = join(dir, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, body, "utf8");
    }
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "wip"], { cwd: dir });
  }
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();
  return { dir, sha };
}

const greenCheck: RunCheck = () => ({ ok: true, output: "" });

describe("validation gates", () => {
  test("validateCommit passes on a clean diff with a green toolchain", () => {
    const { dir, sha } = makeFixtureRepo();
    const res = validateCommit(sha, { repoDir: dir, runCheck: greenCheck });
    expect(res.ok).toBe(true);
    expect(res.checks.map((c) => c.name)).toEqual([
      "diff-guard",
      "secret-scan",
      "migration-safety",
      "app-spec",
      "gofumpt",
      "golangci-lint",
      "go test",
      "tsc --noEmit",
      "vitest run",
      "next build",
    ]);
    expect(res.checks.every((c) => c.ok)).toBe(true);
    expect(res.buildLog).toContain("diff-guard");
    const row = getDb()
      .prepare("SELECT ok FROM validation_runs WHERE commit_sha = ? ORDER BY id DESC LIMIT 1")
      .get(sha) as { ok: number } | undefined;
    expect(row?.ok).toBe(1);
  });

  test("toolchain checks run in the VEYRA subdirectories, excluding e2e", () => {
    const { dir, sha } = makeFixtureRepo();
    const calls: { cmd: string[]; cwd: string; env?: NodeJS.ProcessEnv }[] = [];
    const res = validateCommit(sha, {
      repoDir: dir,
      runCheck: (cmd, cwd, env) => {
        calls.push({ cmd, cwd, env });
        return { ok: true, output: "" };
      },
    });
    expect(res.ok).toBe(true);
    const byName = Object.fromEntries(calls.map((c) => [c.cmd[0], c]));
    expect(byName["golangci-lint"].cwd).toBe(join(dir, "backend"));
    expect(byName["go"].cwd).toBe(join(dir, "backend"));
    expect(byName["tsc"].cwd).toBe(join(dir, "frontend"));
    expect(byName["vitest"].cwd).toBe(join(dir, "frontend"));
    expect(byName["vitest"].cmd).toContain("**/e2e/**");
    expect(byName["vitest"].env?.["NODE_ENV"]).toBe("test");
    expect(byName["next"].cwd).toBe(join(dir, "frontend"));
  });

  test("validateCommit fails when a toolchain check fails", () => {
    const { dir, sha } = makeFixtureRepo();
    const runCheck: RunCheck = (cmd) =>
      cmd[0] === "tsc" ? { ok: false, output: "error TS2322" } : { ok: true, output: "ok" };
    const res = validateCommit(sha, { repoDir: dir, runCheck });
    expect(res.ok).toBe(false);
    expect(res.checks.find((c) => c.name === "tsc --noEmit")?.ok).toBe(false);
    expect(res.buildLog).toContain("error TS2322");
    const row = getDb()
      .prepare("SELECT ok FROM validation_runs WHERE commit_sha = ? ORDER BY id DESC LIMIT 1")
      .get(sha) as { ok: number } | undefined;
    expect(row?.ok).toBe(0);
  });

  test("validateCommit rejects a protected-path diff without running the toolchain", () => {
    const { dir, sha } = makeFixtureRepo([{ "frontend/next.config.ts": "export default {};\n" }]);
    let calls = 0;
    const runCheck: RunCheck = () => {
      calls += 1;
      return { ok: true, output: "ok" };
    };
    const res = validateCommit(sha, { repoDir: dir, runCheck });
    expect(res.ok).toBe(false);
    expect(res.checks).toHaveLength(1);
    expect(res.checks[0]).toMatchObject({ name: "diff-guard", ok: false });
    expect(calls).toBe(0);
  });

  test("validateCommit creates a Builder-owned clean worktree at the SHA", () => {
    const { dir, sha } = makeFixtureRepo();
    const prev = process.env.VEYRA_PATH;
    process.env.VEYRA_PATH = dir;
    try {
      const res = validateCommit(sha, { runCheck: greenCheck, recordRun: false });
      expect(res.ok).toBe(true);
      const worktree = join(process.env.BUILDER_DATA_DIR as string, "validate", sha);
      expect(existsSync(worktree)).toBe(true);
      const checkedOut = execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      expect(checkedOut).toBe(sha);
    } finally {
      if (prev !== undefined) process.env.VEYRA_PATH = prev;
      else delete process.env.VEYRA_PATH;
    }
  });

  test("malicious SHAs are rejected before any filesystem use", () => {
    mkdirSync(process.env.BUILDER_DATA_DIR as string, { recursive: true });
    const before = readdirSync(process.env.BUILDER_DATA_DIR as string).sort();
    for (const bad of ["..", "../escape", "", "not-a-sha", "HEAD", "main"]) {
      expect(() =>
        validateCommit(bad, { runCheck: greenCheck, recordRun: false })
      ).toThrow(/invalid commit SHA/);
      expect(() => ensureValidateWorktree(bad)).toThrow(/invalid commit SHA/);
      expect(() => validateWorktreeDir(bad)).toThrow(/invalid commit SHA/);
    }
    expect(readdirSync(process.env.BUILDER_DATA_DIR as string).sort()).toEqual(before);
  });

  test("reused validate worktree is reset to a clean checkout", () => {
    const { dir, sha } = makeFixtureRepo();
    const prev = process.env.VEYRA_PATH;
    process.env.VEYRA_PATH = dir;
    // The bare mirror is shared across tests in this file; rebuild it from
    // this test's fixture so the SHA below is known to the mirror.
    rmSync(mirrorPath(), { recursive: true, force: true });
    try {
      const wt = ensureValidateWorktree(sha);
      // Simulate leftovers from a prior toolchain run: modified tracked
      // file plus untracked build artifacts.
      writeFileSync(join(wt, "backend", "main.go"), "package main\n// dirty\n");
      writeFileSync(join(wt, "next-output.log"), "build junk\n");
      mkdirSync(join(wt, ".next"), { recursive: true });
      writeFileSync(join(wt, ".next", "routes-manifest.json"), "{}\n");
      const wt2 = ensureValidateWorktree(sha);
      expect(wt2).toBe(wt);
      expect(readFileSync(join(wt, "backend", "main.go"), "utf8")).toBe("package main\n");
      expect(existsSync(join(wt, "next-output.log"))).toBe(false);
      expect(existsSync(join(wt, ".next"))).toBe(false);
      const status = execFileSync("git", ["-C", wt, "status", "--porcelain"], {
        encoding: "utf8",
      }).trim();
      expect(status).toBe("");
      expect(
        execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
      ).toBe(sha);
    } finally {
      if (prev !== undefined) process.env.VEYRA_PATH = prev;
      else delete process.env.VEYRA_PATH;
    }
  });

  test("recordVersion stores the version row and returns its id", () => {
    const { dir, sha } = makeFixtureRepo();
    const res = validateCommit(sha, { repoDir: dir, runCheck: greenCheck, recordRun: false });
    expect(res.ok).toBe(true);
    const id = recordVersion({ slug: "acme", commitSha: sha, result: res });
    expect(typeof id).toBe("number");
    const row = getDb()
      .prepare(
        "SELECT commit_sha, is_active, validation_result FROM preview_versions WHERE id = ?"
      )
      .get(id) as { commit_sha: string; is_active: number; validation_result: string };
    expect(row.commit_sha).toBe(sha);
    expect(row.is_active).toBe(0);
    expect(JSON.parse(row.validation_result)).toMatchObject({ ok: true });
    // A second inactive version for the same env is allowed (publish activates).
    const id2 = recordVersion({ slug: "acme", commitSha: sha, result: res });
    expect(id2).not.toBe(id);
  });

  test("installFrontendDeps links the shared store into the checkout", () => {
    const dir = join(tmpdir(), `veyra-fe-link-${process.pid}`);
    const frontend = join(dir, "frontend");
    mkdirSync(frontend, { recursive: true });
    writeFileSync(
      join(frontend, "package.json"),
      JSON.stringify({ name: "frontend", version: "1.0.0", dependencies: {} }),
      "utf8"
    );
    installFrontendDeps(dir);
    const st = lstatSync(join(frontend, "node_modules"));
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.isDirectory()).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("installFrontendDeps no-ops without a frontend package", () => {
    const empty = join(tmpdir(), `veyra-no-fe-${process.pid}`);
    mkdirSync(empty, { recursive: true });
    expect(() => installFrontendDeps(empty)).not.toThrow();
    rmSync(empty, { recursive: true, force: true });
  });

  test("frontend-only diff skips backend Go checks with recorded skipped status", () => {
    const { dir, sha } = makeFixtureRepo([
      { "frontend/app/page.tsx": "export default function Page() { return null; }\n" },
    ]);
    const called: string[] = [];
    const res = validateCommit(sha, {
      repoDir: dir,
      recordRun: false,
      runCheck: (cmd) => {
        called.push(cmd[0] ?? "");
        return { ok: true, output: "" };
      },
    });
    expect(res.ok).toBe(true);
    expect(res.checks.map((c) => c.name)).toEqual([
      "diff-guard",
      "secret-scan",
      "migration-safety",
      "app-spec",
      "gofumpt",
      "golangci-lint",
      "go test",
      "tsc --noEmit",
      "vitest run",
      "next build",
    ]);
    for (const name of ["gofumpt", "golangci-lint", "go test"]) {
      const check = res.checks.find((c) => c.name === name);
      expect(check).toMatchObject({ name, ok: true, skipped: true, status: "skipped" });
      expect(check?.output).toMatch(/skipped/i);
      expect(typeof check?.durationMs).toBe("number");
    }
    expect(called).not.toContain("gofumpt");
    expect(called).not.toContain("golangci-lint");
    expect(called).not.toContain("go");
    expect(called).toEqual(expect.arrayContaining(["tsc", "vitest", "next"]));
  });

  test("mixed frontend+backend diff still runs every toolchain check", () => {
    const { dir, sha } = makeFixtureRepo([
      {
        "backend/worker.go": "package main\n",
        "frontend/app/page.tsx": "export default function Page() { return null; }\n",
      },
    ]);
    const called: string[] = [];
    const res = validateCommit(sha, {
      repoDir: dir,
      recordRun: false,
      runCheck: (cmd) => {
        called.push(cmd[0] ?? "");
        return { ok: true, output: "" };
      },
    });
    expect(res.ok).toBe(true);
    expect(res.checks.every((c) => !c.skipped)).toBe(true);
    expect(called).toEqual(expect.arrayContaining(["gofumpt", "golangci-lint", "go", "tsc", "vitest", "next"]));
  });

  test("changed-path selection honors baseRef when the range includes backend changes", () => {
    const { dir, sha } = makeFixtureRepo([
      { "backend/worker.go": "package main\n" },
      { "frontend/app/page.tsx": "export default function Page() { return null; }\n" },
    ]);
    const baseRef = execFileSync("git", ["rev-parse", "HEAD~2"], { cwd: dir, encoding: "utf8" }).trim();
    const runCheck: RunCheck = () => ({ ok: true, output: "" });
    const single = validateCommit(sha, { repoDir: dir, recordRun: false, runCheck });
    expect(single.checks.find((c) => c.name === "go test")).toMatchObject({ skipped: true });
    const ranged = validateCommit(sha, { repoDir: dir, recordRun: false, runCheck, baseRef });
    expect(ranged.checks.find((c) => c.name === "go test")).toMatchObject({ ok: true });
    expect(ranged.checks.find((c) => c.name === "go test")?.skipped).toBeFalsy();
  });

  test("async injected checks run concurrently within bounds, build last, order deterministic", async () => {
    const { dir, sha } = makeFixtureRepo();
    const events: { name: string; start: number; end: number }[] = [];
    let active = 0;
    let maxActive = 0;
    const delays: Record<string, number> = {
      gofumpt: 5,
      "golangci-lint": 35,
      go: 25,
      tsc: 40,
      vitest: 30,
      next: 10,
    };
    const runCheck: RunCheck = async (cmd) => {
      const name = cmd[0] ?? "";
      const start = Date.now();
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, delays[name] ?? 5));
      active -= 1;
      events.push({ name, start, end: Date.now() });
      return name === "tsc" ? { ok: false, output: "error TS2322" } : { ok: true, output: "ok" };
    };
    const res = await validateCommit(sha, { repoDir: dir, recordRun: false, runCheck });
    expect(res.ok).toBe(false);
    expect(res.checks.map((c) => c.name)).toEqual([
      "diff-guard",
      "secret-scan",
      "migration-safety",
      "app-spec",
      "gofumpt",
      "golangci-lint",
      "go test",
      "tsc --noEmit",
      "vitest run",
      "next build",
    ]);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(3);
    const build = events.find((e) => e.name === "next");
    expect(build).toBeDefined();
    const others = events.filter((e) => e.name !== "next");
    expect(others.length).toBe(5);
    expect(build?.start).toBeGreaterThanOrEqual(Math.max(...others.map((e) => e.end)));
    for (const check of res.checks) {
      expect(typeof check.durationMs).toBe("number");
      expect(check.durationMs).toBeGreaterThanOrEqual(0);
    }
    const tsc = res.checks.find((c) => c.name === "tsc --noEmit");
    expect(tsc).toMatchObject({ ok: false, status: "failed" });
    expect(tsc?.durationMs).toBeGreaterThanOrEqual(25);
    expect(res.buildLog).toContain("[FAIL]");
    expect(res.buildLog).toMatch(/\(\d+ms\)/);
  });

  test("durations and skipped statuses persist in checks_json and build_log", () => {
    const { dir, sha } = makeFixtureRepo([
      { "frontend/app/page.tsx": "export default function Page() { return null; }\n" },
    ]);
    const res = validateCommit(sha, {
      repoDir: dir,
      runCheck: () => ({ ok: true, output: "ok" }),
    });
    expect(res.ok).toBe(true);
    const row = getDb()
      .prepare("SELECT checks_json, build_log FROM validation_runs WHERE commit_sha = ? ORDER BY id DESC LIMIT 1")
      .get(sha) as { checks_json: string; build_log: string };
    const persisted = JSON.parse(row.checks_json) as {
      name: string;
      ok: boolean;
      skipped?: boolean;
      status?: string;
      durationMs?: number;
    }[];
    for (const check of persisted) {
      expect(typeof check.durationMs).toBe("number");
      expect(check.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(persisted.find((c) => c.name === "go test")).toMatchObject({
      ok: true,
      skipped: true,
      status: "skipped",
    });
    expect(row.build_log).toContain("## go test [SKIP]");
    expect(row.build_log).toMatch(/\(\d+ms\)/);
  });

  test("defaultRunCheck is async and reports success and failure", async () => {
    const { dir } = makeFixtureRepo();
    const ok = await defaultRunCheck(["node", "-e", "process.stdout.write('  hello  ')"], dir);
    expect(ok).toEqual({ ok: true, output: "hello" });
    const bad = await defaultRunCheck(["node", "-e", "process.stderr.write('nope'); process.exit(2)"], dir);
    expect(bad.ok).toBe(false);
    expect(bad.output).toContain("nope");
    const missing = await defaultRunCheck(["definitely-not-a-real-binary-veyra"], dir);
    expect(missing.ok).toBe(false);
  });

  test("default toolchain path runs selected checks via the parallel sync bridge", () => {
    const { dir, sha } = makeFixtureRepo([
      { "frontend/app/page.tsx": "export default function Page() { return null; }\n" },
    ]);
    const bin = join(dir, "frontend", "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    for (const name of ["tsc", "vitest", "next"]) {
      const script = join(bin, name);
      writeFileSync(script, `#!/bin/sh\necho ${name} ok\n`, "utf8");
      chmodSync(script, 0o755);
    }
    const res = validateCommit(sha, { repoDir: dir, recordRun: false });
    expect(res.ok).toBe(true);
    expect(res.checks.find((c) => c.name === "tsc --noEmit")).toMatchObject({ ok: true, status: "passed" });
    expect(res.checks.find((c) => c.name === "tsc --noEmit")?.output).toContain("tsc ok");
    expect(res.checks.find((c) => c.name === "go test")).toMatchObject({ skipped: true });
  });
});

describe("App Spec v1 validation gate", () => {
  const validSpec = {
    specVersion: 1,
    app: { name: "Clients", tagline: "Keep clients close", timezone: "UTC", currency: "USD" },
    entities: [
      {
        key: "clients",
        name: "Client",
        pluralName: "Clients",
        titleField: "name",
        fields: [{ key: "name", label: "Name", type: "text" }],
        views: [],
      },
    ],
    rules: [],
    dashboards: [],
    navigation: [{ label: "Clients", entity: "clients" }],
  };

  test("valid committed app-spec/app.json passes and is recorded", () => {
    const { dir, sha } = makeFixtureRepo([
      {
        "app-spec/app.json": JSON.stringify(validSpec),
        "frontend/app/page.tsx": "export default function Page() { return null; }\n",
      },
    ]);
    const called: string[] = [];
    const res = validateCommit(sha, {
      repoDir: dir,
      recordRun: false,
      runCheck: (cmd) => {
        called.push(cmd[0] ?? "");
        return { ok: true, output: "ok" };
      },
    });
    expect(res.ok).toBe(true);
    const spec = res.checks.find((c) => c.name === "app-spec");
    expect(spec).toMatchObject({ name: "app-spec", ok: true, status: "passed" });
    expect(spec?.skipped).toBeFalsy();
    expect(spec?.output).toMatch(/valid App Spec v1/);
    expect(typeof spec?.durationMs).toBe("number");
    // app-spec-only + frontend change stays non-Go: backend checks skipped.
    expect(res.checks.find((c) => c.name === "go test")).toMatchObject({
      ok: true,
      skipped: true,
      status: "skipped",
    });
    expect(called).not.toContain("go");
    expect(called).toEqual(expect.arrayContaining(["tsc", "vitest", "next"]));
  });

  test("absent app-spec/app.json passes explicitly without failing the gate", () => {
    const { dir, sha } = makeFixtureRepo();
    const res = validateCommit(sha, { repoDir: dir, recordRun: false, runCheck: greenCheck });
    expect(res.ok).toBe(true);
    expect(res.checks.find((c) => c.name === "app-spec")).toMatchObject({
      name: "app-spec",
      ok: true,
      status: "passed",
    });
    expect(res.checks.find((c) => c.name === "app-spec")?.output).toMatch(/no app-spec\/app\.json/i);
  });

  test("invalid JSON in app-spec/app.json fails fast before the toolchain", () => {
    const { dir, sha } = makeFixtureRepo([{ "app-spec/app.json": "{not valid json" }]);
    let calls = 0;
    const res = validateCommit(sha, {
      repoDir: dir,
      recordRun: false,
      runCheck: () => {
        calls += 1;
        return { ok: true, output: "ok" };
      },
    });
    expect(res.ok).toBe(false);
    expect(calls).toBe(0);
    expect(res.checks.map((c) => c.name)).toEqual([
      "diff-guard",
      "secret-scan",
      "migration-safety",
      "app-spec",
    ]);
    const gate = res.checks[3]!;
    expect(gate).toMatchObject({ name: "app-spec", ok: false, status: "failed" });
    expect(gate.output).toMatch(/invalid app-spec\/app\.json.*JSON/i);
    expect(res.buildLog).toContain("[FAIL]");
  });

  test("structurally invalid app-spec/app.json fails the gate for frontend-only diffs too", () => {
    const { dir, sha } = makeFixtureRepo([
      {
        "app-spec/app.json": "null",
        "frontend/app/page.tsx": "export default function Page() { return null; }\n",
      },
    ]);
    let calls = 0;
    const res = validateCommit(sha, {
      repoDir: dir,
      recordRun: false,
      runCheck: () => {
        calls += 1;
        return { ok: true, output: "ok" };
      },
    });
    expect(res.ok).toBe(false);
    expect(calls).toBe(0);
    expect(res.checks.find((c) => c.name === "app-spec")).toMatchObject({
      name: "app-spec",
      ok: false,
      status: "failed",
    });
    expect(res.checks.find((c) => c.name === "app-spec")?.output).toMatch(/invalid app-spec\/app\.json/);
  });
});
