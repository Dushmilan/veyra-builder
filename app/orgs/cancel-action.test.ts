import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../../lib/db";
import { createOrganization } from "../../lib/orgs";
import { cancelIterationAction } from "./actions";

// Isolated sqlite root so this suite never touches the developer checkout's
// data/ dir (same pattern as app/orgs/actions.test.ts).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-cancel-action-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-cancel-action-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

let seq = 0;

function seedOrg(): { slug: string; orgId: number } {
  seq += 1;
  const slug = `cancela-${seq}`;
  const org = createOrganization({
    name: slug,
    slug,
    businessType: "consulting",
    tokenBudget: 500000,
  });
  return { slug, orgId: org.id };
}

function seedIteration(orgId: number, status: string): number {
  const row = getDb()
    .prepare(
      "INSERT INTO customization_iterations (organization_id, status) VALUES (?, ?) RETURNING id"
    )
    .get(orgId, status) as { id: number };
  return row.id;
}

function iterationStatus(id: number): string {
  return (getDb().prepare("SELECT status FROM customization_iterations WHERE id = ?").get(id) as {
    status: string;
  }).status;
}

describe("cancelIterationAction", () => {
  test("cancels the org's active iteration server-side and returns ok", async () => {
    const { slug, orgId } = seedOrg();
    const paused = seedIteration(orgId, "paused");
    const running = seedIteration(orgId, "running");

    const result = await cancelIterationAction(slug);

    expect(result).toMatchObject({ ok: true, slug, cancelled: 2 });
    if ("ok" in result) {
      expect(result.iterationIds).toEqual(expect.arrayContaining([paused, running]));
    }
    expect(iterationStatus(paused)).toBe("failed");
    expect(iterationStatus(running)).toBe("failed");
  });

  test("bound-form FormData is accepted; repeat cancel is idempotent ok", async () => {
    const { slug, orgId } = seedOrg();
    const it = seedIteration(orgId, "running");

    const first = await cancelIterationAction(slug, new FormData());
    expect(first).toMatchObject({ ok: true, cancelled: 1, iterationId: it, alreadyCancelled: false });

    const second = await cancelIterationAction(slug, new FormData());
    expect(second).toMatchObject({ ok: true, cancelled: 0, iterationId: it, alreadyCancelled: true });
  });

  test("explicit iteration id is ownership/status checked", async () => {
    const { slug, orgId } = seedOrg();
    const running = seedIteration(orgId, "running");
    const completed = seedIteration(orgId, "completed");

    const ok = await cancelIterationAction(slug, running);
    expect(ok).toMatchObject({ ok: true, iterationId: running, cancelled: 1 });

    const notActive = await cancelIterationAction(slug, completed);
    expect("error" in notActive).toBe(true);
    if ("error" in notActive) expect(notActive.error).toMatch(/only running or paused/);

    const formData = new FormData();
    formData.set("iterationId", "not-a-number");
    const invalid = await cancelIterationAction(slug, formData);
    expect("error" in invalid).toBe(true);
    if ("error" in invalid) expect(invalid.error).toMatch(/invalid iteration id/);

    const { orgId: otherOrg } = seedOrg();
    const otherIt = seedIteration(otherOrg, "running");
    const crossOrg = await cancelIterationAction(slug, otherIt);
    expect("error" in crossOrg).toBe(true);
    if ("error" in crossOrg) expect(crossOrg.error).toMatch(/unknown iteration/);
    expect(iterationStatus(otherIt)).toBe("running");
  });

  test("unknown org and no-active-iteration return errors, never throw", async () => {
    const unknown = await cancelIterationAction("no-such-cancel-action-org");
    expect("error" in unknown).toBe(true);
    if ("error" in unknown) expect(unknown.error).toMatch(/unknown org/);

    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "completed");
    const none = await cancelIterationAction(slug);
    expect("error" in none).toBe(true);
    if ("error" in none) expect(none.error).toMatch(/no active iteration/);
  });
});
