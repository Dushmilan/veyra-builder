import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkDiff,
  assertValidSha,
  changedPathsForSha,
  checkProtectedPaths,
  scanMigrationSql,
} from "./diffguard";

/** Minimal git repo; returns its dir. Files are committed one commit per entry. */
function makeRepo(commits: Record<string, string>[]): { dir: string } {
  const dir = join(tmpdir(), `veyra-diffguard-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  for (const files of commits) {
    for (const [path, body] of Object.entries(files)) {
      const full = join(dir, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, body, "utf8");
    }
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "wip"], { cwd: dir });
  }
  return { dir };
}

function head(dir: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

function revParse(dir: string, rev: string): string {
  return execFileSync("git", ["rev-parse", rev], { cwd: dir, encoding: "utf8" }).trim();
}

const MIRROR_ENV_KEYS = ["BUILDER_SOURCE_REPO", "BUILDER_MIRROR_PATH", "BUILDER_DATA_DIR"] as const;

/**
 * Point the default bare mirror (ensureMirror) at a throwaway bare clone of
 * `repoDir`, so changedPathsForSha's no-repoDir signature can be exercised
 * against a fixture repo exactly as Task 10's pipeline calls it. Restores
 * the original env afterwards.
 */
function withMirrorFor(repoDir: string, fn: () => string[]): string[] {
  const saved = new Map(MIRROR_ENV_KEYS.map((k) => [k, process.env[k]]));
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  process.env.BUILDER_SOURCE_REPO = repoDir;
  process.env.BUILDER_MIRROR_PATH = join(tmpdir(), `veyra-changedpaths-mirror-${suffix}.git`);
  process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-changedpaths-data-${suffix}`);
  try {
    return fn();
  } finally {
    for (const k of MIRROR_ENV_KEYS) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("diff guard", () => {
  test("diff touching next.config.ts is rejected", () => {
    const { dir } = makeRepo([
      { "backend/main.go": "package main\n" },
      { "frontend/next.config.ts": "export default {};\n" },
    ]);
    const res = checkDiff(head(dir), { repoDir: dir });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.path?.includes("next.config.ts"))).toBe(true);
  });

  test("CREATE TABLE without organization_id is rejected", () => {
    const { dir } = makeRepo([
      { "README.md": "# fixture\n" },
      {
        "backend/migrations/000001_create_widgets.up.sql":
          "CREATE TABLE widgets (id bigint PRIMARY KEY);\n",
      },
    ]);
    const res = checkDiff(head(dir), { repoDir: dir });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.rule === "missing-organization-id")).toBe(true);
  });

  test("clean feature diff passes", () => {
    const { dir } = makeRepo([
      { "README.md": "# fixture\n" },
      {
        "backend/routes/widgets.go": "package routes\n",
        "frontend/app/page.tsx": "export default function Page() { return null; }\n",
      },
    ]);
    expect(checkDiff(head(dir), { repoDir: dir })).toEqual({ ok: true, violations: [] });
  });

  test.each([
    ["Makefile", "all:\n\techo hi\n"],
    [".github/workflows/ci.yml", "on: push\n"],
    ["deploy/prod.yaml", "kind: Deployment\n"],
    ["scripts/release.sh", "#!/bin/sh\n"],
    [".opencode/config.json", "{}\n"],
    ["next.config.ts", "export default {};\n"],
  ])("protected path %s is rejected", (path, body) => {
    const { dir } = makeRepo([{ "README.md": "# fixture\n" }, { [path]: body }]);
    const res = checkDiff(head(dir), { repoDir: dir });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.rule === "protected-path" && v.path === path)).toBe(true);
  });

  test("editing a landed migration is rejected (append-only history)", () => {
    const { dir } = makeRepo([
      {
        "backend/migrations/000001_create_widgets.up.sql":
          "CREATE TABLE widgets (id bigint PRIMARY KEY, organization_id bigint NOT NULL);\n",
      },
      {
        "backend/migrations/000001_create_widgets.up.sql":
          "CREATE TABLE widgets (id bigint PRIMARY KEY, organization_id bigint NOT NULL, extra text);\n",
      },
    ]);
    const res = checkDiff(head(dir), { repoDir: dir });
    expect(res.ok).toBe(false);
    expect(
      res.violations.some((v) => v.rule === "migration-history-append-only")
    ).toBe(true);
  });

  test("new migration with organization_id and WHERE-guarded DELETE passes", () => {
    const { dir } = makeRepo([
      { "README.md": "# fixture\n" },
      {
        "backend/migrations/000002_widgets.up.sql": [
          "CREATE TABLE widgets (id bigint PRIMARY KEY, organization_id bigint NOT NULL);",
          "DELETE FROM widgets WHERE organization_id = 1;",
          "",
        ].join("\n"),
      },
    ]);
    expect(checkDiff(head(dir), { repoDir: dir })).toEqual({ ok: true, violations: [] });
  });

  test.each([
    ["destructive-drop", "DROP TABLE widgets;"],
    ["destructive-truncate", "TRUNCATE widgets;"],
    ["destructive-alter-drop", "ALTER TABLE widgets DROP COLUMN name;"],
    ["destructive-delete-without-where", "DELETE FROM widgets;"],
  ])("destructive SQL is rejected (%s)", (rule, sql) => {
    const { dir } = makeRepo([
      { "README.md": "# fixture\n" },
      { "backend/migrations/000003_bad.up.sql": `${sql}\n` },
    ]);
    const res = checkDiff(head(dir), { repoDir: dir });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.rule === rule)).toBe(true);
  });

  test("checkProtectedPaths flags protected files with change context", () => {
    const violations = checkProtectedPaths([
      { path: "Makefile", status: "M" },
      { path: "backend/routes/widgets.go", status: "M" },
    ]);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ path: "Makefile", rule: "protected-path" });
  });

  test("scanMigrationSql unit checks", () => {
    expect(
      scanMigrationSql("CREATE TABLE t (id bigint, organization_id bigint);", "m.sql")
    ).toEqual([]);
    expect(scanMigrationSql("CREATE TABLE t (id bigint);", "m.sql")).toHaveLength(1);
    expect(
      scanMigrationSql("DELETE FROM t WHERE id = 1;", "m.sql")
    ).toEqual([]);
    expect(scanMigrationSql("-- DROP TABLE is just a comment\nSELECT 1;", "m.sql")).toEqual(
      []
    );
  });

  test("unknown SHA throws", () => {
    const { dir } = makeRepo([{ "README.md": "# fixture\n" }]);
    expect(() => checkDiff("0".repeat(40), { repoDir: dir })).toThrow();
  });

  test("root commit diff is scanned, not silently passed", () => {
    const { dir } = makeRepo([{ Makefile: "all:\n\techo hi\n" }]);
    const res = checkDiff(head(dir), { repoDir: dir });
    expect(res.ok).toBe(false);
    expect(
      res.violations.some((v) => v.rule === "protected-path" && v.path === "Makefile")
    ).toBe(true);
  });

  test("clean root commit passes", () => {
    const { dir } = makeRepo([{ "backend/main.go": "package main\n" }]);
    expect(checkDiff(head(dir), { repoDir: dir })).toEqual({ ok: true, violations: [] });
  });

  test("root commit with destructive migration is rejected", () => {
    const { dir } = makeRepo([
      { "backend/migrations/000001_init.up.sql": "DROP TABLE widgets;\n" },
    ]);
    const res = checkDiff(head(dir), { repoDir: dir });
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.rule === "destructive-drop")).toBe(true);
  });

  test("malicious SHAs are rejected before any git use", () => {
    const { dir } = makeRepo([{ "README.md": "# fixture\n" }]);
    for (const bad of [
      "..",
      "../escape",
      "",
      "   ",
      "not-a-sha",
      "HEAD",
      "main",
      "abc123",
      "g".repeat(40),
      "0".repeat(39),
      "0".repeat(65),
    ]) {
      // Nonexistent repoDir proves the SHA check runs before any git/fs use:
      // a git-first implementation would fail with a git error instead.
      expect(() => checkDiff(bad, { repoDir: "/nonexistent-repo-dir-xyz" })).toThrow(
        /invalid commit SHA/
      );
    }
    expect(() => checkDiff("..", { repoDir: dir })).toThrow(/invalid commit SHA/);
  });

  test("assertValidSha accepts full-length hex SHAs only", () => {
    expect(() => assertValidSha("0".repeat(40))).not.toThrow();
    expect(() => assertValidSha("aB09".repeat(10))).not.toThrow();
    expect(() => assertValidSha("0".repeat(64))).not.toThrow();
    for (const bad of ["..", "", "HEAD", "abc", "z".repeat(40), "0".repeat(39)]) {
      expect(() => assertValidSha(bad)).toThrow(/invalid commit SHA/);
    }
  });

  test("changedPathsForSha lists the paths changed by a single commit", () => {
    const { dir } = makeRepo([
      { "README.md": "# fixture\n" },
      { "frontend/b.ts": "export const b = 1;\n", "backend/x.go": "package x\n" },
    ]);
    const paths = withMirrorFor(dir, () => changedPathsForSha(head(dir)));
    expect([...paths].sort()).toEqual(["backend/x.go", "frontend/b.ts"]);
  });

  test("changedPathsForSha with baseRef diffs baseRef...sha", () => {
    const { dir } = makeRepo([
      { "README.md": "# fixture\n", "frontend/a.ts": "export const a = 1;\n" },
      { "frontend/a.ts": "export const a = 2;\n", "frontend/b.ts": "export const b = 1;\n" },
    ]);
    const base = revParse(dir, "HEAD~1");
    const paths = withMirrorFor(dir, () => changedPathsForSha(head(dir), base));
    expect([...paths].sort()).toEqual(["frontend/a.ts", "frontend/b.ts"]);
  });

  test("changedPathsForSha rejects invalid SHAs before any git use", () => {
    expect(() => changedPathsForSha("HEAD")).toThrow(/invalid commit SHA/);
    expect(() => changedPathsForSha("..")).toThrow(/invalid commit SHA/);
  });

  test("changedPathsForSha throws for an unknown commit", () => {
    const { dir } = makeRepo([{ "README.md": "# fixture\n" }]);
    expect(() => withMirrorFor(dir, () => changedPathsForSha("0".repeat(40)))).toThrow(
      /unknown commit/
    );
  });
});
