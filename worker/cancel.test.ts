import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { createOrganization } from "../lib/orgs";
import { getFeedback } from "../lib/feedback";
import { recordVersion } from "./validate";
import { __resetPublishForTests } from "./publish";
import {
  cancelIteration,
  isIterationCancelled,
  OPERATOR_CANCELLED_ERROR,
  OPERATOR_CANCELLED_PHASE,
} from "./cancel";

// Isolated sqlite root so this suite never touches the developer checkout's
// data/ dir (same pattern as lib/pipeline-state.test.ts / worker/iterations.test.ts).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-cancel-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-cancel-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
  __resetPublishForTests();
});

let seq = 0;
let shaSeq = 0;

function nextSha(): string {
  shaSeq += 1;
  return shaSeq.toString(16).padStart(40, "a");
}

function seedOrg(): { slug: string; orgId: number } {
  seq += 1;
  const slug = `cancel-${seq}`;
  const org = createOrganization({
    name: slug,
    slug,
    businessType: "consulting",
    tokenBudget: 500000,
  });
  return { slug, orgId: org.id };
}

function seedVersion(
  slug: string,
  opts: { state?: string; isActive?: boolean } = {}
): number {
  const id = recordVersion({
    slug,
    commitSha: nextSha(),
    result: { ok: true, checks: [], buildLog: "" },
  });
  const state = opts.state ?? (opts.isActive ? "active" : "candidate");
  getDb()
    .prepare("UPDATE preview_versions SET state = ?, is_active = ? WHERE id = ?")
    .run(state, opts.isActive ? 1 : 0, id);
  return id;
}

function seedIteration(
  orgId: number,
  status: string,
  opts: { versionId?: number | null; phase?: string | null } = {}
): number {
  const row = getDb()
    .prepare(
      "INSERT INTO customization_iterations (organization_id, status, version_id, phase) VALUES (?, ?, ?, ?) RETURNING id"
    )
    .get(orgId, status, opts.versionId ?? null, opts.phase ?? null) as { id: number };
  return row.id;
}

function seedFeedback(orgId: number, versionId: number, status: string): number {
  const row = getDb()
    .prepare(
      "INSERT INTO feedback_items (organization_id, preview_version_id, page, message, status) VALUES (?, ?, '/', 'msg', ?) RETURNING id"
    )
    .get(orgId, versionId, status) as { id: number };
  return row.id;
}

function linkFeedback(iterationId: number, feedbackId: number): void {
  getDb()
    .prepare("INSERT INTO iteration_feedback (iteration_id, feedback_id) VALUES (?, ?)")
    .run(iterationId, feedbackId);
}

function iterationRow(id: number) {
  return getDb().prepare("SELECT * FROM customization_iterations WHERE id = ?").get(id) as {
    id: number;
    status: string;
    phase: string | null;
    error: string | null;
    version_id: number | null;
  };
}

function versionRow(id: number) {
  return getDb()
    .prepare("SELECT id, state, is_active AS isActive, review_token AS reviewToken FROM preview_versions WHERE id = ?")
    .get(id) as { id: number; state: string; isActive: number; reviewToken: string | null };
}

function feedbackNote(iterationId: number, feedbackId: number): string | null {
  const row = getDb()
    .prepare("SELECT note FROM iteration_feedback WHERE iteration_id = ? AND feedback_id = ?")
    .get(iterationId, feedbackId) as { note: string | null } | undefined;
  return row?.note ?? null;
}

