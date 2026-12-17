import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "./db";
import { buildIterationProgress } from "./pipeline-progress";
import { failStage, startStage, transitionIteration } from "./pipeline-state";

process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-pipeline-progress-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-pipeline-progress-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

let seq = 0;

function seedOrg(): { orgId: number; envId: number } {
  seq += 1;
  const slug = `progress-${seq}`;
  const orgId = (
    getDb().prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id").get(slug, slug) as {
      id: number;
    }
  ).id;
  const envId = (
    getDb()
      .prepare("INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, 'preview', ?) RETURNING id")
      .get(orgId, `org-${slug}.localhost`) as { id: number }
  ).id;
  return { orgId, envId };
}

function seedVersion(
  envId: number,
  opts: { state?: string; isActive?: boolean; sha?: string } = {}
): number {
  const sha = opts.sha ?? "a".repeat(40);
  return (
    getDb()
      .prepare(
        "INSERT INTO preview_versions (environment_id, commit_sha, state, is_active) VALUES (?, ?, ?, ?) RETURNING id"
      )
      .get(envId, sha, opts.state ?? "candidate", opts.isActive ? 1 : 0) as { id: number }
  ).id;
}

function seedIteration(
  orgId: number,
  opts: {
    status?: string;
    phase?: string | null;
    attempt?: number;
    versionId?: number | null;
    error?: string | null;
  } = {}
): number {
  return (
    getDb()
      .prepare(
        `INSERT INTO customization_iterations
           (organization_id, status, phase, attempt, version_id, error)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`
      )
      .get(
        orgId,
        opts.status ?? "running",
        opts.phase ?? null,
        opts.attempt ?? 0,
        opts.versionId ?? null,
        opts.error ?? null
      ) as { id: number }
  ).id;
}

function seedStage(
  iterationId: number,
  attempt: number,
  stage: string,
  status: string,
  opts: {
    startedAt: string;
    finishedAt?: string | null;
    error?: string | null;
  }
): number {
  return (
    getDb()
      .prepare(
        `INSERT INTO iteration_stages
           (iteration_id, attempt, stage, status, error, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`
      )
      .get(
        iterationId,
        attempt,
        stage,
        status,
        opts.error ?? null,
        opts.startedAt,
        opts.finishedAt ?? null
      ) as { id: number }
  ).id;
}

function seedAgentRun(
  iterationId: number,
  opts: {
    stage: string;
    attempt?: number;
    status?: string;
    createdAt: string;
    finishedAt?: string | null;
    lastActivityAt?: string | null;
    timeoutMs?: number | null;
    durationMs?: number | null;
    error?: string | null;
  }
): number {
  return (
    getDb()
      .prepare(
        `INSERT INTO agent_runs
           (iteration_id, stage, model, attempt, status, created_at, finished_at,
            last_activity_at, timeout_ms, duration_ms, tool_calls, edit_calls, error)
         VALUES (?, ?, 'opencode-go/muse-ember-1.1-free', ?, ?, ?, ?, ?, ?, ?, 3, 1, ?)
         RETURNING id`
      )
      .get(
        iterationId,
        opts.stage,
        opts.attempt ?? 0,
        opts.status ?? "running",
        opts.createdAt,
        opts.finishedAt ?? null,
        opts.lastActivityAt ?? null,
        opts.timeoutMs ?? null,
        opts.durationMs ?? null,
        opts.error ?? null
      ) as { id: number }
  ).id;
}

const T0 = "2026-01-01T00:00:00.000Z";

function at(offsetMs: number): string {
  return new Date(Date.parse(T0) + offsetMs).toISOString();
}

