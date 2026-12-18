import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "./db";
import {
  iterationOperatorDetailByIdFor,
  iterationOperatorDetailFor,
  iterationStatusByIdFor,
  latestIterationByStatusFor,
} from "./loop-status";
import type { ReviewDefect } from "../worker/review";
import { closeOpenStages, transitionIteration } from "./pipeline-state";

// Isolated sqlite root so this suite never touches the developer checkout's
// data/ dir (same pattern as lib/pipeline-state.test.ts).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-loop-status-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-loop-status-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

let seq = 0;

function seedOrg(): number {
  seq += 1;
  const slug = `loop-${seq}`;
  const org = getDb().prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id").get(slug, slug) as {
    id: number;
  };
  return org.id;
}

function seedIteration(
  orgId: number,
  opts: { status?: string; phase?: string | null; attempt?: number; reviewJson?: string | null; error?: string | null } = {}
): number {
  const row = getDb()
    .prepare(
      "INSERT INTO customization_iterations (organization_id, status, phase, attempt, review_json, error) VALUES (?, ?, ?, ?, ?, ?) RETURNING id"
    )
    .get(
      orgId,
      opts.status ?? "queued",
      opts.phase ?? null,
      opts.attempt ?? 0,
      opts.reviewJson ?? null,
      opts.error ?? null
    ) as { id: number };
  return row.id;
}

function seedStage(
  iterationId: number,
  attempt: number,
  stage: string,
  status: string,
  opts: { artifact?: unknown; error?: string | null } = {}
): void {
  getDb()
    .prepare("INSERT INTO iteration_stages (iteration_id, attempt, stage, status, artifact_json, error) VALUES (?, ?, ?, ?, ?, ?)")
    .run(iterationId, attempt, stage, status, opts.artifact === undefined ? null : JSON.stringify(opts.artifact), opts.error ?? null);
}

function defect(id: string, severity: ReviewDefect["severity"]): ReviewDefect {
  return {
    id,
    screenshot: "candidate-1.png",
    component: "header",
    severity,
    description: `defect ${id} description`,
    expected: "expected layout",
    recommendation: "fix it",
    verification: "re-screenshot",
  };
}

describe("latestIterationByStatusFor", () => {
  test("returns the latest row with the requested status, ignoring newer rows of other statuses", () => {
    const orgId = seedOrg();
    const firstPaused = seedIteration(orgId, { status: "paused" });
    const escalated = seedIteration(orgId, { status: "escalated" });
    const latestPaused = seedIteration(orgId, { status: "paused", phase: "review", attempt: 2 });

    expect(latestIterationByStatusFor(orgId, "paused")).toMatchObject({
      id: latestPaused,
      status: "paused",
      phase: "review",
      attempt: 2,
      paused: true,
      escalated: false,
    });
    expect(latestIterationByStatusFor(orgId, "escalated")?.id).toBe(escalated);
    expect(latestPaused).toBeGreaterThan(firstPaused);
  });

  test("returns null when no iteration has the requested status", () => {
    const orgId = seedOrg();
    seedIteration(orgId, { status: "running" });
    expect(latestIterationByStatusFor(orgId, "paused")).toBeNull();
    expect(latestIterationByStatusFor(orgId, "escalated")).toBeNull();
  });
});

