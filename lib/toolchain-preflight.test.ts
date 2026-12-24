import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyToolchainFailure,
  runToolchainPreflight,
  type ToolchainPreflightOptions,
} from "./toolchain-preflight";
import type { SharedDeps } from "./deps";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function fixture(partial: {
  git?: boolean;
  pkg?: boolean;
  lockfile?: boolean;
  bins?: string[];
}): string {
  const dir = join(tmpdir(), `veyra-preflight-${process.pid}-${Math.random().toString(36).slice(2)}`);
  dirs.push(dir);
  mkdirSync(join(dir, "frontend"), { recursive: true });
  if (partial.git !== false) mkdirSync(join(dir, ".git"), { recursive: true });
  if (partial.pkg !== false) {
    writeFileSync(join(dir, "frontend", "package.json"), JSON.stringify({ name: "frontend" }));
  }
  if (partial.lockfile) {
    writeFileSync(
      join(dir, "frontend", "package-lock.json"),
      JSON.stringify({ name: "frontend", lockfileVersion: 3 })
    );
  }
  if (partial.bins && partial.bins.length > 0) {
    const binDir = join(dir, "frontend", "node_modules", ".bin");
    mkdirSync(binDir, { recursive: true });
    for (const name of partial.bins) writeFileSync(join(binDir, name), "#!/bin/sh\n");
  }
  return dir;
}

function writeBins(dir: string, names: string[]): void {
  const binDir = join(dir, "frontend", "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  for (const name of names) writeFileSync(join(binDir, name), "#!/bin/sh\n");
}

const fakeDeps = (hit = false): SharedDeps => ({
  hash: "abcdef123456",
  dir: "/tmp/fake-deps",
  nodeModules: "/tmp/fake-deps/node_modules",
  hit,
});

describe("toolchain preflight", () => {
  test("skips non-git fixtures and worktrees without a frontend package", () => {
    const nonGit = fixture({ git: false, lockfile: true });
    expect(runToolchainPreflight({ worktree: nonGit })).toMatchObject({
      ok: true,
      status: "skipped",
    });
    const noPkg = fixture({ pkg: false, lockfile: true });
    expect(runToolchainPreflight({ worktree: noPkg }).status).toBe("skipped");
  });

  test("skips dependency provisioning for lockfile-less fixtures instead of invoking npm", () => {
    let called = 0;
    const dir = fixture({ lockfile: false, bins: [] });
    const res = runToolchainPreflight({
      worktree: dir,
      ensureDeps: () => {
        called += 1;
        return fakeDeps();
      },
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("skipped");
    expect(called).toBe(0);
  });

  test("passes when local bins already exist without calling the installer", () => {
    let called = 0;
    const dir = fixture({ lockfile: true, bins: ["tsc", "vitest", "next"] });
    const res = runToolchainPreflight({
      worktree: dir,
      ensureDeps: () => {
        called += 1;
        return fakeDeps();
      },
    });
    expect(res).toMatchObject({ ok: true, status: "passed" });
    expect(res.missingBins).toBeUndefined();
    expect(called).toBe(0);
  });

  test("provisions missing deps via the injected installer and then passes", () => {
    const dir = fixture({ lockfile: true });
    let called = 0;
    const res = runToolchainPreflight({
      worktree: dir,
      ensureDeps: () => {
        called += 1;
        writeBins(dir, ["tsc", "vitest", "next"]);
        return fakeDeps();
      },
    });
    expect(called).toBe(1);
    expect(res).toMatchObject({ ok: true, status: "passed" });
    expect(res.checks.some((c) => c.name === "frontend-deps" && c.ok)).toBe(true);
  });

  test("fails closed with infra_unavailable when provisioning throws or bins stay missing", () => {
    const dir = fixture({ lockfile: true });
    const thrown = runToolchainPreflight({
      worktree: dir,
      ensureDeps: () => {
        throw new Error("npm ci exited 1");
      },
    });
    expect(thrown).toMatchObject({
      ok: false,
      status: "failed",
      failureKind: "infra_unavailable",
    });
    expect(thrown.summary).toMatch(/npm ci exited 1/);

    const missing = runToolchainPreflight({
      worktree: dir,
      ensureDeps: () => fakeDeps(),
    });
    expect(missing).toMatchObject({
      ok: false,
      status: "failed",
      failureKind: "infra_unavailable",
    });
    expect(missing.missingBins).toEqual(["tsc", "vitest", "next"]);
  });

  test("classifies missing-binary toolchain output only", () => {
    expect(classifyToolchainFailure("spawn vitest ENOENT")).toBe(true);
    expect(classifyToolchainFailure("sh: 1: tsc: not found")).toBe(true);
    expect(classifyToolchainFailure("vitest: not found")).toBe(true);
    expect(classifyToolchainFailure("'tsc' is not recognized as an internal or external command")).toBe(true);
    expect(classifyToolchainFailure("process exited with status 127")).toBe(true);
    expect(classifyToolchainFailure("error TS2322: Type 'string' is not assignable to type 'number'")).toBe(false);
    expect(classifyToolchainFailure("AssertionError: expected 2 to be 3")).toBe(false);
  });
});