describe("buildIterationProgress", () => {
  test("running iteration exposes stage/attempt, live elapsed vs timeout, last activity, candidate and resume state", () => {
    const { orgId, envId } = seedOrg();
    const versionId = seedVersion(envId, { state: "candidate" });
    const iterationId = seedIteration(orgId, {
      status: "running",
      phase: "implement",
      attempt: 1,
      versionId,
    });
    seedStage(iterationId, 1, "plan", "passed", {
      startedAt: at(0),
      finishedAt: at(5_000),
    });
    seedStage(iterationId, 1, "implement", "running", { startedAt: at(10_000) });
    const runId = seedAgentRun(iterationId, {
      stage: "implement",
      attempt: 1,
      status: "running",
      createdAt: at(9_000),
      lastActivityAt: at(28_000),
      timeoutMs: 60_000,
    });

    const progress = buildIterationProgress(
      { id: iterationId, status: "running", phase: "implement", attempt: 1, versionId, error: null },
      Date.parse(at(30_000))
    );

    expect(progress).toMatchObject({
      currentStage: "implement",
      attempt: 1,
      stageStatus: "running",
      stageStartedAt: at(10_000),
      lastActivityAt: at(28_000),
      lastActivitySource: "agent",
      elapsedMs: 21_000,
      timeoutMs: 60_000,
      remainingMs: 39_000,
      timeoutExceeded: false,
      timeoutAt: at(69_000),
      timing: {
        source: "agent",
        startedAt: at(9_000),
        elapsedMs: 21_000,
        timeoutMs: 60_000,
        remainingMs: 39_000,
        timeoutExceeded: false,
        timeoutAt: at(69_000),
      },
      agent: {
        runId,
        stage: "implement",
        model: "opencode-go/muse-ember-1.1-free",
        attempt: 1,
        status: "running",
        startedAt: at(9_000),
        lastActivityAt: at(28_000),
        timeoutMs: 60_000,
        toolCalls: 3,
        editCalls: 1,
      },
      pause: {
        paused: false,
        reason: null,
        stage: null,
        detail: null,
      },
      candidate: {
        versionId,
        state: "candidate",
        awaitingPromotion: true,
        isActive: false,
        label: `Version #${versionId} · candidate awaiting promotion`,
      },
      resume: {
        available: false,
        fromStage: null,
        action: null,
        blockedReason: "iteration is already running",
      },
    });
  });

  test("diagnostics update while running as the clock advances and agent activity changes", () => {
    const { orgId, envId } = seedOrg();
    const versionId = seedVersion(envId, { state: "candidate" });
    const iterationId = seedIteration(orgId, { status: "running", phase: "implement", versionId });
    seedStage(iterationId, 0, "implement", "running", { startedAt: at(0) });
    const runId = seedAgentRun(iterationId, {
      stage: "implement",
      status: "running",
      createdAt: at(0),
      lastActivityAt: at(20_000),
      timeoutMs: 30_000,
    });
    const row = { id: iterationId, status: "running", phase: "implement", attempt: 0, versionId, error: null };

    const first = buildIterationProgress(row, Date.parse(at(20_000)));
    expect(first.elapsedMs).toBe(20_000);
    expect(first.remainingMs).toBe(10_000);
    expect(first.timeoutExceeded).toBe(false);

    const later = buildIterationProgress(row, Date.parse(at(35_000)));
    expect(later.elapsedMs).toBe(35_000);
    expect(later.remainingMs).toBe(-5_000);
    expect(later.timeoutExceeded).toBe(true);

    getDb()
      .prepare("UPDATE agent_runs SET last_activity_at = ? WHERE id = ?")
      .run(at(34_000), runId);
    const refreshed = buildIterationProgress(row, Date.parse(at(35_000)));
    expect(refreshed.lastActivityAt).toBe(at(34_000));
    expect(refreshed.lastActivitySource).toBe("agent");
  });

  test("falls back to stage timing/event time when no agent run exists", () => {
    const { orgId } = seedOrg();
    const iterationId = seedIteration(orgId, { status: "running", phase: "capture" });
    seedStage(iterationId, 0, "capture", "running", { startedAt: at(5_000) });

    const progress = buildIterationProgress(
      { id: iterationId, status: "running", phase: "capture", attempt: 0, versionId: null, error: null },
      Date.parse(at(12_000))
    );

    expect(progress.stageStatus).toBe("running");
    expect(progress.timing).toMatchObject({
      source: "stage",
      startedAt: at(5_000),
      elapsedMs: 7_000,
      timeoutMs: null,
      remainingMs: null,
      timeoutExceeded: false,
    });
    expect(progress.lastActivityAt).toBe(at(5_000));
    expect(progress.lastActivitySource).toBe("stage");
    expect(progress.candidate).toMatchObject({ versionId: null, awaitingPromotion: false });
  });

  test("paused at gates reports the pause reason, candidate awaiting promotion and resume from gates", () => {
    const { orgId, envId } = seedOrg();
    const versionId = seedVersion(envId, { state: "candidate" });
    const iterationId = seedIteration(orgId, {
      status: "paused",
      phase: "gates",
      attempt: 0,
      versionId,
      error: "validation crashed: checkout gone",
    });
    seedStage(iterationId, 0, "plan", "passed", { startedAt: at(0), finishedAt: at(2_000) });
    seedStage(iterationId, 0, "implement", "passed", { startedAt: at(2_000), finishedAt: at(10_000) });
    seedStage(iterationId, 0, "gates", "failed", {
      startedAt: at(10_000),
      finishedAt: at(15_000),
      error: "validation crashed: checkout gone",
    });

    const progress = buildIterationProgress(
      {
        id: iterationId,
        status: "paused",
        phase: "gates",
        attempt: 0,
        versionId,
        error: "validation crashed: checkout gone",
      },
      Date.parse(at(30_000))
    );

    expect(progress.pause).toMatchObject({
      paused: true,
      reason: "gates",
      label: "Paused at validation gates",
      stage: "gates",
      attempt: 0,
      detail: "validation crashed: checkout gone",
      at: at(15_000),
    });
    expect(progress.currentStage).toBe("gates");
    expect(progress.stageStatus).toBe("failed");
    expect(progress.candidate.awaitingPromotion).toBe(true);
    expect(progress.resume).toMatchObject({
      available: true,
      fromStage: "gates",
      attempt: 0,
      action: "resume",
      label: "Resume from gates (attempt 0)",
      blockedReason: null,
    });
  });

  test("pause reasons distinguish apply failures, review timeouts and restart pauses", () => {
    const cases: Array<{
      name: string;
      status: string;
      phase: string;
      stage: string;
      stageStatus: string;
      error: string;
      reason: string;
      resumeStage: string;
    }> = [
      {
        name: "apply",
        status: "paused",
        phase: "stage",
        stage: "stage",
        stageStatus: "failed",
        error: "apply app spec failed: HTTP 500",
        reason: "apply",
        resumeStage: "stage",
      },
      {
        name: "review",
        status: "paused",
        phase: "review",
        stage: "review",
        stageStatus: "failed",
        error: "review idle timeout: no OpenCode event for 600000ms",
        reason: "review",
        resumeStage: "review",
      },
      {
        name: "restart",
        status: "paused",
        phase: "implement",
        stage: "implement",
        stageStatus: "running",
        error:
          "builder restart: iteration was running when the previous Builder process died; paused on boot — resume explicitly",
        reason: "restart",
        resumeStage: "implement",
      },
    ];

    for (const c of cases) {
      const { orgId } = seedOrg();
      const iterationId = seedIteration(orgId, {
        status: c.status,
        phase: c.phase,
        attempt: 0,
        error: c.error,
      });
      // Mark canonical prior stages passed so resumePoint lands on the failing stage.
      const canonical = ["plan", "implement", "gates", "stage", "capture", "review", "promote"];
      const stageIndex = canonical.indexOf(c.stage);
      for (let i = 0; i < stageIndex; i++) {
        seedStage(iterationId, 0, canonical[i], "passed", {
          startedAt: at(i * 1_000),
          finishedAt: at(i * 1_000 + 500),
        });
      }
      seedStage(iterationId, 0, c.stage, c.stageStatus, {
        startedAt: at(2_000),
        finishedAt: c.stageStatus === "failed" ? at(5_000) : null,
        error: c.error,
      });

      const progress = buildIterationProgress(
        {
          id: iterationId,
          status: c.status,
          phase: c.phase,
          attempt: 0,
          versionId: null,
          error: c.error,
        },
        Date.parse(at(10_000))
      );

      expect(progress.pause, c.name).toMatchObject({
        paused: true,
        reason: c.reason,
        stage: c.stage,
        detail: c.error,
      });
      expect(progress.resume.available, c.name).toBe(true);
      expect(progress.resume.fromStage, c.name).toBe(c.resumeStage);
    }
  });

  test("resume transition clears pause state while candidate diagnostics survive", () => {
    const { orgId, envId } = seedOrg();
    const versionId = seedVersion(envId, { state: "candidate" });
    const iterationId = seedIteration(orgId, {
      status: "paused",
      phase: "review",
      attempt: 0,
      versionId,
      error: "review idle timeout",
    });
    seedStage(iterationId, 0, "plan", "passed", { startedAt: at(0), finishedAt: at(1_000) });
    seedStage(iterationId, 0, "implement", "passed", { startedAt: at(1_000), finishedAt: at(2_000) });
    seedStage(iterationId, 0, "gates", "passed", { startedAt: at(2_000), finishedAt: at(3_000) });
    seedStage(iterationId, 0, "stage", "passed", { startedAt: at(3_000), finishedAt: at(4_000) });
    seedStage(iterationId, 0, "capture", "passed", { startedAt: at(4_000), finishedAt: at(5_000) });
    const failedId = seedStage(iterationId, 0, "review", "failed", {
      startedAt: at(5_000),
      finishedAt: at(8_000),
      error: "review idle timeout",
    });
    expect(failedId).toBeGreaterThan(0);

    const paused = buildIterationProgress(
      {
        id: iterationId,
        status: "paused",
        phase: "review",
        attempt: 0,
        versionId,
        error: "review idle timeout",
      },
      Date.parse(at(10_000))
    );
    expect(paused.pause.paused).toBe(true);
    expect(paused.pause.reason).toBe("review");
    expect(paused.resume).toMatchObject({ available: true, fromStage: "review", action: "resume" });

    // Explicit resume: paused -> running, fresh write-ahead review row.
    transitionIteration(iterationId, "running", { error: null });
    const rerunStageId = startStage(iterationId, 0, "review");

    const resumed = buildIterationProgress(
      {
        id: iterationId,
        status: "running",
        phase: "review",
        attempt: 0,
        versionId,
        error: null,
      },
      Date.now()
    );
    expect(resumed.currentStage).toBe("review");
    expect(resumed.stageStatus).toBe("running");
    expect(resumed.pause.paused).toBe(false);
    expect(resumed.pause.reason).toBeNull();
    expect(resumed.resume.available).toBe(false);
    expect(resumed.resume.action).toBeNull();
    expect(resumed.candidate).toMatchObject({ versionId, state: "candidate", awaitingPromotion: true });
    expect(rerunStageId).toBeGreaterThan(failedId);

    // A later infrastructure failure at the same stage reports the fresh row.
    failStage(rerunStageId, "capture crashed");
    transitionIteration(iterationId, "paused", { error: "capture crashed" });
    const pausedAgain = buildIterationProgress(
      {
        id: iterationId,
        status: "paused",
        phase: "review",
        attempt: 0,
        versionId,
        error: "capture crashed",
      },
      Date.now()
    );
    expect(pausedAgain.pause).toMatchObject({
      paused: true,
      reason: "review",
      detail: "capture crashed",
    });
    expect(pausedAgain.resume.fromStage).toBe("review");
  });

  test("paused restart freezes elapsed at last event and ignores a dangling running agent row", () => {
    const { orgId } = seedOrg();
    const iterationId = seedIteration(orgId, {
      status: "paused",
      phase: "implement",
      attempt: 0,
      error: "builder restart: paused on boot — resume explicitly",
    });
    seedStage(iterationId, 0, "implement", "running", { startedAt: at(1_000) });
    seedAgentRun(iterationId, {
      stage: "implement",
      status: "running",
      createdAt: at(1_000),
      lastActivityAt: at(5_000),
      timeoutMs: 10_000,
    });

    const progress = buildIterationProgress(
      {
        id: iterationId,
        status: "paused",
        phase: "implement",
        attempt: 0,
        versionId: null,
        error: "builder restart: paused on boot — resume explicitly",
      },
      Date.parse(at(50_000))
    );

    expect(progress.pause.reason).toBe("restart");
    expect(progress.timing).toMatchObject({
      source: "stage",
      startedAt: at(1_000),
      elapsedMs: 4_000,
      timeoutMs: 10_000,
      remainingMs: 6_000,
      timeoutExceeded: false,
    });
    expect(progress.lastActivityAt).toBe(at(5_000));
  });

  test("completed iteration reports active candidate as no longer awaiting promotion", () => {
    const { orgId, envId } = seedOrg();
    const versionId = seedVersion(envId, { state: "active", isActive: true });
    const iterationId = seedIteration(orgId, {
      status: "completed",
      phase: "promote",
      attempt: 0,
      versionId,
    });
    const allStages = ["plan", "implement", "gates", "stage", "capture", "review", "promote"];
    allStages.forEach((stage, index) => {
      seedStage(iterationId, 0, stage, "passed", {
        startedAt: at(index * 1_000),
        finishedAt: at(index * 1_000 + 500),
      });
    });

    const progress = buildIterationProgress(
      {
        id: iterationId,
        status: "completed",
        phase: "promote",
        attempt: 0,
        versionId,
        error: null,
      },
      Date.parse(at(20_000))
    );

    expect(progress.candidate).toMatchObject({
      versionId,
      state: "active",
      awaitingPromotion: false,
      isActive: true,
    });
    expect(progress.resume.available).toBe(false);
    expect(progress.pause.paused).toBe(false);
  });
});
