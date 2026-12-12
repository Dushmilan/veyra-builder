import { test, expect, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, runMigrations } from "./db";
import { createOrganization, getOrganization } from "./orgs";

// Isolated sqlite root so this suite never touches the developer
// checkout's data/ dir (same pattern as other lib suites).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-orgs-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-orgs-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

test("createOrganization writes org + project profile + open session with budget", () => {
  const org = createOrganization({ name: "Acme", slug: "acme", businessType: "consulting", tokenBudget: 500000 });
  expect(org.slug).toBe("acme");
  expect(getOrganization("acme")?.name).toBe("Acme");
});
test("createOrganization rejects invalid slug", () => {
  expect(() => createOrganization({ name: "X", slug: "Bad Slug!", businessType: "services", tokenBudget: 1 })).toThrow(/slug/i);
});
test("createOrganization rejects duplicate slug", () => {
  createOrganization({ name: "A", slug: "dupe", businessType: "agency", tokenBudget: 1 });
  expect(() => createOrganization({ name: "B", slug: "dupe", businessType: "agency", tokenBudget: 1 })).toThrow(/exists|unique/i);
});
