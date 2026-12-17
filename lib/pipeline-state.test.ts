import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "./db";
import {
  ITERATION_STAGES,
  ITERATION_STATUSES,
  ITERATION_TRANSITIONS,
  canTransitionIteration,
  closeOpenStages,
  failStage,
  passStage,
  resumePoint,
  startStage,
  transitionIteration,
} from "./pipeline-state";

// Isolated sqlite root so this suite never touches the developer checkout's
// data/ dir (same pattern as lib/specs.test.ts).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-pipeline-state-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-pipeline-state-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

let seq = 0;

/** Seed one organization + one iteration row directly; returns the iteration id. */
function seedIteration(status = "queued"): number {
  seq += 1;
  const slug = `pipe-${seq}`;
  const org = getDb()
    .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
    .get(slug, slug) as { id: number };
  const row = getDb()
    .prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, ?) RETURNING id")
    .get(org.id, status) as { id: number };
  return row.id;
}

function iterationRow(id: number) {
  return getDb().prepare("SELECT * FROM customization_iterations WHERE id = ?").get(id) as {
    id: number;
    status: string;
    phase: string | null;
    attempt: number;
    planner_spec_json: string | null;
    review_json: string | null;
    error: string | null;
  };
}

function stageRow(id: number) {
  return getDb().prepare("SELECT * FROM iteration_stages WHERE id = ?").get(id) as {
    id: number;
    iteration_id: number;
    attempt: number;
    stage: string;
    status: string;
    artifact_json: string | null;
    error: string | null;
    started_at: string;
    finished_at: string | null;
  };
}

describe("iteration status machine", () => {
  test("statuses and transition table match the spec exactly", () => {
    expect(ITERATION_STATUSES).toEqual(["queued", "running", "paused", "escalated", "completed", "failed"]);
    expect(ITERATION_TRANSITIONS).toEqual({
      queued: ["running", "failed"],
      running: ["paused", "escalated", "completed", "failed"],
      paused: ["running", "failed"],
      escalated: ["running"],
      completed: [],
      failed: [],
    });
  });

  test("canTransitionIteration agrees with the table", () => {
    expect(canTransitionIteration("queued", "running")).toBe(true);
    expect(canTransitionIteration("queued", "failed")).toBe(true);
    expect(canTransitionIteration("queued", "completed")).toBe(false);
    expect(canTransitionIteration("queued", "paused")).toBe(false);
    expect(canTransitionIteration("running", "paused")).toBe(true);
    expect(canTransitionIteration("running", "escalated")).toBe(true);
    expect(canTransitionIteration("running", "completed")).toBe(true);
    expect(canTransitionIteration("running", "failed")).toBe(true);
    expect(canTransitionIteration("running", "queued")).toBe(false);
    expect(canTransitionIteration("paused", "running")).toBe(true);
    expect(canTransitionIteration("paused", "failed")).toBe(true);
    expect(canTransitionIteration("paused", "completed")).toBe(false);
    expect(canTransitionIteration("escalated", "running")).toBe(true);
    expect(canTransitionIteration("escalated", "failed")).toBe(false);
    expect(canTransitionIteration("completed", "running")).toBe(false);
    expect(canTransitionIteration("failed", "running")).toBe(false);
  });

  test("illegal transition throws and leaves the row unchanged", () => {
    const id = seedIteration("queued");
    expect(() => transitionIteration(id, "completed")).toThrow(/queued -> completed/);
    expect(iterationRow(id).status).toBe("queued");
  });

  test("legal walk queued->running->paused->running->escalated->running->completed", () => {
    const id = seedIteration("queued");
    transitionIteration(id, "running");
    expect(iterationRow(id).status).toBe("running");
    transitionIteration(id, "paused");
    expect(iterationRow(id).status).toBe("paused");
    transitionIteration(id, "running");
    transitionIteration(id, "escalated");
    expect(iterationRow(id).status).toBe("escalated");
    // escalated -> running is the operator retry path
    transitionIteration(id, "running");
    transitionIteration(id, "completed");
    expect(iterationRow(id).status).toBe("completed");
    // terminal states exit nowhere
    expect(() => transitionIteration(id, "running")).toThrow(/completed -> running/);
    expect(iterationRow(id).status).toBe("completed");
  });

  test("queued -> failed is legal; failed is terminal", () => {
    const id = seedIteration("queued");
    transitionIteration(id, "failed");
    expect(iterationRow(id).status).toBe("failed");
    expect(() => transitionIteration(id, "running")).toThrow(/failed -> running/);
  });

  test("transitionIteration applies a column patch alongside the status change", () => {
    const id = seedIteration("escalated");
    transitionIteration(id, "running", {
      phase: "implement",
      attempt: 0,
      plannerSpecJson: "{\"objective\":\"x\"}",
    });
    const row = iterationRow(id);
    expect(row.status).toBe("running");
    expect(row.phase).toBe("implement");
    expect(row.attempt).toBe(0);
    expect(row.planner_spec_json).toBe("{\"objective\":\"x\"}");
  });

  test("unknown iteration id and unknown target status fail closed", () => {
    const id = seedIteration("queued");
    expect(() => transitionIteration(999_999, "running")).toThrow(/unknown iteration id/);
    expect(() => transitionIteration(id, "shipped" as never)).toThrow(/unknown iteration status/);
    expect(iterationRow(id).status).toBe("queued");
  });
});

