import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertValidTaskWorktree,
  cleanupTaskWorktrees,
  commitWorktreeFiles,
  createTaskWorktrees,
  mergeTaskCommits,
  TaskMergeError,
} from "./task-worktrees";
import type { PlannedTask } from "./task-plan";

const dirs: string[] = [];
const prevDataDir = process.env.BUILDER_DATA_DIR;
const testDataDir = join(tmpdir(), `veyra-task-worktrees-data-${process.pid}`);
process.env.BUILDER_DATA_DIR = testDataDir;

beforeAll(() => {
  rmSync(testDataDir, { recursive: true, force: true });
});

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(testDataDir, { recursive: true, force: true });
  if (prevDataDir === undefined) delete process.env.BUILDER_DATA_DIR;
  else process.env.BUILDER_DATA_DIR = prevDataDir;
});

function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeRepo(): { repo: string; baseSha: string; commonDir: string } {
  const repo = join(tmpdir(), `veyra-task-worktrees-repo-${process.pid}-${Math.random().toString(36).slice(2)}`);
  dirs.push(repo);
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "worktrees-test@example.com"]);
  git(repo, ["config", "user.name", "Worktrees Test"]);
  mkdirSync(join(repo, "frontend", "app"), { recursive: true });
  writeFileSync(join(repo, "frontend", "app", "base.txt"), "baseline\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "baseline"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  const commonRaw = git(repo, ["rev-parse", "--git-common-dir"]);
  const commonDir = resolve(repo, commonRaw);
  return { repo, baseSha, commonDir };
}

function task(id: string): PlannedTask {
  return {
    id,
    title: id,
    objective: `do ${id}`,
    ownedPaths: ["frontend/**"],
    affectedPages: [],
    reuseComponents: [],
    acceptanceCriteria: [],
    testDescriptors: [],
  };
}

