import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { Client } from "pg";
import { closeDb, runMigrations } from "./db";
import { allocatePorts } from "./ports";
import { provisionDatabase, provisionOrg, writeEnvFile } from "./provision";

// Isolate provisioning side effects (bare mirror, worktrees, sqlite) under tmp
// so the task-3 suite never touches the developer checkout's data/ dir.
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task3-${process.pid}`);
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task3-${process.pid}.db`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

describe("provisioning", () => {
  test("second provision of same slug is a no-op", async () => {
    const a = await provisionOrg("acme");
    const b = await provisionOrg("acme");
    expect(b.dbName).toBe(a.dbName);
  }, 180_000);

  test("re-provision keeps worktree, branch and ports stable", async () => {
    const a = await provisionOrg("acme");
    const b = await provisionOrg("acme");
    expect(b.worktree).toBe(a.worktree);
    expect(b.branch).toBe("org/acme");
    expect(b.apiPort).toBe(a.apiPort);
    expect(b.webPort).toBe(a.webPort);
    expect(b.appUrl).toBe("http://org-acme.localhost");
  }, 180_000);

  test("provisionDatabase is idempotent", async () => {
    const a = await provisionDatabase("acme");
    const b = await provisionDatabase("acme");
    expect(a.dbName).toBe("bop_org_acme");
    expect(b.dbName).toBe(a.dbName);
    expect(b.appUrl).toBe("http://org-acme.localhost");
  }, 180_000);

  test("migration bookkeeping matches golang-migrate single-row layout", async () => {
    await provisionOrg("acme");
    const client = new Client({
      host: process.env.BUILDER_PGHOST ?? "localhost",
      port: Number(process.env.BUILDER_PGPORT ?? 5440),
      user: process.env.BUILDER_PGUSER ?? "builder",
      password: process.env.BUILDER_PGPASSWORD ?? "builder",
      database: "bop_org_acme",
    });
    await client.connect();
    try {
      const { rows } = await client.query("SELECT version, dirty FROM schema_migrations");
      expect(rows).toHaveLength(1);
      expect(rows[0].dirty).toBe(false);
    } finally {
      await client.end();
    }
  }, 180_000);

  test("allocatePorts is idempotent per slug+kind and unique across slugs", () => {
    const a1 = allocatePorts("ports-a", "preview");
    const a2 = allocatePorts("ports-a", "preview");
    expect(a2).toEqual(a1);
    const b = allocatePorts("ports-b", "preview");
    expect(b.apiPort).not.toBe(a1.apiPort);
    expect(b.webPort).not.toBe(a1.webPort);
  });

  test("writeEnvFile writes expected keys and returns its path", () => {
    const dir = join(process.env.BUILDER_DATA_DIR as string, "envtest");
    mkdirSync(dir, { recursive: true });
    const vars = {
      DATABASE_URL: "postgres://bop_app:devpassword@localhost:5440/bop_org_acme",
      REDIS_URL: "redis://localhost:6385",
      VEYRA_ENV_PREFIX: "org-acme",
      APP_BASE_URL: "http://org-acme.localhost",
      API_URL: "http://localhost:8200",
    };
    const path = writeEnvFile(dir, vars);
    expect(path).toBe(join(dir, ".env"));
    const body = readFileSync(path, "utf8");
    for (const [k, v] of Object.entries(vars)) {
      expect(body).toContain(`${k}=${v}`);
    }
  });

  test("provisionOrg rejects invalid slugs before any side effect", async () => {
    await expect(provisionOrg("ACME!!")).rejects.toThrow(/invalid slug/);
    await expect(provisionOrg("")).rejects.toThrow(/invalid slug/);
  });
});
