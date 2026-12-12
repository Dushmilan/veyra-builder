import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { recordVersion, validateCommit, type RunCheck } from "./validate";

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
});
