import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  depsRoot,
  ensureSharedDeps,
  frontendDirFor,
  lockfileHash,
  sharedDepsDirFor,
} from "./deps";

// Isolated data root so the suite never touches the developer checkout's
// data/ dir (same pattern as the other task suites).
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-deps-${process.pid}`);

beforeAll(() => {
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  mkdirSync(process.env.BUILDER_DATA_DIR as string, { recursive: true });
});

function makeFrontend(files: Record<string, string>): string {
  const dir = join(tmpdir(), `veyra-deps-fe-${process.pid}-${Math.random().toString(36).slice(2, 8)}`, "frontend");
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), body, "utf8");
  }
  return dir;
}

const EMPTY_PKG = JSON.stringify({ name: "frontend", version: "1.0.0", dependencies: {} });

describe("shared frontend deps", () => {
  test("lockfileHash is a stable 12-hex digest of the lockfile", () => {
    const fe = makeFrontend({
      "package.json": EMPTY_PKG,
      "package-lock.json": JSON.stringify({ name: "frontend", lockfileVersion: 3 }),
    });
    const h1 = lockfileHash(fe);
    expect(h1).toMatch(/^[0-9a-f]{12}$/);
    expect(lockfileHash(fe)).toBe(h1);
    expect(lockfileHash(makeFrontend({ "package.json": EMPTY_PKG }))).not.toBe(h1);
  });

  test("lockfileHash prefers the lockfile over package.json", () => {
    const fe = makeFrontend({
      "package.json": EMPTY_PKG,
      "package-lock.json": JSON.stringify({ name: "frontend", lockfileVersion: 3 }),
    });
    const before = lockfileHash(fe);
    writeFileSync(join(fe, "package.json"), JSON.stringify({ name: "frontend", version: "2.0.0" }), "utf8");
    expect(lockfileHash(fe)).toBe(before);
    writeFileSync(join(fe, "package-lock.json"), JSON.stringify({ name: "frontend", lockfileVersion: 3, extra: 1 }), "utf8");
    expect(lockfileHash(fe)).not.toBe(before);
  });

  test("frontendDirFor accepts a worktree root or its frontend dir", () => {
    expect(frontendDirFor("/wt/acme")).toBe(join("/wt/acme", "frontend"));
    expect(frontendDirFor(join("/wt/acme", "frontend"))).toBe(join("/wt/acme", "frontend"));
  });

  test("sharedDepsDirFor rejects malformed hashes", () => {
    expect(() => sharedDepsDirFor("xyz")).toThrow(/invalid deps hash/);
    expect(sharedDepsDirFor("a".repeat(12))).toBe(join(depsRoot(), "a".repeat(12)));
  });

  test("ensureSharedDeps no-ops without a frontend package", () => {
    const empty = join(tmpdir(), `veyra-no-fe-${process.pid}`);
    mkdirSync(empty, { recursive: true });
    expect(ensureSharedDeps(empty)).toBeNull();
    rmSync(empty, { recursive: true, force: true });
  });

  test("miss installs once, hit reuses the stamp and relinks", () => {
    const fe = makeFrontend({ "package.json": EMPTY_PKG });
    const first = ensureSharedDeps(fe);
    expect(first).not.toBeNull();
    expect(first!.hit).toBe(false);
    expect(existsSync(join(first!.dir, ".installed"))).toBe(true);
    // node_modules is a real directory hardlinked to the shared store
    // (a symlink is rejected by Turbopack's workspace-root hermeticity).
    expect(lstatSync(join(fe, "node_modules")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(fe, "node_modules"))).toBe(true);

    // Simulate a wiped worktree link (git clean -fdx removes it): the
    // stamp hit must restore the clone without reinstalling.
    rmSync(join(fe, "node_modules"), { recursive: true, force: true });
    const second = ensureSharedDeps(fe);
    expect(second!.hit).toBe(true);
    expect(second!.nodeModules).toBe(first!.nodeModules);
    expect(existsSync(join(fe, "node_modules"))).toBe(true);
  });

  test("a changed lockfile installs to a new hash dir", () => {
    const fe = makeFrontend({ "package.json": EMPTY_PKG });
    const first = ensureSharedDeps(fe);
    writeFileSync(
      join(fe, "package-lock.json"),
      JSON.stringify({ name: "frontend", lockfileVersion: 3, packages: {} }),
      "utf8"
    );
    const second = ensureSharedDeps(fe);
    expect(second!.hash).not.toBe(first!.hash);
    expect(second!.dir).not.toBe(first!.dir);
    expect(lstatSync(join(fe, "node_modules")).isSymbolicLink()).toBe(false);
  });
});