describe("iterationOperatorDetailFor", () => {
  test("returns null for an org with no iterations", () => {
    expect(iterationOperatorDetailFor(seedOrg())).toBeNull();
  });

  test("failed gates artifact displays corrected while persisted stage status stays passed", () => {
    const orgId = seedOrg();
    const id = seedIteration(orgId, { status: "completed", attempt: 0 });
    seedStage(id, 0, "plan", "passed");
    seedStage(id, 0, "gates", "passed", {
      artifact: { ok: false, failures: ["validation check build failed"] },
    });

    const detail = iterationOperatorDetailFor(orgId);

    expect(detail?.stages).toEqual([
      { stage: "plan", status: "passed", error: null },
      { stage: "gates", status: "passed", error: null, displayStatus: "corrected" },
    ]);
    const persisted = getDb()
      .prepare("SELECT status FROM iteration_stages WHERE iteration_id = ? AND stage = 'gates'")
      .get(id) as { status: string };
    expect(persisted.status).toBe("passed");
  });

  test("passing gates artifact keeps the passed display status", () => {
    const orgId = seedOrg();
    const id = seedIteration(orgId, { status: "completed", attempt: 0 });
    seedStage(id, 0, "gates", "passed", { artifact: { ok: true, failures: [] } });

    const detail = iterationOperatorDetailFor(orgId);

    expect(detail?.stages).toEqual([{ stage: "gates", status: "passed", error: null }]);
  });

  test("stage list is the latest row per stage in the current attempt, in canonical order", () => {
    const orgId = seedOrg();
    const id = seedIteration(orgId, { status: "paused", phase: "implement", attempt: 1 });
    seedStage(id, 0, "plan", "passed");
    seedStage(id, 1, "plan", "passed");
    seedStage(id, 1, "implement", "failed", { error: "agent crashed" });
    seedStage(id, 1, "implement", "running"); // rerun supersedes the failed row

    const detail = iterationOperatorDetailFor(orgId);

    expect(detail).toMatchObject({ id, status: "paused", phase: "implement", attempt: 1, paused: true });
    expect(detail?.stages).toEqual([
      { stage: "plan", status: "passed", error: null },
      { stage: "implement", status: "running", error: null },
    ]);
  });

  test("failed implement stage exposes timeout failure kind and preserved snapshot metadata", () => {
    const orgId = seedOrg();
    const id = seedIteration(orgId, { status: "paused", phase: "implement", attempt: 0 });
    seedStage(id, 0, "implement", "failed", {
      error: "wall-clock timeout",
      artifact: {
        failure: { kind: "timeout", message: "wall-clock timeout" },
        worktreeSnapshot: {
          ref: "refs/veyra/snapshots/org/iteration-1/attempt-0/cleanup-1",
          commitSha: "a".repeat(40),
          baseSha: "b".repeat(40),
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    const detail = iterationOperatorDetailFor(orgId);
    expect(detail?.stages).toEqual([
      {
        stage: "implement",
        status: "failed",
        error: "wall-clock timeout",
        failureKind: "timeout",
        snapshot: {
          ref: "refs/veyra/snapshots/org/iteration-1/attempt-0/cleanup-1",
          commitSha: "a".repeat(40),
          baseSha: "b".repeat(40),
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ]);
  });

  test("recovered stale stage is shown as failed with its recovery note, not actively running", () => {
    const orgId = seedOrg();
    const id = seedIteration(orgId, { status: "running", phase: "implement", attempt: 1 });
    seedStage(id, 1, "implement", "running", {
      artifact: { commitSha: "abc" },
      error: "agent interrupted",
    });

    closeOpenStages(id, "builder restart: stage closed on boot");
    transitionIteration(id, "paused", { error: "builder restart: iteration paused on boot" });

    const detail = iterationOperatorDetailFor(orgId);
    expect(detail).toMatchObject({ id, status: "paused", paused: true });
    expect(detail?.stages).toEqual([
      {
        stage: "implement",
        status: "failed",
        error: "agent interrupted; builder restart: stage closed on boot",
      },
    ]);
  });

  test("defects parse from review_json: blocking split from medium/low", () => {
    const orgId = seedOrg();
    const report = { verdict: "correction", defects: [defect("D1", "critical"), defect("D2", "medium"), defect("D3", "high")] };
    seedIteration(orgId, { status: "escalated", attempt: 2, reviewJson: JSON.stringify(report) });

    const detail = iterationOperatorDetailFor(orgId);

    expect(detail?.defectError).toBeNull();
    expect(detail?.defects.map((d) => d.id)).toEqual(["D1", "D2", "D3"]);
    expect(detail?.blocking.map((d) => d.id)).toEqual(["D1", "D3"]);
    expect(detail?.nonBlocking.map((d) => d.id)).toEqual(["D2"]);
  });

  test("malformed review_json yields a defect error instead of throwing", () => {
    const orgId = seedOrg();
    seedIteration(orgId, { status: "escalated", reviewJson: "{not json" });

    const detail = iterationOperatorDetailFor(orgId);

    expect(detail?.defects).toEqual([]);
    expect(detail?.defectError).toMatch(/could not be parsed/);
    expect(detail?.overrideEligible).toBe(false);
  });

  test("missing review_json with no review artifact is a clean empty defect list", () => {
    const orgId = seedOrg();
    seedIteration(orgId, { status: "running", phase: "implement" });

    const detail = iterationOperatorDetailFor(orgId);

    expect(detail?.defects).toEqual([]);
    expect(detail?.defectError).toBeNull();
  });

  test("defects fall back to the latest review stage artifact when review_json is missing", () => {
    const orgId = seedOrg();
    const id = seedIteration(orgId, { status: "escalated", attempt: 2 });
    seedStage(id, 2, "review", "passed", {
      artifact: { report: { verdict: "correction", defects: [defect("D1", "high")] } },
    });

    const detail = iterationOperatorDetailFor(orgId);

    expect(detail?.blocking.map((d) => d.id)).toEqual(["D1"]);
    expect(detail?.overrideEligible).toBe(true);
  });

  test("overrideEligible: escalated + blocking defects + passing gates only", () => {
    const orgId = seedOrg();
    const report = JSON.stringify({ verdict: "correction", defects: [defect("D1", "critical")] });

    // Visual-only escalation with passing gates → eligible.
    const visualId = seedIteration(orgId, { status: "escalated", attempt: 2, reviewJson: report });
    seedStage(visualId, 2, "gates", "passed", { artifact: { ok: true, failures: [] } });
    expect(iterationOperatorDetailFor(orgId)?.overrideEligible).toBe(true);

    // Same report but the final gates artifact failed → never eligible.
    const gateOrg = seedOrg();
    const gateId = seedIteration(gateOrg, { status: "escalated", attempt: 2, reviewJson: report });
    seedStage(gateId, 2, "gates", "passed", { artifact: { ok: false, failures: ["validation check build failed"] } });
    expect(iterationOperatorDetailFor(gateOrg)?.overrideEligible).toBe(false);

    // Blocking defects on a non-escalated iteration → not eligible.
    const pausedOrg = seedOrg();
    seedIteration(pausedOrg, { status: "paused", attempt: 1, reviewJson: report });
    expect(iterationOperatorDetailFor(pausedOrg)?.overrideEligible).toBe(false);

    // Escalated with only medium defects → not eligible.
    const mediumOrg = seedOrg();
    seedIteration(mediumOrg, {
      status: "escalated",
      attempt: 2,
      reviewJson: JSON.stringify({ verdict: "pass", defects: [defect("D1", "medium")] }),
    });
    expect(iterationOperatorDetailFor(mediumOrg)?.overrideEligible).toBe(false);
  });
});

describe("by-id operator reads", () => {
  test("detail by id describes the requested iteration, not the org's latest", () => {
    const orgId = seedOrg();
    const report = JSON.stringify({ verdict: "correction", defects: [defect("D1", "critical")] });
    const escalated = seedIteration(orgId, { status: "escalated", attempt: 2, reviewJson: report });
    seedStage(escalated, 2, "gates", "passed", { artifact: { ok: true, failures: [] } });
    const newer = seedIteration(orgId, { status: "paused", attempt: 1 });

    const byId = iterationOperatorDetailByIdFor(escalated);
    expect(byId).toMatchObject({ id: escalated, status: "escalated", attempt: 2, overrideEligible: true });
    expect(byId?.blocking.map((d) => d.id)).toEqual(["D1"]);
    expect(iterationOperatorDetailByIdFor(newer)?.status).toBe("paused");
    expect(iterationOperatorDetailByIdFor(999999)).toBeNull();
  });

  test("status by id returns the stored row status (pre-launch re-check seam)", () => {
    const orgId = seedOrg();
    const paused = seedIteration(orgId, { status: "paused" });
    const completed = seedIteration(orgId, { status: "completed" });

    expect(iterationStatusByIdFor(paused)).toMatchObject({ id: paused, status: "paused", paused: true });
    expect(iterationStatusByIdFor(completed)?.status).toBe("completed");
    expect(iterationStatusByIdFor(999999)).toBeNull();
  });
});
