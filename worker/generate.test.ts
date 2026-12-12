import { expect, test, beforeAll, beforeEach, vi, type Mock } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { createOrganization } from "../lib/orgs";
import { listVersions } from "./iterations";
import {
  generateInitialVersion,
  getGenerationStatus,
  type GenerateDeps,
} from "./generate";

// Isolated sqlite root so this suite never touches the developer
// checkout's data/ dir (same pattern as other worker suites).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-generate-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-generate-${process.pid}`);

const DB_PATH = process.env.BUILDER_DB_PATH as string;
const DATA_DIR = process.env.BUILDER_DATA_DIR as string;

function wipeDb(): void {
  closeDb();
  rmSync(DB_PATH, { force: true });
  rmSync(`${DB_PATH}-wal`, { force: true });
  rmSync(`${DB_PATH}-shm`, { force: true });
  rmSync(DATA_DIR, { recursive: true, force: true });
  runMigrations();
}

beforeAll(() => {
  wipeDb();
});

beforeEach(() => {
  wipeDb();
});

// Valid 40-hex SHAs: the real recordVersion guard (assertValidSha) rejects
// anything else, so the plan's "sha-v1"/"sha-1" placeholders are spelled
// here as distinct hex SHAs with the same roles.
const HEAD_V1 = "a".repeat(40);
const HEAD_1 = "b".repeat(40);
const HEAD_2 = "c".repeat(40);
const HEAD_BAD = "d".repeat(40);

const EMPTY_COUNTS = {
  users: 0,
  workspaces: 0,
  spaces: 0,
  folders: 0,
  lists: 0,
  tasks: 0,
  savedViews: 0,
  templates: 0,
  clients: 0,
  projects: 0,
  invoices: 0,
};

export interface FakeGenerateDeps extends GenerateDeps {
  provisionOrg: Mock;
  runAgent: Mock;
  validateCommit: Mock;
  seedPreviewDb: Mock;
  publishVersion: Mock;
  isBudgetExhausted: Mock;
  reserveTokens: Mock;
  estimateTokens: Mock;
}

/** Flip is_active to versionId in the temp DB (stands in for the real publish flip). */
function flipActiveInDb(versionId: number): void {
  const db = getDb();
  const env = db
    .prepare("SELECT environment_id FROM preview_versions WHERE id = ?")
    .get(versionId) as { environment_id: number } | undefined;
  if (!env) throw new Error(`no such version ${versionId}`);
  db.prepare("UPDATE preview_versions SET is_active = 0 WHERE environment_id = ?").run(env.environment_id);
  db.prepare("UPDATE preview_versions SET is_active = 1 WHERE id = ?").run(versionId);
}

function fakeDeps({ head }: { head: string }): FakeGenerateDeps {
  return {
    provisionOrg: vi.fn(async (slug: string) => ({ worktree: join(tmpdir(), `wt-${slug}`) })),
    runAgent: vi.fn(async () => ({
      commitSha: head,
      sessionId: "ses_test",
      usage: { input: 1, output: 1, total: 2 },
    })),
    validateCommit: vi.fn((_sha: string) => ({ ok: true, checks: [], buildLog: "all checks passed" })),
    seedPreviewDb: vi.fn(async () => ({ orgId: "org", userId: "user", counts: EMPTY_COUNTS })),
    publishVersion: vi.fn(async (versionId: number) => {
      flipActiveInDb(versionId);
      return {
        releaseDir: join("releases", String(versionId)),
        apiPort: 4901,
        webPort: 5901,
      };
    }),
    isBudgetExhausted: vi.fn((_slug: string) => false),
    reserveTokens: vi.fn((_sessionId: number, _n: number) => 1),
    estimateTokens: vi.fn((_prompt: string) => 100),
  };
}

function brokeDeps(): FakeGenerateDeps {
  const deps = fakeDeps({ head: HEAD_V1 });
  return {
    ...deps,
    runAgent: vi.fn(async () => {
      throw new Error("agent must not run when the budget is exhausted");
    }),
    isBudgetExhausted: vi.fn((_slug: string) => true),
  };
}

function failingValidationDeps(): FakeGenerateDeps {
  const deps = fakeDeps({ head: HEAD_BAD });
  return {
    ...deps,
    validateCommit: vi.fn((_sha: string) => ({
      ok: false,
      checks: [{ name: "go test", ok: false, output: "FAIL" }],
      buildLog: "FAIL: go test — see log",
    })),
  };
}

test("generateInitialVersion provisions, runs agent, validates, records, seeds, publishes, returns preview URL", async () => {
  createOrganization({ name: "Acme", slug: "acme", businessType: "consulting", tokenBudget: 500000 });
  const deps = fakeDeps({ head: HEAD_V1 });
  const out = await generateInitialVersion("acme", deps);
  expect(out.versionId).toBe(1);
  expect(out.previewUrl).toContain("acme");
  expect(deps.validateCommit).toHaveBeenCalledWith(HEAD_V1);
  expect(getGenerationStatus("acme").status).toBe("done");
});

test("budget exhausted blocks generation before the agent turn", async () => {
  createOrganization({ name: "Broke", slug: "broke", businessType: "agency", tokenBudget: 10 });
  const deps = brokeDeps();
  await expect(generateInitialVersion("broke", deps)).rejects.toThrow(/budget/i);
  expect(deps.runAgent).not.toHaveBeenCalled();
  expect(deps.provisionOrg).not.toHaveBeenCalled();
  expect(getGenerationStatus("broke").status).toBe("failed");
});

test("validation failure leaves no active version and marks the job failed with the log", async () => {
  createOrganization({ name: "Bad", slug: "bad", businessType: "services", tokenBudget: 500000 });
  const deps = failingValidationDeps();
  await expect(generateInitialVersion("bad", deps)).rejects.toThrow();
  expect(listVersions("bad").filter((v) => v.isActive)).toHaveLength(0);
  expect(listVersions("bad")).toHaveLength(0);
  expect(deps.seedPreviewDb).not.toHaveBeenCalled();
  expect(deps.publishVersion).not.toHaveBeenCalled();
  const status = getGenerationStatus("bad");
  expect(status.status).toBe("failed");
  expect(status.error).toMatch(/valid/i);
  const runs = getDb()
    .prepare("SELECT * FROM validation_runs WHERE commit_sha = ?")
    .all(HEAD_BAD) as unknown[];
  expect(runs).toHaveLength(1);
});

test("second generation for the same org creates v2 and keeps v1 history", async () => {
  createOrganization({ name: "Twice", slug: "twice", businessType: "consulting", tokenBudget: 500000 });
  await generateInitialVersion("twice", fakeDeps({ head: HEAD_1 }));
  const out = await generateInitialVersion("twice", fakeDeps({ head: HEAD_2 }));
  expect(out.versionId).toBe(2);
  expect(listVersions("twice")).toHaveLength(2);
});