describe("stage persistence", () => {
  test("startStage inserts a running row and sets iteration phase + attempt", () => {
    const id = seedIteration("running");
    const stageId = startStage(id, 1, "plan");
    const row = stageRow(stageId);
    expect(row).toMatchObject({ iteration_id: id, attempt: 1, stage: "plan", status: "running" });
    expect(row.finished_at).toBeNull();
    const iter = iterationRow(id);
    expect(iter.phase).toBe("plan");
    expect(iter.attempt).toBe(1);
  });

  test("startStage rejects unknown iterations, stages, and attempts", () => {
    const id = seedIteration("running");
    expect(() => startStage(999_999, 0, "plan")).toThrow(/unknown iteration id/);
    expect(() => startStage(id, 0, "bogus")).toThrow(/unknown iteration stage/);
    expect(() => startStage(id, -1, "plan")).toThrow(/attempt must be a non-negative integer/);
    expect(() => startStage(id, 1.5, "plan")).toThrow(/attempt must be a non-negative integer/);
  });

  test("passStage records the artifact (object or string) and finishes the stage", () => {
    const id = seedIteration("running");
    const objStage = startStage(id, 0, "plan");
    passStage(objStage, { objective: "ship it" });
    const objRow = stageRow(objStage);
    expect(objRow.status).toBe("passed");
    expect(JSON.parse(objRow.artifact_json!)).toEqual({ objective: "ship it" });
    expect(objRow.finished_at).not.toBeNull();

    const strStage = startStage(id, 0, "implement");
    passStage(strStage, "{\"commit\":\"abc\"}");
    expect(stageRow(strStage).artifact_json).toBe("{\"commit\":\"abc\"}");
  });

  test("failStage records the error and finishes the stage", () => {
    const id = seedIteration("running");
    const stageId = startStage(id, 0, "implement");
    failStage(stageId, "agent crashed");
    const row = stageRow(stageId);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("agent crashed");
    expect(row.finished_at).not.toBeNull();
  });

  test("failStage stores an optional failure artifact and leaves an existing artifact untouched when omitted", () => {
    const id = seedIteration("running");
    const withArtifact = startStage(id, 0, "implement");
    failStage(withArtifact, "wall-clock timeout", {
      failure: { kind: "timeout" },
      worktreeSnapshot: { ref: "refs/veyra/snapshots/x", commitSha: "a".repeat(40) },
    });
    const row = stageRow(withArtifact);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("wall-clock timeout");
    expect(JSON.parse(row.artifact_json!)).toMatchObject({
      failure: { kind: "timeout" },
      worktreeSnapshot: { ref: "refs/veyra/snapshots/x" },
    });

    // A pre-existing artifact (override write-ahead) survives a fail without artifact.
    const existing = startStage(id, 0, "implement");
    getDb()
      .prepare("UPDATE iteration_stages SET artifact_json = ? WHERE id = ?")
      .run(JSON.stringify({ actor: "operator" }), existing);
    failStage(existing, "failed later");
    expect(JSON.parse(stageRow(existing).artifact_json!)).toEqual({ actor: "operator" });
  });

  test("passStage/failStage reject unknown stage ids", () => {
    expect(() => passStage(999_999, {})).toThrow(/unknown iteration stage id/);
    expect(() => failStage(999_999, "x")).toThrow(/unknown iteration stage id/);
  });
});

