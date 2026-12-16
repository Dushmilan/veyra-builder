import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, runMigrations } from "../lib/db";
import {
  checkMigrationSafety,
  destructiveOverrideReason,
  scanPatchForSecrets,
} from "../lib/diffguard";
import { checkMigrations, checkSecrets, validateCommit, type RunCheck } from "./validate";

// Isolated sqlite root (same pattern as worker/validate.test.ts).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task42-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task42-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

/** Fixture repo acting as a VEYRA checkout; returns dir + HEAD. */
function makeFixtureRepo(extraCommits: Record<string, string>[] = []): {
  dir: string;
  sha: string;
} {
  const dir = join(tmpdir(), `veyra-gates-src-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: dir });
  execFileSync("git", ["config", "user.name"], { cwd: dir });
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
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  return { dir, sha };
}

describe("secret-scan gate (pure)", () => {
  test("secretDenied: fake anthropic key in added lines fails", () => {
    const patch = [
      "diff --git a/backend/config.ts b/backend/config.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/backend/config.ts",
      "@@ -0,0 +1,2 @@",
      '+export const KEY = "sk-ant-xyzABC1234567890";',
      "+export const plain = 1;",
    ].join("\n");
    const res = checkSecrets(patch);
    expect(res.name).toBe("secret-scan");
    expect(res.ok).toBe(false);
    expect(res.output).toContain("sk-ant");
    expect(res.output).not.toContain("sk-ant-xyzABC1234567890");
  });

  test("secretDenied: AWS key, private key block, and secret assignment fail", () => {
    const patch = [
      "+++ b/backend/keys.ts",
      "@@ -0,0 +1,3 @@",
      '+const aws = "AKIAZZZZZZZZZZZZZZZZ";',
      "+-----BEGIN RSA PRIVATE KEY-----",
      '+const cfg = { api_key: "abcdefgh12345678" };',
    ].join("\n");
    const findings = scanPatchForSecrets(patch);
    expect(findings.map((f) => f.kind).sort()).toEqual(
      ["aws-access-key", "private-key", "secret-assignment"].sort()
    );
    expect(checkSecrets(patch).ok).toBe(false);
  });

  test("context and removed lines are not scanned; clean patch passes", () => {
    const patch = [
      "+++ b/backend/keys.ts",
      "@@ -1,2 +1,2 @@",
      '-const old = "AKIAZZZZZZZZZZZZZZZZ";',
      " const kept = 1;",
      "+const added = 2;",
    ].join("\n");
    const res = checkSecrets(patch);
    expect(res).toMatchObject({ name: "secret-scan", ok: true });
  });

  test("redacted excerpt never contains the full secret", () => {
    const secret = "sk-ant-xyzABC1234567890";
    const findings = scanPatchForSecrets(`+++ b/a.ts\n@@ -0,0 +1 @@\n+x = "${secret}";`);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.excerpt).not.toContain(secret);
  });
});

describe("migration-safety gate (pure)", () => {
  test("dropTableDenied: DROP TABLE fails without override", () => {
    const sql = "CREATE TABLE t (id bigint, organization_id bigint);\nDROP TABLE t;\n";
    const res = checkMigrationSafety(sql, "backend/migrations/0002_x.sql");
    expect(res.ok).toBe(false);
    expect(res.violations.length).toBeGreaterThan(0);
    expect(checkMigrations([{ path: "backend/migrations/0002_x.sql", sql }])).toMatchObject({
      name: "migration-safety",
      ok: false,
    });
  });

  test("dropTableDenied: ALTER ... DROP COLUMN fails without override", () => {
    const sql = "ALTER TABLE t DROP COLUMN old_col;\n";
    expect(checkMigrationSafety(sql, "backend/migrations/0003_x.sql").ok).toBe(false);
  });

  test("explicit override with reason passes and stays auditable", () => {
    const sql =
      "-- veyra-allow-destructive: full rebuild after tenant split\nDROP TABLE legacy;\n";
    expect(destructiveOverrideReason(sql)).toBe("full rebuild after tenant split");
    const res = checkMigrations([{ path: "backend/migrations/0004_x.sql", sql }]);
    expect(res.ok).toBe(true);
    expect(res.output).toContain("full rebuild after tenant split");
  });

  test("bare marker without reason does not waive; marker in string literal does not waive", () => {
    const bare = "-- veyra-allow-destructive\nDROP TABLE t;\n";
    expect(destructiveOverrideReason(bare)).toBeNull();
    expect(checkMigrationSafety(bare, "m.sql").ok).toBe(false);
    const smuggled = "INSERT INTO t (note) VALUES ('veyra-allow-destructive: sneaky');\nDROP TABLE t;\n";
    expect(checkMigrationSafety(smuggled, "m.sql").ok).toBe(false);
  });

  test("additiveMigrationPasses: CREATE/ADD COLUMN/INSERT pass", () => {
    const sql = [
      "CREATE TABLE widgets (id bigint, organization_id bigint);",
      "CREATE UNIQUE INDEX idx_widgets_id ON widgets (id);",
      "ALTER TABLE widgets ADD COLUMN name text;",
      "INSERT INTO widgets (id, organization_id) VALUES (1, 1);",
    ].join("\n");
    const res = checkMigrations([{ path: "backend/migrations/0001_init.sql", sql }]);
    expect(res).toMatchObject({ name: "migration-safety", ok: true });
    expect(res.output).toContain("additive-only PASS");
  });

  test("non-additive RENAME fails (stricter than the diff SQL scan)", () => {
    const sql = "ALTER TABLE widgets RENAME COLUMN name TO title;\n";
    expect(checkMigrationSafety(sql, "backend/migrations/0005_x.sql").ok).toBe(false);
  });

  test("tenancy is enforced even with an override", () => {
    const sql =
      "-- veyra-allow-destructive: rebuilding table\nCREATE TABLE t (id bigint);\n";
    const res = checkMigrationSafety(sql, "backend/migrations/0006_x.sql");
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.rule === "missing-organization-id")).toBe(true);
  });

  test("no new migrations passes vacuously", () => {
    expect(checkMigrations([])).toMatchObject({ name: "migration-safety", ok: true });
  });
});

describe("gates run inside validateCommit", () => {
  const greenCheck: RunCheck = () => ({ ok: true, output: "" });

  test("secret in diff fails secret-scan without running the toolchain", () => {
    const { dir, sha } = makeFixtureRepo([
      { "backend/config.ts": 'export const KEY = "sk-ant-xyzABC1234567890";\n' },
    ]);
    let calls = 0;
    const res = validateCommit(sha, {
      repoDir: dir,
      recordRun: false,
      runCheck: () => {
        calls += 1;
        return greenCheck([], "");
      },
    });
    expect(res.ok).toBe(false);
    expect(res.checks.map((c) => c.name)).toEqual(["diff-guard", "secret-scan"]);
    expect(res.checks[1]).toMatchObject({ name: "secret-scan", ok: false });
    expect(calls).toBe(0);
  });

  test("non-additive migration fails migration-safety after diff-guard passes", () => {
    const { dir, sha } = makeFixtureRepo([
      {
        "backend/migrations/0001_init.sql":
          "CREATE TABLE widgets (id bigint, organization_id bigint);\nALTER TABLE widgets RENAME COLUMN id TO wid;\n",
      },
    ]);
    let calls = 0;
    const res = validateCommit(sha, {
      repoDir: dir,
      recordRun: false,
      runCheck: () => {
        calls += 1;
        return greenCheck([], "");
      },
    });
    expect(res.ok).toBe(false);
    // RENAME is not destructive-SQL, so diff-guard passes; the new gate catches it.
    expect(res.checks.map((c) => c.name)).toEqual(["diff-guard", "secret-scan", "migration-safety"]);
    expect(res.checks[0]).toMatchObject({ ok: true });
    expect(res.checks[2]).toMatchObject({ name: "migration-safety", ok: false });
    expect(calls).toBe(0);
  });

  test("frontend-only diff with a secret still fails secret-scan before the toolchain", () => {
    const { dir, sha } = makeFixtureRepo([
      { "frontend/config.ts": 'export const KEY = "sk-ant-xyzABC1234567890";\n' },
    ]);
    let calls = 0;
    const res = validateCommit(sha, {
      repoDir: dir,
      recordRun: false,
      runCheck: () => {
        calls += 1;
        return greenCheck([], "");
      },
    });
    expect(res.ok).toBe(false);
    expect(res.checks.map((c) => c.name)).toEqual(["diff-guard", "secret-scan"]);
    expect(res.checks[1]).toMatchObject({ name: "secret-scan", ok: false });
    expect(calls).toBe(0);
  });

  test("clean commit passes all static gates then the toolchain", () => {
    const { dir, sha } = makeFixtureRepo([
      {
        "backend/migrations/0001_init.sql":
          "CREATE TABLE widgets (id bigint, organization_id bigint);\n",
      },
    ]);
    const res = validateCommit(sha, { repoDir: dir, recordRun: false, runCheck: greenCheck });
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
  });
});
