import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { mirrorPath } from "../lib/git";
import {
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
});