describe("stale stage cleanup", () => {
  test("closeOpenStages closes running rows preserving artifact and appending to original error", () => {
    const id = seedIteration("running");
    const openWithError = startStage(id, 1, "implement");
    getDb()
      .prepare("UPDATE iteration_stages SET artifact_json = ?, error = ? WHERE id = ?")
      .run(JSON.stringify({ commitSha: "abc" }), "agent timed out", openWithError);
    const openNoError = startStage(id, 1, "gates");
    const passed = startStage(id, 0, "plan");
    passStage(passed, { objective: "ship" });
    const terminalFailed = startStage(id, 0, "implement");
    failStage(terminalFailed, "original failure");

    const ids = closeOpenStages(id, "builder restart: closed on boot");

    expect(ids).toEqual([openWithError, openNoError]);
    const first = stageRow(openWithError);
    expect(first.status).toBe("failed");
    expect(first.finished_at).not.toBeNull();
    expect(first.artifact_json).toBe(JSON.stringify({ commitSha: "abc" }));
    expect(first.error).toBe("agent timed out; builder restart: closed on boot");
    expect(stageRow(openNoError)).toMatchObject({
      status: "failed",
      error: "builder restart: closed on boot",
    });
    expect(stageRow(openNoError).finished_at).not.toBeNull();
    // Already-terminal stages are untouched.
    expect(stageRow(passed)).toMatchObject({ status: "passed", error: null });
    expect(stageRow(terminalFailed)).toMatchObject({ status: "failed", error: "original failure" });

    // Idempotent: no rows left to close and no duplicate note.
    expect(closeOpenStages(id, "builder restart: closed on boot")).toEqual([]);
    expect(stageRow(openWithError).error).toBe("agent timed out; builder restart: closed on boot");
  });

  test("closeOpenStages dry-run returns would-be ids without mutating rows", () => {
    const id = seedIteration("running");
    const stageId = startStage(id, 0, "implement");
    const before = stageRow(stageId);

    const ids = closeOpenStages(id, "dry run note", { dryRun: true });

    expect(ids).toEqual([stageId]);
    expect(stageRow(stageId)).toEqual(before);
    expect(stageRow(stageId).status).toBe("running");
    expect(stageRow(stageId).finished_at).toBeNull();
  });

  test("transitionIteration to paused/failed closes open stages for that iteration only", () => {
    const pausedId = seedIteration("running");
    const pausedStage = startStage(pausedId, 1, "implement");
    getDb()
      .prepare("UPDATE iteration_stages SET artifact_json = ? WHERE id = ?")
      .run(JSON.stringify({ commitSha: "p1" }), pausedStage);
    const otherId = seedIteration("running");
    const otherStage = startStage(otherId, 0, "implement");

    transitionIteration(pausedId, "paused", { error: "builder restart: paused on boot" });
    const pausedRow = stageRow(pausedStage);
    expect(pausedRow.status).toBe("failed");
    expect(pausedRow.finished_at).not.toBeNull();
    expect(pausedRow.artifact_json).toBe(JSON.stringify({ commitSha: "p1" }));
    expect(pausedRow.error).toContain("iteration transitioned to paused: builder restart: paused on boot");
    // Unrelated iteration remains open.
    expect(stageRow(otherStage).status).toBe("running");

    transitionIteration(otherId, "failed", { phase: "cancelled", error: "cancelled by operator" });
    const cancelledRow = stageRow(otherStage);
    expect(cancelledRow.status).toBe("failed");
    expect(cancelledRow.finished_at).not.toBeNull();
    expect(cancelledRow.error).toContain("cancelled by operator");
  });
});

