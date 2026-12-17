import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../../../../../lib/db";
import { createOrganization } from "../../../../../lib/orgs";
import { failStage, startStage, transitionIteration } from "../../../../../lib/pipeline-state";
import { GET } from "./route";

process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-status-route-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-status-route-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

let seq = 0;

function iso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

async function getStatus(slug: string): Promise<Response> {
  return GET(new Request(`http://builder.local/api/orgs/${slug}/status`), {
    params: Promise.resolve({ slug }),
  });
}

describe("GET /api/orgs/[slug]/status pipeline progress", () => {
  test("exposes live diagnostics shape while running and updates activity/timeout fields", async () => {
    seq += 1;
    const slug = `status-progress-${seq}`;
    const org = createOrganization({
      name: "Status Progress",
      slug,
      businessType: "consulting",
      tokenBudget: 500000,
    });
    const envId = (
      getDb()
        .prepare(
          "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, 'preview', ?) RETURNING id"
        )
        .get(org.id, `org-${slug}.localhost`) as { id: number }
    ).id;
    const versionId = (
      getDb()
        .prepare(
          "INSERT INTO preview_versions (environment_id, commit_sha, state, is_active) VALUES (?, ?, 'candidate', 0) RETURNING id"
        )
        .get(envId, "a".repeat(40)) as { id: number }
    ).id;
    const iterationId = (
      getDb()
        .prepare(
          `INSERT INTO customization_iterations
             (organization_id, status, phase, attempt, version_id)
           VALUES (?, 'running', 'implement', 1, ?) RETURNING id`
        )
        .get(org.id, versionId) as { id: number }
    ).id;
    const startedAt = iso(-10_000);
    const runCreatedAt = iso(-8_000);
    const lastActivityAt = iso(-2_000);
    getDb()
      .prepare(
        `INSERT INTO iteration_stages (iteration_id, attempt, stage, status, started_at)
         VALUES (?, 1, 'implement', 'running', ?)`
      )
      .run(iterationId, startedAt);
    const runId = (
      getDb()
        .prepare(
          `INSERT INTO agent_runs
             (iteration_id, stage, model, attempt, status, created_at, last_activity_at, timeout_ms)
           VALUES (?, 'implement', 'opencode-go/muse-ember-1.1-free', 1, 'running', ?, ?, 60000)
           RETURNING id`
        )
        .get(iterationId, runCreatedAt, lastActivityAt) as { id: number }
    ).id;

    const res = await getStatus(slug);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      iteration: {
        id: number;
        status: string;
        progress: Record<string, any>;
      };
      progress: Record<string, any>;
    };
    expect(body.iteration.id).toBe(iterationId);
    expect(body.iteration.status).toBe("running");
    expect(body.progress).toEqual(body.iteration.progress);

    const progress = body.progress;
    expect(progress).toMatchObject({
      currentStage: "implement",
      attempt: 1,
      stageStatus: "running",
      lastActivityAt,
      lastActivitySource: "agent",
      timeoutMs: 60_000,
      timeoutExceeded: false,
      timing: {
        source: "agent",
        startedAt: runCreatedAt,
        timeoutMs: 60_000,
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
      },
      resume: {
        available: false,
        fromStage: null,
        action: null,
        blockedReason: "iteration is already running",
      },
      agent: {
        runId,
        stage: "implement",
        attempt: 1,
        status: "running",
        timeoutMs: 60_000,
        model: "opencode-go/muse-ember-1.1-free",
      },
    });
    expect(progress.elapsedMs).toBeGreaterThanOrEqual(7_000);
    expect(progress.elapsedMs).toBeLessThan(20_000);
    expect(progress.remainingMs).toBeGreaterThan(0);
    expect(progress.timeoutAt).toBe(new Date(Date.parse(runCreatedAt) + 60_000).toISOString());

    // A newer agent activity event is reflected by the next poll without caching.
    const newerActivity = iso(-500);
    getDb()
      .prepare("UPDATE agent_runs SET last_activity_at = ? WHERE id = ?")
      .run(newerActivity, runId);
    const second = (await (await getStatus(slug)).json()) as { progress: Record<string, any> };
    expect(second.progress.lastActivityAt).toBe(newerActivity);
    expect(second.progress.lastActivitySource).toBe("agent");
  });

  test("pause/resume transitions surface pause reason, candidate state and resume action across polls", async () => {
    seq += 1;
    const slug = `status-pause-${seq}`;
    const org = createOrganization({
      name: "Status Pause",
      slug,
      businessType: "agency",
      tokenBudget: 500000,
    });
    const iterationId = (
      getDb()
        .prepare(
          "INSERT INTO customization_iterations (organization_id, status, phase, attempt) VALUES (?, 'running', 'review', 0) RETURNING id"
        )
        .get(org.id) as { id: number }
    ).id;
    for (const stage of ["plan", "implement", "gates", "stage", "capture"]) {
      const stageId = startStage(iterationId, 0, stage);
      getDb()
        .prepare("UPDATE iteration_stages SET status = 'passed', finished_at = ? WHERE id = ?")
        .run(new Date().toISOString(), stageId);
    }
    const reviewStageId = startStage(iterationId, 0, "review");
    failStage(reviewStageId, "review idle timeout: no OpenCode event for 600000ms");
    transitionIteration(iterationId, "paused", {
      error: "review idle timeout: no OpenCode event for 600000ms",
    });

    const pausedRes = await getStatus(slug);
    expect(pausedRes.status).toBe(200);
    const pausedBody = (await pausedRes.json()) as {
      iteration: { status: string; progress: Record<string, any> };
      progress: Record<string, any>;
    };
    expect(pausedBody.iteration.status).toBe("paused");
    expect(pausedBody.progress).toMatchObject({
      currentStage: "review",
      attempt: 0,
      stageStatus: "failed",
      pause: {
        paused: true,
        reason: "review",
        label: "Paused during review",
        stage: "review",
        attempt: 0,
        detail: "review idle timeout: no OpenCode event for 600000ms",
      },
      resume: {
        available: true,
        fromStage: "review",
        attempt: 0,
        action: "resume",
        blockedReason: null,
      },
    });

    // Explicit resume: paused -> running and a fresh review attempt row.
    transitionIteration(iterationId, "running", { error: null });
    startStage(iterationId, 0, "review");
    const resumedBody = (await (await getStatus(slug)).json()) as {
      iteration: { status: string; progress: Record<string, any> };
      progress: Record<string, any>;
    };
    expect(resumedBody.iteration.status).toBe("running");
    expect(resumedBody.progress).toMatchObject({
      currentStage: "review",
      stageStatus: "running",
      resume: {
        available: false,
        fromStage: null,
        action: null,
        blockedReason: "iteration is already running",
      },
    });
    expect(resumedBody.progress.pause).toMatchObject({
      paused: false,
      reason: null,
      stage: null,
      detail: null,
    });
  });

  test("unknown slug still 404s and orgs with no iteration report null progress", async () => {
    const missing = await getStatus("status-no-such-org");
    expect(missing.status).toBe(404);

    seq += 1;
    const slug = `status-empty-${seq}`;
    createOrganization({
      name: "Status Empty",
      slug,
      businessType: "services",
      tokenBudget: 500000,
    });
    const res = await getStatus(slug);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { iteration: unknown; progress: unknown };
    expect(body.iteration).toBeNull();
    expect(body.progress).toBeNull();
  });
});
