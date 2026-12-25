import { afterEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  abortBaselineUpgrade,
  commitBaselineUpgrade,
  integrateBaselineUpgrade,
  planBaselineUpgrade,
} from "./baseline-evolution";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop() as string;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup on Windows (locked git objects).
    }
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeFile(dir: string, rel: string, content: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), content, "utf8");
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "veyra-baseline-evolution-"));
  dirs.push(dir);
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  writeFile(dir, "README.md", "base\n");
  writeFile(dir, "frontend/components/shell.tsx", "export const Shell = () => null;\n");
  writeFile(dir, "deploy/config.yml", "version: 1\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "base"]);
  return dir;
}

function cloneWorktree(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "veyra-baseline-upgrade-"));
  dirs.push(dir);
  git(dir, ["clone", source, "."]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  return dir;
}

function prepareUpstreamAhead(): { upstream: string; target: string } {
  const upstream = initRepo();
  git(upstream, ["checkout", "-b", "baseline-update"]);
  writeFile(upstream, "frontend/components/new-baseline.tsx", "export const NewBaseline = () => null;\n");
  writeFile(upstream, "deploy/config.yml", "version: 2\n");
  writeFile(upstream, "docs/upgrade-note.md", "baseline improvement\n");
  git(upstream, ["add", "."]);
  git(upstream, ["commit", "-m", "baseline improvement"]);
  const target = git(upstream, ["rev-parse", "HEAD"]);
  git(upstream, ["checkout", "-"]);
  return { upstream, target };
}

describe("baseline evolution (explicit controlled integration)", () => {
  test("plans an upgrade, reports protected-path changes and leaves shared baseline untouched", () => {
    const { upstream, target } = prepareUpstreamAhead();
    const org = cloneWorktree(upstream);
    writeFile(org, "frontend/components/business.tsx", "export const Business = () => null;\n");
    git(org, ["add", "."]);
    git(org, ["commit", "-m", "customer change"]);
    const before = git(upstream, ["rev-parse", "HEAD"]);

    const plan = planBaselineUpgrade({ worktree: org, targetCommit: target });
    expect(plan.ok).toBe(true);
    expect(plan.status).toBe("upgrade_available");
    expect(plan.changedPaths).toEqual(
      expect.arrayContaining([
        "frontend/components/new-baseline.tsx",
        "deploy/config.yml",
        "docs/upgrade-note.md",
      ])
    );
    expect(plan.protectedPathChanges).toContain("deploy/config.yml");
    expect(git(upstream, ["rev-parse", "HEAD"])).toBe(before);

    const result = integrateBaselineUpgrade({ worktree: org, targetCommit: target });
    expect(result.status).toBe("merged_pending_commit");
    expect(result.stagedPaths).toEqual(
      expect.arrayContaining(["frontend/components/new-baseline.tsx", "deploy/config.yml"])
    );
    expect(git(org, ["status", "--porcelain"]).length).toBeGreaterThan(0);

    const committed = commitBaselineUpgrade({ worktree: org, message: "integrate baseline" });
    expect(committed.ok).toBe(true);
    expect(planBaselineUpgrade({ worktree: org, targetCommit: target }).status).toBe("up_to_date");
  });

  test("refuses dirty worktrees and unreachable targets", () => {
    const { upstream, target } = prepareUpstreamAhead();
    const org = cloneWorktree(upstream);
    writeFile(org, "frontend/components/dirty.tsx", "dirty\n");
    expect(planBaselineUpgrade({ worktree: org, targetCommit: target }).status).toBe(
      "dirty_worktree"
    );
    rmSync(join(org, "frontend/components/dirty.tsx"));
    expect(planBaselineUpgrade({ worktree: org, targetCommit: "f".repeat(40) }).status).toBe(
      "target_unreachable"
    );
    expect(planBaselineUpgrade({ worktree: join(org, "missing"), targetCommit: target }).status).toBe(
      "invalid_worktree"
    );
  });

  test("aborts conflicting merges cleanly by default and can keep conflicts for resolution", () => {
    const { upstream, target } = prepareUpstreamAhead();
    const org = cloneWorktree(upstream);
    writeFile(org, "deploy/config.yml", "version: 99\n");
    git(org, ["add", "."]);
    git(org, ["commit", "-m", "customer changed deploy config"]);
    const headBefore = git(org, ["rev-parse", "HEAD"]);

    const aborted = integrateBaselineUpgrade({ worktree: org, targetCommit: target });
    expect(aborted.status).toBe("conflict");
    expect(aborted.conflicts).toContain("deploy/config.yml");
    expect(aborted.ok).toBe(false);
    expect(git(org, ["rev-parse", "HEAD"])).toBe(headBefore);
    expect(git(org, ["status", "--porcelain"])).toBe("");

    const kept = integrateBaselineUpgrade({
      worktree: org,
      targetCommit: target,
      keepConflicts: true,
    });
    expect(kept.status).toBe("conflict");
    expect(kept.conflicts).toContain("deploy/config.yml");
    expect(abortBaselineUpgrade(org).ok).toBe(true);
    expect(git(org, ["status", "--porcelain"])).toBe("");
  });
});