function commitFile(wt: string, rel: string, content: string): string {
  const abs = join(wt, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf8");
  git(wt, ["add", "-A"]);
  git(wt, ["commit", "-qm", `change ${rel}`]);
  return git(wt, ["rev-parse", "HEAD"]);
}

describe("per-task worktrees and deterministic merge (P2)", () => {
  test("creates isolated linked worktrees, validates them, and folds commits in task order", () => {
    const { repo, baseSha, commonDir } = makeRepo();
    const tasks = [task("core-theme"), task("setup-flow"), task("integration")];
    const worktrees = createTaskWorktrees({
      worktree: repo,
      slug: "wt-parallel-ok",
      iterationId: 40,
      attempt: 0,
      baseSha,
      tasks,
    });

    expect(worktrees).toHaveLength(3);
    expect(new Set(worktrees.map((w) => w.path)).size).toBe(3);
    expect(new Set(worktrees.map((w) => w.branch)).size).toBe(3);
    for (const wt of worktrees) {
      expect(existsSync(wt.path)).toBe(true);
      expect(readText(join(wt.path, "frontend", "app", "base.txt"))).toBe("baseline\n");
      expect(git(wt.path, ["rev-parse", "HEAD"])).toBe(baseSha);
      expect(() => assertValidTaskWorktree(wt.path, { expectedCommonDir: commonDir })).not.toThrow();
    }

    commitFile(worktrees[0]!.path, "frontend/app/core-a.txt", "core-a\n");
    const commits = [
      commitFile(worktrees[0]!.path, "frontend/app/core-theme.txt", "core-theme\n"),
      commitFile(worktrees[1]!.path, "frontend/app/setup-flow.txt", "setup-flow\n"),
      commitFile(worktrees[2]!.path, "frontend/app/integration.txt", "integration\n"),
    ];
    const merged = mergeTaskCommits({
      worktree: repo,
      slug: "wt-parallel-ok",
      iterationId: 40,
      attempt: 0,
      baseSha,
      tasks: tasks.map((t, idx) => ({ taskId: t.id, taskIndex: idx, commitSha: commits[idx]! })),
    });

    expect(merged.appliedTaskIds).toEqual(["core-theme", "setup-flow", "integration"]);
    expect(merged.skippedTaskIds).toEqual([]);
    expect(merged.commitSha).not.toBe(baseSha);
    // One linear single-parent implement commit covering every task's paths.
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", merged.commitSha]).split(/\s+/);
    expect(parents).toHaveLength(2);
    expect(parents[1]).toBe(baseSha);
    const changed = git(repo, [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      merged.commitSha,
    ])
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    expect(changed).toEqual([
      "frontend/app/core-a.txt",
      "frontend/app/core-theme.txt",
      "frontend/app/integration.txt",
      "frontend/app/setup-flow.txt",
    ]);
    expect(readText(join(repo, "frontend", "app", "core-a.txt"))).toBe("core-a\n");
    for (const t of tasks) {
      const ref = merged.taskCommitRefs[t.id]!;
      expect(git(repo, ["rev-parse", ref])).toBe(commits[tasks.indexOf(t)]!);
      expect(readText(join(repo, "frontend", "app", `${t.id}.txt`))).toBe(`${t.id}\n`);
    }

    const cleaned = cleanupTaskWorktrees({ worktree: repo, worktrees });
    expect(cleaned.errors).toEqual([]);
    for (const wt of worktrees) {
      expect(existsSync(wt.path)).toBe(false);
      expect(() => git(repo, ["show-ref", "--verify", `refs/heads/${wt.branch}`])).toThrow();
    }
  });

  test("merge conflict restores the org worktree to its base state", () => {
    const { repo, baseSha } = makeRepo();
    const tasks = [task("left"), task("right")];
    const worktrees = createTaskWorktrees({
      worktree: repo,
      slug: "wt-parallel-conflict",
      iterationId: 41,
      attempt: 0,
      baseSha,
      tasks,
    });
    const c1 = commitFile(worktrees[0]!.path, "frontend/app/base.txt", "left change\n");
    const c2 = commitFile(worktrees[1]!.path, "frontend/app/base.txt", "right change\n");
    let caught: unknown;
    try {
      mergeTaskCommits({
        worktree: repo,
        slug: "wt-parallel-conflict",
        iterationId: 41,
        attempt: 0,
        baseSha,
        tasks: [
          { taskId: "left", taskIndex: 0, commitSha: c1 },
          { taskId: "right", taskIndex: 1, commitSha: c2 },
        ],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TaskMergeError);
    expect((caught as TaskMergeError).taskId).toBe("right");
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(baseSha);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(readText(join(repo, "frontend", "app", "base.txt"))).toBe("baseline\n");
    cleanupTaskWorktrees({ worktree: repo, worktrees });
  });

  test("setup file commit is deterministic and skips unchanged files", () => {
    const { repo, baseSha } = makeRepo();
    mkdirSync(join(repo, "app-spec"), { recursive: true });
    writeFileSync(join(repo, "app-spec", "app.json"), "{}\n", "utf8");
    const first = commitWorktreeFiles({
      worktree: repo,
      files: ["app-spec/app.json"],
      message: "veyra: materialize",
    });
    expect(first.created).toBe(true);
    expect(first.commitSha).not.toBe(baseSha);
    const second = commitWorktreeFiles({
      worktree: repo,
      files: ["app-spec/app.json"],
      message: "veyra: materialize",
    });
    expect(second.created).toBe(false);
    expect(second.commitSha).toBe(first.commitSha);
  });

  test("assertValidTaskWorktree rejects a missing or non-worktree path", () => {
    const { repo } = makeRepo();
    expect(() => assertValidTaskWorktree(join(repo, "missing"))).toThrow(/missing \.git/);
    expect(() => assertValidTaskWorktree(repo)).toThrow(/not a linked-worktree gitfile/);
  });
});
