import { afterEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkpointRefFor, recordWorktreeCheckpoint } from "./checkpoints";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
}

describe("worktree checkpoints", () => {
  test("builds deterministic safe refs", () => {
    expect(checkpointRefFor("Clinic Stock!", 4, 2)).toBe(
      "refs/veyra/checkpoints/clinic-stock/iteration-4/attempt-2/gates"
    );
    expect(checkpointRefFor("slug", 0, 0, "task 2/3")).toBe(
      "refs/veyra/checkpoints/slug/iteration-0/attempt-0/task-2-3"
    );
  });

  test("pins a commit so resets cannot orphan it and returns null for unresolved worktrees", () => {
    const dir = join(tmpdir(), `veyra-checkpoint-${process.pid}-${Math.random().toString(36).slice(2)}`);
    dirs.push(dir);
    mkdirSync(join(dir, ".git"), { recursive: true });
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "t@t.t"]);
    git(dir, ["config", "user.name", "t"]);
    writeFileSync(join(dir, "a.txt"), "one\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "one"]);
    const sha = git(dir, ["rev-parse", "HEAD"]);

    const ref = checkpointRefFor("org", 3, 1);
    const rec = recordWorktreeCheckpoint(dir, ref, sha);
    expect(rec).toMatchObject({ ref, commitSha: sha });
    expect(git(dir, ["rev-parse", ref])).toBe(sha);

    expect(recordWorktreeCheckpoint(dir, ref, "f".repeat(40))).toBeNull();
    expect(recordWorktreeCheckpoint(join(dir, "missing"), ref, sha)).toBeNull();
  });
});
