import { describe, expect, test, beforeAll, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../../lib/db";
import { createOrganization } from "../../lib/orgs";

// Isolated sqlite root so this suite never touches the developer checkout's
// data/ dir (same pattern as app/orgs/page.test.ts). The pipeline entry
// points are faked via vi.mock — the actions must delegate with the
// server-resolved iteration id, never a client-supplied one.
const mocks = vi.hoisted(() => ({
  resumeIteration: vi.fn(),
  overrideEscalation: vi.fn(),
  retryEscalated: vi.fn(),
}));
vi.mock("../../worker/pipeline", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../worker/pipeline")>();
  return {
    ...orig,
    resumeIteration: mocks.resumeIteration,
    overrideEscalation: mocks.overrideEscalation,
    retryEscalated: mocks.retryEscalated,
  };
});

import {
  overrideEscalationAction,
  resumeIterationAction,
  retryEscalationAction,
} from "./actions";

process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task11-actions-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task11-actions-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
  mocks.resumeIteration.mockReset().mockResolvedValue(undefined);
  mocks.overrideEscalation.mockReset().mockResolvedValue(undefined);
  mocks.retryEscalated.mockReset().mockResolvedValue(undefined);
});

let seq = 0;

/** Seed one org; returns its id. */
function seedOrg(): { slug: string; orgId: number } {
  seq += 1;
  const slug = `t11-${seq}`;
  const org = createOrganization({ name: slug, slug, businessType: "consulting", tokenBudget: 500000 });
  return { slug, orgId: org.id };
}

/** Seed one iteration row directly (status machine inserts in other suites do the same). */
function seedIteration(orgId: number, status: string): number {
  const row = getDb()
    .prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, ?) RETURNING id")
    .get(orgId, status) as { id: number };
  return row.id;
}

function iterationStatus(id: number): string {
  return (getDb().prepare("SELECT status FROM customization_iterations WHERE id = ?").get(id) as { status: string }).status;
}

const VALID_REASON = "visual defects accepted for launch";

describe("resumeIterationAction", () => {
  test("happy path delegates with the latest paused iteration id resolved server-side", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "paused");
    seedIteration(orgId, "escalated"); // newer, but not paused — must be skipped
    const latestPaused = seedIteration(orgId, "paused");

    const result = await resumeIterationAction(slug);

    expect(result).toMatchObject({ ok: true, iterationId: latestPaused });
    expect(mocks.resumeIteration).toHaveBeenCalledTimes(1);
    expect(mocks.resumeIteration).toHaveBeenCalledWith(latestPaused);
  });

  test("bound-form trailing FormData is accepted and ignored", async () => {
    const { slug, orgId } = seedOrg();
    const paused = seedIteration(orgId, "paused");

    const result = await resumeIterationAction(slug, new FormData());

    expect(result).toMatchObject({ ok: true, iterationId: paused });
    expect(mocks.resumeIteration).toHaveBeenCalledWith(paused);
  });

  test("resume on a non-paused org is rejected and the pipeline is not called", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "running");
    seedIteration(orgId, "completed");

    const result = await resumeIterationAction(slug);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/no paused iteration/);
    expect(mocks.resumeIteration).not.toHaveBeenCalled();
  });

  test("unknown slug is rejected and the pipeline is not called", async () => {
    const result = await resumeIterationAction("no-such-org-t11");

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/unknown org/);
    expect(mocks.resumeIteration).not.toHaveBeenCalled();
  });
});

describe("overrideEscalationAction", () => {
  test("happy path delegates with resolved id, operator actor and trimmed reason", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "paused"); // newer paused must not shadow the escalated row below
    const escalated = seedIteration(orgId, "escalated");

    const result = await overrideEscalationAction(slug, `  ${VALID_REASON}  `);

    expect(result).toMatchObject({ ok: true, iterationId: escalated });
    expect(mocks.overrideEscalation).toHaveBeenCalledTimes(1);
    expect(mocks.overrideEscalation).toHaveBeenCalledWith(escalated, "operator", VALID_REASON);
  });

  test("empty reason is rejected before the pipeline is called", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "escalated");

    const result = await overrideEscalationAction(slug, "");

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/at least 10 characters/);
    expect(mocks.overrideEscalation).not.toHaveBeenCalled();
  });

  test("whitespace-only and short (<10 chars) reasons are rejected before the pipeline is called", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "escalated");

    for (const reason of ["          ", "too short"]) {
      const result = await overrideEscalationAction(slug, reason);
      expect("error" in result).toBe(true);
      if ("error" in result) expect(result.error).toMatch(/at least 10 characters/);
    }
    expect(mocks.overrideEscalation).not.toHaveBeenCalled();
  });

  test("gate-failed escalation is rejected by the pipeline and nothing is promoted", async () => {
    const { slug, orgId } = seedOrg();
    const escalated = seedIteration(orgId, "escalated");
    mocks.overrideEscalation.mockRejectedValue(
      new Error(
        "override is only allowed for escalations caused by blocking visual defects (critical/high review defects); gate failures (protected path, secret scan, migration safety, scope, type, test, build) cannot be overridden"
      )
    );

    const result = await overrideEscalationAction(slug, VALID_REASON);

    expect(mocks.overrideEscalation).toHaveBeenCalledTimes(1);
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/only allowed for escalations caused by blocking visual defects/);
    expect(iterationStatus(escalated)).toBe("escalated");
  });

  test("no escalated iteration is rejected and the pipeline is not called", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "paused");

    const result = await overrideEscalationAction(slug, VALID_REASON);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/no escalated iteration/);
    expect(mocks.overrideEscalation).not.toHaveBeenCalled();
  });

  test("unknown slug is rejected and the pipeline is not called", async () => {
    const result = await overrideEscalationAction("no-such-org-t11", VALID_REASON);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/unknown org/);
    expect(mocks.overrideEscalation).not.toHaveBeenCalled();
  });

  test("direct form bind (FormData as the reason arg) reads the reason field", async () => {
    const { slug, orgId } = seedOrg();
    const escalated = seedIteration(orgId, "escalated");
    const formData = new FormData();
    formData.set("reason", VALID_REASON);

    const result = await overrideEscalationAction(slug, formData as unknown as string);

    expect(result).toMatchObject({ ok: true, iterationId: escalated });
    expect(mocks.overrideEscalation).toHaveBeenCalledWith(escalated, "operator", VALID_REASON);
  });
});

describe("retryEscalationAction", () => {
  test("happy path delegates with the latest escalated iteration id resolved server-side", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "paused"); // older paused must not shadow
    const escalated = seedIteration(orgId, "escalated");
    seedIteration(orgId, "paused"); // newer paused must be skipped

    const result = await retryEscalationAction(slug);

    expect(result).toMatchObject({ ok: true, iterationId: escalated });
    expect(mocks.retryEscalated).toHaveBeenCalledTimes(1);
    expect(mocks.retryEscalated).toHaveBeenCalledWith(escalated);
  });

  test("retry with no escalated iteration is rejected and the pipeline is not called", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "paused");

    const result = await retryEscalationAction(slug);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/no escalated iteration/);
    expect(mocks.retryEscalated).not.toHaveBeenCalled();
  });

  test("unknown slug is rejected and the pipeline is not called", async () => {
    const result = await retryEscalationAction("no-such-org-t11");

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/unknown org/);
    expect(mocks.retryEscalated).not.toHaveBeenCalled();
  });
});