describe("cancelIteration", () => {
  test("running iteration transitions to terminal operator-cancelled state and frees the slot", async () => {
    const { slug, orgId } = seedOrg();
    const it = seedIteration(orgId, "running", { phase: "implement" });

    const result = await cancelIteration(slug);

    expect(result.cancelledCount).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      iterationId: it,
      previousStatus: "running",
      status: "failed",
      alreadyCancelled: false,
    });
    const row = iterationRow(it);
    expect(row.status).toBe("failed");
    expect(row.phase).toBe(OPERATOR_CANCELLED_PHASE);
    expect(row.error).toBe(OPERATOR_CANCELLED_ERROR);
    expect(isIterationCancelled(it)).toBe(true);
    // The single-flight slot is released, so a new running row can be claimed.
    expect(() => seedIteration(orgId, "running")).not.toThrow();
  });

  test("paused iteration also cancels to terminal failed", async () => {
    const { slug, orgId } = seedOrg();
    const it = seedIteration(orgId, "paused", { phase: "capture" });

    const result = await cancelIteration(slug, it);

    expect(result.cancelledCount).toBe(1);
    expect(result.results[0].previousStatus).toBe("paused");
    expect(iterationRow(it).status).toBe("failed");
    expect(isIterationCancelled(it)).toBe(true);
  });

  test("cancelling closes any still-running stage, preserving artifact and original error", async () => {
    const { slug, orgId } = seedOrg();
    const it = seedIteration(orgId, "running", { phase: "implement" });
    const stageId = (
      getDb()
        .prepare(
          `INSERT INTO iteration_stages
             (iteration_id, attempt, stage, status, artifact_json, error)
           VALUES (?, 0, 'implement', 'running', ?, ?) RETURNING id`
        )
        .get(it, JSON.stringify({ commitSha: "cancel-sha" }), "agent in progress") as { id: number }
    ).id;

    await cancelIteration(slug, it);

    const row = getDb()
      .prepare("SELECT status, error, artifact_json, finished_at FROM iteration_stages WHERE id = ?")
      .get(stageId) as {
      status: string;
      error: string | null;
      artifact_json: string | null;
      finished_at: string | null;
    };
    expect(row.status).toBe("failed");
    expect(row.finished_at).not.toBeNull();
    expect(row.artifact_json).toBe(JSON.stringify({ commitSha: "cancel-sha" }));
    expect(row.error).toContain("agent in progress");
    expect(row.error).toContain(OPERATOR_CANCELLED_ERROR);
  });

  test("discards a staged candidate but never the active promoted version", async () => {
    const { slug: slugA, orgId: orgA } = seedOrg();
    const active = seedVersion(slugA, { state: "active", isActive: true });
    const candidate = seedVersion(slugA, { state: "candidate", isActive: false });
    const it = seedIteration(orgA, "running", { versionId: candidate });

    const result = await cancelIteration(slugA, it);

    expect(result.results[0].discardedVersionId).toBe(candidate);
    expect(versionRow(candidate)).toMatchObject({ state: "discarded", isActive: 0, reviewToken: null });
    expect(versionRow(active)).toMatchObject({ state: "active", isActive: 1 });

    // Active promoted version attached to an iteration must never be discarded.
    const { slug: slugB, orgId: orgB } = seedOrg();
    const activeB = seedVersion(slugB, { state: "active", isActive: true });
    const itB = seedIteration(orgB, "running", { versionId: activeB });
    const resultB = await cancelIteration(slugB, itB);
    expect(resultB.results[0].discardedVersionId).toBeNull();
    expect(resultB.results[0].warnings).toEqual([]);
    expect(versionRow(activeB)).toMatchObject({ state: "active", isActive: 1 });
  });

  test("discard errors are recorded as warnings and do not block the cancel", async () => {
    const { slug, orgId } = seedOrg();
    const candidate = seedVersion(slug, { state: "candidate", isActive: false });
    const it = seedIteration(orgId, "running", { versionId: candidate });

    const result = await cancelIteration(slug, it, {
      discardCandidate: async () => {
        throw new Error("publish lock unavailable");
      },
    });

    expect(result.cancelledCount).toBe(1);
    expect(result.results[0].discardedVersionId).toBeNull();
    expect(result.results[0].warnings.join("\n")).toMatch(/publish lock unavailable/);
    expect(iterationRow(it).status).toBe("failed");
    expect(isIterationCancelled(it)).toBe(true);
  });

  test("idempotent repeat calls return alreadyCancelled without re-running cleanup", async () => {
    const { slug, orgId } = seedOrg();
    const candidate = seedVersion(slug, { state: "candidate", isActive: false });
    const it = seedIteration(orgId, "running", { versionId: candidate });

    const first = await cancelIteration(slug, it);
    expect(first.cancelledCount).toBe(1);
    expect(first.results[0].alreadyCancelled).toBe(false);

    const second = await cancelIteration(slug, it);
    expect(second.cancelledCount).toBe(0);
    expect(second.results[0].alreadyCancelled).toBe(true);

    // Slug-only repeat after cancellation is also idempotent.
    const third = await cancelIteration(slug);
    expect(third.cancelledCount).toBe(0);
    expect(third.results[0].alreadyCancelled).toBe(true);
    expect(third.results[0].iterationId).toBe(it);
  });

  test("no active iteration is rejected; completed/escalated/unknown ids are rejected", async () => {
    const { slug, orgId } = seedOrg();
    const completed = seedIteration(orgId, "completed");
    await expect(cancelIteration(slug)).rejects.toThrow(/no active iteration/);

    await expect(cancelIteration(slug, completed)).rejects.toThrow(/only running or paused/);
    await expect(cancelIteration(slug, 999_999)).rejects.toThrow(/unknown iteration/);

    const { slug: otherSlug, orgId: otherOrg } = seedOrg();
    const otherIt = seedIteration(otherOrg, "running");
    await expect(cancelIteration(otherSlug, otherIt + 999_999)).rejects.toThrow(/unknown iteration/);
    await expect(cancelIteration("no-such-cancel-org")).rejects.toThrow(/unknown org/);
  });

  test("cancels all active running/paused iterations when no id is supplied", async () => {
    const { slug, orgId } = seedOrg();
    const pausedOld = seedIteration(orgId, "paused");
    const running = seedIteration(orgId, "running");
    const completed = seedIteration(orgId, "completed");

    const result = await cancelIteration(slug);

    expect(result.cancelledCount).toBe(2);
    expect(result.results.map((r) => r.iterationId).sort((a, b) => a - b)).toEqual(
      [pausedOld, running].sort((a, b) => a - b)
    );
    expect(isIterationCancelled(pausedOld)).toBe(true);
    expect(isIterationCancelled(running)).toBe(true);
    expect(iterationRow(completed).status).toBe("completed");
  });

  test("linked feedback settles to needs-clarification and is never falsely completed", async () => {
    const { slug, orgId } = seedOrg();
    const version = seedVersion(slug, { state: "active", isActive: true });
    const it = seedIteration(orgId, "running");
    const analyzing = seedFeedback(orgId, version, "analyzing");
    const accepted = seedFeedback(orgId, version, "accepted");
    const implementing = seedFeedback(orgId, version, "implementing");
    const completed = seedFeedback(orgId, version, "completed");
    const rejected = seedFeedback(orgId, version, "rejected");
    const pending = seedFeedback(orgId, version, "pending");
    for (const id of [analyzing, accepted, implementing, completed, rejected, pending]) {
      linkFeedback(it, id);
    }

    const result = await cancelIteration(slug, it);

    expect(result.results[0].feedbackIds.sort((a, b) => a - b)).toEqual(
      [analyzing, accepted, implementing, completed, rejected, pending].sort((a, b) => a - b)
    );
    expect(getFeedback(analyzing)?.status).toBe("needs-clarification");
    expect(getFeedback(accepted)?.status).toBe("needs-clarification");
    expect(getFeedback(implementing)?.status).toBe("needs-clarification");
    expect(getFeedback(completed)?.status).toBe("completed");
    expect(getFeedback(rejected)?.status).toBe("rejected");
    expect(getFeedback(pending)?.status).toBe("pending");
    expect(getFeedback(analyzing)?.status).not.toBe("completed");
    expect(feedbackNote(it, analyzing)).toBe("iteration cancelled by operator");
    expect(feedbackNote(it, accepted)).toBe("iteration cancelled by operator");
    expect(feedbackNote(it, completed)).toBeNull();
  });

  test("active generate and override jobs for the cancelled iteration are marked failed", async () => {
    const { slug, orgId } = seedOrg();
    const it = seedIteration(orgId, "running");
    const genJob = getDb()
      .prepare("INSERT INTO jobs (kind, payload_json, status) VALUES ('generate', ?, 'running') RETURNING id")
      .get(JSON.stringify({ slug })) as { id: number };
    const overrideJob = getDb()
      .prepare("INSERT INTO jobs (kind, payload_json, status) VALUES ('override', ?, 'running') RETURNING id")
      .get(JSON.stringify({ slug, iterationId: it })) as { id: number };
    const unrelatedJob = getDb()
      .prepare("INSERT INTO jobs (kind, payload_json, status) VALUES ('release', ?, 'running') RETURNING id")
      .get(JSON.stringify({ slug })) as { id: number };

    await cancelIteration(slug, it);

    const readJob = (id: number) =>
      getDb().prepare("SELECT status, payload_json FROM jobs WHERE id = ?").get(id) as {
        status: string;
        payload_json: string;
      };
    const gen = readJob(genJob.id);
    expect(gen.status).toBe("failed");
    expect(JSON.parse(gen.payload_json).error).toBe(OPERATOR_CANCELLED_ERROR);
    const ov = readJob(overrideJob.id);
    expect(ov.status).toBe("failed");
    expect(JSON.parse(ov.payload_json).error).toBe(OPERATOR_CANCELLED_ERROR);
    expect(readJob(unrelatedJob.id).status).toBe("running");
  });

  test("isIterationCancelled is false for ordinary failures and completed rows", () => {
    const { orgId } = seedOrg();
    const failed = seedIteration(orgId, "failed", { phase: "implement" });
    const completed = seedIteration(orgId, "completed");
    getDb()
      .prepare("UPDATE customization_iterations SET error = 'boom' WHERE id = ?")
      .run(failed);
    expect(isIterationCancelled(failed)).toBe(false);
    expect(isIterationCancelled(completed)).toBe(false);
    expect(isIterationCancelled(999_999)).toBe(false);
  });
});
