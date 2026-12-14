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

// Stale-resolution seam for the status re-check test: when set, the
// by-status lookup for "paused" resolves to an id whose stored status no
// longer matches, simulating a status change after resolution.
const loopStatusMocks = vi.hoisted(() => ({ stalePausedId: null as number | null }));
vi.mock("../../lib/loop-status", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../lib/loop-status")>();
  return {
    ...orig,
    latestIterationByStatusFor: (organizationId: number, status: string) =>
      status === "paused" && loopStatusMocks.stalePausedId !== null
        ? {
            id: loopStatusMocks.stalePausedId,
            status: "paused",
            versionId: null,
            error: null,
            phase: null,
            attempt: 0,
            escalated: false,
            paused: true,
          }
        : orig.latestIterationByStatusFor(organizationId, status),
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
  loopStatusMocks.stalePausedId = null;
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
function seedIteration(
  orgId: number,
  status: string,
  opts: { attempt?: number; reviewJson?: string | null } = {}
): number {
  const row = getDb()
    .prepare(
      "INSERT INTO customization_iterations (organization_id, status, attempt, review_json) VALUES (?, ?, ?, ?) RETURNING id"
    )
    .get(orgId, status, opts.attempt ?? 0, opts.reviewJson ?? null) as { id: number };
  return row.id;
}

/** Seed a visual-only escalated iteration (blocking defect report stored). */
function seedVisualEscalation(orgId: number, attempt = 2): number {
  const report = {
    verdict: "correction",
    defects: [
      {
        id: "D1",
        screenshot: "candidate-1.png",
        component: "header",
        severity: "critical",
        description: "header overlaps content",
        expected: "header above content",
        recommendation: "fix spacing",
        verification: "re-screenshot",
      },
    ],
  };
  return seedIteration(orgId, "escalated", { attempt, reviewJson: JSON.stringify(report) });
}

function seedStage(
  iterationId: number,
  attempt: number,
  stage: string,
  artifact: unknown
): void {
  getDb()
    .prepare(
      "INSERT INTO iteration_stages (iteration_id, attempt, stage, status, artifact_json) VALUES (?, ?, ?, 'passed', ?)"
    )
    .run(iterationId, attempt, stage, JSON.stringify(artifact));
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

  test("slot held: a running iteration for the same org rejects resume before launch", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "paused");
    seedIteration(orgId, "running"); // holds the single-flight slot

    const result = await resumeIterationAction(slug);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/already running/);
    expect(mocks.resumeIteration).not.toHaveBeenCalled();
  });

  test("stale resolution: resolved id no longer paused rejects before launch", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "paused");
    const completed = seedIteration(orgId, "completed");
    loopStatusMocks.stalePausedId = completed; // resolution returns the completed row as "paused"

    const result = await resumeIterationAction(slug);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/no longer paused/);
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
  test("happy path launches in background with resolved id, operator actor and trimmed reason", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "paused"); // older paused must not shadow
    const escalated = seedVisualEscalation(orgId);
    seedStage(escalated, 2, "gates", { ok: true, failures: [] });

    const result = await overrideEscalationAction(slug, `  ${VALID_REASON}  `);

    expect(result).toMatchObject({ ok: true, started: true, iterationId: escalated });
    await vi.waitFor(() => expect(mocks.overrideEscalation).toHaveBeenCalledTimes(1));
    expect(mocks.overrideEscalation).toHaveBeenCalledWith(escalated, "operator", VALID_REASON);
  });

  test("eligible override returns immediately while the pipeline runs in background", async () => {
    const { slug, orgId } = seedOrg();
    const escalated = seedVisualEscalation(orgId);
    mocks.overrideEscalation.mockImplementation(() => new Promise<void>(() => {})); // never settles

    const result = await overrideEscalationAction(slug, VALID_REASON);

    expect(result).toMatchObject({ ok: true, started: true, iterationId: escalated });
    expect(mocks.overrideEscalation).toHaveBeenCalledWith(escalated, "operator", VALID_REASON);
  });

  test("empty reason is rejected before the pipeline is called", async () => {
    const { slug, orgId } = seedOrg();
    seedVisualEscalation(orgId);

    const result = await overrideEscalationAction(slug, "");

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/at least 10 characters/);
    expect(mocks.overrideEscalation).not.toHaveBeenCalled();
  });

  test("whitespace-only and short (<10 chars) reasons are rejected before the pipeline is called", async () => {
    const { slug, orgId } = seedOrg();
    seedVisualEscalation(orgId);

    for (const reason of ["          ", "too short"]) {
      const result = await overrideEscalationAction(slug, reason);
      expect("error" in result).toBe(true);
      if ("error" in result) expect(result.error).toMatch(/at least 10 characters/);
    }
    expect(mocks.overrideEscalation).not.toHaveBeenCalled();
  });

  test("gate-failed escalation is rejected synchronously and the pipeline is not called", async () => {
    const { slug, orgId } = seedOrg();
    const escalated = seedVisualEscalation(orgId);
    seedStage(escalated, 2, "gates", { ok: false, failures: ["validation check build failed"] });

    const result = await overrideEscalationAction(slug, VALID_REASON);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/only allowed for escalations caused by blocking visual defects/);
    expect(mocks.overrideEscalation).not.toHaveBeenCalled();
    expect(iterationStatus(escalated)).toBe("escalated");
  });

  test("escalation without blocking defects is rejected synchronously and the pipeline is not called", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "escalated", {
      attempt: 2,
      reviewJson: JSON.stringify({
        verdict: "pass",
        defects: [
          {
            id: "D1",
            screenshot: "candidate-1.png",
            component: "header",
            severity: "medium",
            description: "minor polish",
            expected: "tighter spacing",
            recommendation: "adjust",
            verification: "re-screenshot",
          },
        ],
      }),
    });

    const result = await overrideEscalationAction(slug, VALID_REASON);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/blocking visual defects/);
    expect(mocks.overrideEscalation).not.toHaveBeenCalled();
  });

  test("slot held: a running iteration for the same org rejects override before launch", async () => {
    const { slug, orgId } = seedOrg();
    seedVisualEscalation(orgId);
    seedIteration(orgId, "running");

    const result = await overrideEscalationAction(slug, VALID_REASON);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/already running/);
    expect(mocks.overrideEscalation).not.toHaveBeenCalled();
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
    const escalated = seedVisualEscalation(orgId);
    const formData = new FormData();
    formData.set("reason", VALID_REASON);

    const result = await overrideEscalationAction(slug, formData as unknown as string);

    expect(result).toMatchObject({ ok: true, started: true, iterationId: escalated });
    await vi.waitFor(() =>
      expect(mocks.overrideEscalation).toHaveBeenCalledWith(escalated, "operator", VALID_REASON)
    );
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

  test("slot held: a running iteration for the same org rejects retry before launch", async () => {
    const { slug, orgId } = seedOrg();
    seedIteration(orgId, "escalated");
    seedIteration(orgId, "running");

    const result = await retryEscalationAction(slug);

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/already running/);
    expect(mocks.retryEscalated).not.toHaveBeenCalled();
  });

  test("unknown slug is rejected and the pipeline is not called", async () => {
    const result = await retryEscalationAction("no-such-org-t11");

    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toMatch(/unknown org/);
    expect(mocks.retryEscalated).not.toHaveBeenCalled();
  });
});