describe("resumePoint", () => {
  test("plan passed, implement failed at attempt 1 => {attempt:1, stage:implement}", () => {
    const id = seedIteration("running");
    const plan = startStage(id, 1, "plan");
    passStage(plan, { objective: "x" });
    const impl = startStage(id, 1, "implement");
    failStage(impl, "boom");
    expect(resumePoint(id)).toEqual({ attempt: 1, stage: "implement" });
  });

  test("no stage rows yet => first stage of the current attempt", () => {
    const id = seedIteration("running");
    expect(resumePoint(id)).toEqual({ attempt: 0, stage: "plan" });
  });

  test("partial pass => next never-started stage (between-stages pause)", () => {
    const id = seedIteration("running");
    const plan = startStage(id, 0, "plan");
    passStage(plan, {});
    const impl = startStage(id, 0, "implement");
    passStage(impl, {});
    // Crashed/paused after implement passed, before startStage("gates").
    expect(resumePoint(id)).toEqual({ attempt: 0, stage: "gates" });
  });

  test("null only when all seven stages of the current attempt passed", () => {
    const id = seedIteration("running");
    for (const stage of ITERATION_STAGES) {
      passStage(startStage(id, 0, stage), {});
    }
    expect(resumePoint(id)).toBeNull();
  });

  test("only the current attempt counts: earlier failures are ignored once a new attempt starts", () => {
    const id = seedIteration("running");
    const oldImpl = startStage(id, 0, "implement");
    failStage(oldImpl, "attempt 0 failed");
    const plan = startStage(id, 1, "plan");
    passStage(plan, {});
    const impl = startStage(id, 1, "implement");
    passStage(impl, {});
    passStage(startStage(id, 1, "gates"), {});
    passStage(startStage(id, 1, "stage"), {});
    passStage(startStage(id, 1, "capture"), {});
    const review = startStage(id, 1, "review");
    failStage(review, "blocking defect");
    expect(resumePoint(id)).toEqual({ attempt: 1, stage: "review" });
  });

  test("a still-running stage is the resume point (crash mid-stage)", () => {
    const id = seedIteration("running");
    const plan = startStage(id, 0, "plan");
    passStage(plan, {});
    startStage(id, 0, "implement");
    expect(resumePoint(id)).toEqual({ attempt: 0, stage: "implement" });
  });

  test("a rerun of the same stage supersedes its earlier failed row", () => {
    const id = seedIteration("running");
    passStage(startStage(id, 0, "plan"), {});
    const first = startStage(id, 0, "implement");
    failStage(first, "crash");
    const rerun = startStage(id, 0, "implement");
    passStage(rerun, {});
    const gates = startStage(id, 0, "gates");
    failStage(gates, "typecheck red");
    expect(resumePoint(id)).toEqual({ attempt: 0, stage: "gates" });
  });

  test("order is canonical (plan->...->promote), not insertion order", () => {
    const id = seedIteration("running");
    passStage(startStage(id, 0, "plan"), {});
    const review = startStage(id, 0, "review");
    failStage(review, "leftover");
    const impl = startStage(id, 0, "implement");
    failStage(impl, "earlier stage");
    expect(resumePoint(id)).toEqual({ attempt: 0, stage: "implement" });
  });

  test.each([1, 2])("a stored contract is an implicitly passed plan for correction attempt %i", (attempt) => {
    const id = seedIteration("running");
    getDb()
      .prepare("UPDATE customization_iterations SET attempt = ?, planner_spec_json = ? WHERE id = ?")
      .run(attempt, JSON.stringify({ objective: "reused" }), id);
    failStage(startStage(id, attempt, "implement"), "infra pause");
    expect(resumePoint(id)).toEqual({ attempt, stage: "implement" });
  });

  test("unknown iteration has no resume point", () => {
    expect(resumePoint(999_999)).toBeNull();
  });
});
