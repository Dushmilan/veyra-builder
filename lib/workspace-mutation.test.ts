import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  WorkspaceMutationWatcher,
  diffWorkspaceSnapshots,
  mutationPaths,
  snapshotWorkspace,
} from "./workspace-mutation";

const dirs: string[] = [];

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "veyra-mutation-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n.next/\n", "utf8");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "app.ts"), "export const value = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows can hold git object files briefly; ignore temp cleanup failure.
    }
  }
});

describe("workspace mutation telemetry", () => {
  test("snapshots detect shell-style writes, rewrites and deletions independently of tool category", () => {
    const repo = makeRepo();
    const base = snapshotWorkspace(repo);
    expect(base.files).toEqual({});

    // e.g. python heredoc rewrites a file: dirty state appears as a changed path
    writeFileSync(join(repo, "src", "app.ts"), "export const value = 2;\n", "utf8");
    const afterWrite = snapshotWorkspace(repo);
    const event1 = diffWorkspaceSnapshots(base, afterWrite, 123, "2026-12-24T00:00:00.000Z");
    expect(event1?.paths).toEqual(["src/app.ts"]);
    expect(event1?.atMs).toBe(123);

    // same file rewritten again -> another mutation event
    writeFileSync(join(repo, "src", "app.ts"), "export const value = 3;\n", "utf8");
    const afterRewrite = snapshotWorkspace(repo);
    const event2 = diffWorkspaceSnapshots(afterWrite, afterRewrite, 250);
    expect(event2?.paths).toEqual(["src/app.ts"]);

    // no-op stat touch does not fabricate a mutation
    const touched = snapshotWorkspace(repo);
    expect(diffWorkspaceSnapshots(afterRewrite, touched)).toBeNull();

    // reverting to HEAD removes the dirty entry
    writeFileSync(join(repo, "src", "app.ts"), "export const value = 1;\n", "utf8");
    const reverted = snapshotWorkspace(repo);
    const event3 = diffWorkspaceSnapshots(afterRewrite, reverted, 400);
    expect(event3?.paths).toEqual(["src/app.ts"]);

    // untracked new file is detected
    writeFileSync(join(repo, "src", "new.ts"), "export const x = 1;\n", "utf8");
    const event4 = diffWorkspaceSnapshots(reverted, snapshotWorkspace(repo), 500);
    expect(event4?.paths).toEqual(["src/new.ts"]);
  });

  test("ignored build artifacts are not counted as source mutations", () => {
    const repo = makeRepo();
    const base = snapshotWorkspace(repo);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "x", "utf8");
    mkdirSync(join(repo, ".next"), { recursive: true });
    writeFileSync(join(repo, ".next", "cache.txt"), "cache", "utf8");
    const after = snapshotWorkspace(repo);
    expect(diffWorkspaceSnapshots(base, after)).toBeNull();
  });

  test("watcher polls mutations and records distinct events with paths", () => {
    const repo = makeRepo();
    let now = 1000;
    const events: string[][] = [];
    const watcher = new WorkspaceMutationWatcher(repo, {
      intervalMs: 60_000,
      now: () => now,
      onMutation: (event) => events.push(event.paths),
    });
    watcher.start();
    now += 40;
    writeFileSync(join(repo, "src", "app.ts"), "export const value = 9;\n", "utf8");
    const event = watcher.poll();
    expect(event?.paths).toEqual(["src/app.ts"]);
    expect(event?.atMs).toBe(40);
    now += 100;
    writeFileSync(join(repo, "src", "extra.ts"), "export const extra = true;\n", "utf8");
    const stopped = watcher.stop();
    expect(stopped).toHaveLength(2);
    expect(events).toEqual([["src/app.ts"], ["src/extra.ts"]]);
    expect(mutationPaths(stopped)).toEqual(["src/app.ts", "src/extra.ts"]);
    // stop is idempotent
    expect(watcher.stop()).toHaveLength(2);
  });
});
