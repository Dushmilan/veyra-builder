import { afterAll, describe, expect, test } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "./db";
import { computeIterationPerf, formatPerfReport } from "./perf";

const TMP_ROOT = mkdtempSync(join(tmpdir(), "veyra-perf-test-"));
let seq = 0;

afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

function freshDbPath(label: string): string {
  seq += 1;
  return join(TMP_ROOT, `${label}-${seq}.db`);
}

const TELEMETRY_COLUMNS: Array<[string, string]> = [
  ["finished_at", "TEXT"],
  ["duration_ms", "INTEGER"],
  ["status", "TEXT"],
  ["tool_calls", "INTEGER"],
  ["edit_calls", "INTEGER"],
  ["first_edit_ms", "INTEGER"],
  ["error", "TEXT"],
];

function openMigrated(dbPath: string, addTelemetry: boolean): Database.Database {
  const db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  // The runtime migrations may already include 000010 (telemetry columns).
  // Adjust only as needed so both schema shapes are exercised deterministically.
  const existing = new Set(
    (db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  for (const [col, type] of TELEMETRY_COLUMNS) {
    if (addTelemetry && !existing.has(col)) {
      db.exec(`ALTER TABLE agent_runs ADD COLUMN ${col} ${type}`);
    } else if (!addTelemetry && existing.has(col)) {
      db.exec(`ALTER TABLE agent_runs DROP COLUMN ${col}`);
    }
  }
  return db;
}

interface StageSeed {
  iterationId: number;
  attempt: number;
  stage: string;
  status: string;
  startedAt: string;
  finishedAt?: string | null;
  artifact?: unknown;
  error?: string | null;
}

function insertStage(db: Database.Database, s: StageSeed): number {
  const row = db
    .prepare(
      `INSERT INTO iteration_stages
         (iteration_id, attempt, stage, status, artifact_json, error, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
    )
    .get(
      s.iterationId,
      s.attempt,
      s.stage,
      s.status,
      s.artifact === undefined ? null : JSON.stringify(s.artifact),
      s.error ?? null,
      s.startedAt,
      s.finishedAt ?? null
    ) as { id: number };
  return row.id;
}

interface AgentRunSeed {
  iterationId: number;
  stage?: string;
  model?: string | null;
  attempt?: number;
  commitSha?: string | null;
  usageJson?: string;
  createdAt: string;
  finishedAt?: string | null;
  durationMs?: number | null;
  status?: string | null;
  toolCalls?: number | null;
  editCalls?: number | null;
  firstEditMs?: number | null;
}

function insertAgentRun(db: Database.Database, r: AgentRunSeed): number {
  const row = db
    .prepare(
      `INSERT INTO agent_runs
         (iteration_id, stage, model, attempt, commit_sha, usage_json, created_at,
          finished_at, duration_ms, status, tool_calls, edit_calls, first_edit_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
    )
    .get(
      r.iterationId,
      r.stage ?? null,
      r.model ?? null,
      r.attempt ?? 0,
      r.commitSha ?? null,
      r.usageJson ?? "{}",
      r.createdAt,
      r.finishedAt ?? null,
      r.durationMs ?? null,
      r.status ?? null,
      r.toolCalls ?? null,
      r.editCalls ?? null,
      r.firstEditMs ?? null
    ) as { id: number };
  return row.id;
}

function insertOrg(db: Database.Database, slug: string): number {
  return (
    db.prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id").get(slug, slug) as {
      id: number;
    }
  ).id;
}

function insertIteration(
  db: Database.Database,
  orgId: number,
  status: string,
  createdAt: string,
  opts: { attempt?: number; versionId?: number | null; reviewJson?: unknown; error?: string | null } = {}
): number {
  return (
    db
      .prepare(
        `INSERT INTO customization_iterations
           (organization_id, status, created_at, attempt, version_id, review_json, error)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`
      )
      .get(
        orgId,
        status,
        createdAt,
        opts.attempt ?? 0,
        opts.versionId ?? null,
        opts.reviewJson === undefined ? null : JSON.stringify(opts.reviewJson),
        opts.error ?? null
      ) as { id: number }
  ).id;
}

function insertValidationRun(
  db: Database.Database,
  commitSha: string,
  ok: boolean,
  checks: unknown[],
  createdAt: string
): void {
  db.prepare(
    "INSERT INTO validation_runs (commit_sha, ok, checks_json, build_log, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(commitSha, ok ? 1 : 0, JSON.stringify(checks), "", createdAt);
}

function seedFullFixture(dbPath: string): void {
  const db = openMigrated(dbPath, true);
  try {
    const orgId = insertOrg(db, "acme");
    const env = db
      .prepare(
        "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, 'preview', ?) RETURNING id"
      )
      .get(orgId, "acme.localhost") as { id: number };
    const vDiscarded = (
      db
        .prepare(
          "INSERT INTO preview_versions (environment_id, commit_sha, is_active, state) VALUES (?, 'sha-1a', 0, 'discarded') RETURNING id"
        )
        .get(env.id) as { id: number }
    ).id;
    const vFinal = (
      db
        .prepare(
          "INSERT INTO preview_versions (environment_id, commit_sha, is_active, state) VALUES (?, 'sha-1b', 1, 'active') RETURNING id"
        )
        .get(env.id) as { id: number }
    ).id;

    // Iteration 1: completed after one correction (attempt 0 review failed,
    // attempt 1 passed); includes a same-attempt implement retry.
    const it1 = insertIteration(db, orgId, "completed", "2026-01-01T00:00:00.000Z", {
      attempt: 1,
      versionId: vFinal,
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 0,
      stage: "plan",
      status: "passed",
      startedAt: "2026-01-01T00:00:10.000Z",
      finishedAt: "2026-01-01T00:00:12.000Z",
      artifact: {},
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 0,
      stage: "implement",
      status: "failed",
      startedAt: "2026-01-01T00:00:12.000Z",
      finishedAt: "2026-01-01T00:00:15.000Z",
      error: "agent failed",
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 0,
      stage: "implement",
      status: "passed",
      startedAt: "2026-01-01T00:00:15.000Z",
      finishedAt: "2026-01-01T00:00:20.000Z",
      artifact: { commitSha: "sha-1a", sessionId: "ses_a" },
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 0,
      stage: "gates",
      status: "passed",
      startedAt: "2026-01-01T00:00:20.000Z",
      finishedAt: "2026-01-01T00:00:23.000Z",
      artifact: { commitSha: "sha-1a", failures: [] },
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 0,
      stage: "stage",
      status: "passed",
      startedAt: "2026-01-01T00:00:23.000Z",
      finishedAt: "2026-01-01T00:00:24.000Z",
      artifact: { versionId: vDiscarded, commitSha: "sha-1a" },
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 0,
      stage: "review",
      status: "passed",
      startedAt: "2026-01-01T00:00:24.000Z",
      finishedAt: "2026-01-01T00:00:26.000Z",
      artifact: {
        report: {
          verdict: "correction",
          defects: [
            { id: "D1", severity: "critical", component: "Hero", description: "x" },
            { id: "D2", severity: "high", component: "Nav", description: "y" },
          ],
        },
        verdict: "correction",
        blockingDefectIds: ["D1", "D2"],
        verdictMismatch: false,
        discardedVersionId: vDiscarded,
      },
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 1,
      stage: "implement",
      status: "passed",
      startedAt: "2026-01-01T00:00:30.000Z",
      finishedAt: "2026-01-01T00:00:32.000Z",
      artifact: { commitSha: "sha-1b", sessionId: "ses_b" },
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 1,
      stage: "gates",
      status: "passed",
      startedAt: "2026-01-01T00:00:32.000Z",
      finishedAt: "2026-01-01T00:00:34.000Z",
      artifact: { commitSha: "sha-1b", failures: [] },
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 1,
      stage: "stage",
      status: "passed",
      startedAt: "2026-01-01T00:00:34.000Z",
      finishedAt: "2026-01-01T00:00:35.000Z",
      artifact: { versionId: vFinal, commitSha: "sha-1b" },
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 1,
      stage: "capture",
      status: "passed",
      startedAt: "2026-01-01T00:00:35.000Z",
      finishedAt: "2026-01-01T00:00:36.000Z",
      artifact: { versionId: vFinal, attempt: 1, count: 3 },
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 1,
      stage: "review",
      status: "passed",
      startedAt: "2026-01-01T00:00:36.000Z",
      finishedAt: "2026-01-01T00:00:38.000Z",
      artifact: {
        report: {
          verdict: "pass",
          defects: [{ id: "D3", severity: "medium", component: "Footer", description: "z" }],
        },
        verdict: "pass",
        blockingDefectIds: [],
        verdictMismatch: false,
      },
    });
    insertStage(db, {
      iterationId: it1,
      attempt: 1,
      stage: "promote",
      status: "passed",
      startedAt: "2026-01-01T00:00:38.000Z",
      finishedAt: "2026-01-01T00:00:39.000Z",
      artifact: { versionId: vFinal },
    });

    insertAgentRun(db, {
      iterationId: it1,
      stage: "plan",
      model: "model-a",
      attempt: 0,
      usageJson: JSON.stringify({ input: 100, output: 20, total: 120 }),
      createdAt: "2026-01-01T00:00:10.000Z",
      finishedAt: "2026-01-01T00:00:11.500Z",
      durationMs: 1500,
      status: "ok",
      toolCalls: 2,
      editCalls: 0,
      firstEditMs: null,
    });
    insertAgentRun(db, {
      iterationId: it1,
      stage: "implement",
      model: "model-a",
      attempt: 0,
      commitSha: "sha-1a",
      usageJson: JSON.stringify({ input: 200, output: 50, total: 250 }),
      createdAt: "2026-01-01T00:00:16.000Z",
      finishedAt: "2026-01-01T00:00:20.000Z",
      durationMs: 4000,
      status: "ok",
      toolCalls: 8,
      editCalls: 2,
      firstEditMs: 1500,
    });
    insertAgentRun(db, {
      iterationId: it1,
      stage: "implement",
      model: "model-b",
      attempt: 1,
      commitSha: "sha-1b",
      usageJson: JSON.stringify({ input: 300, output: 60, total: 360 }),
      createdAt: "2026-01-01T00:00:30.200Z",
      finishedAt: "2026-01-01T00:00:32.000Z",
      durationMs: 1800,
      status: "ok",
      toolCalls: 4,
      editCalls: 1,
      firstEditMs: 700,
    });
    insertAgentRun(db, {
      iterationId: it1,
      stage: "review",
      model: "model-a",
      attempt: 1,
      usageJson: "{}",
      createdAt: "2026-01-01T00:00:36.400Z",
      finishedAt: "2026-01-01T00:00:38.000Z",
      durationMs: 1600,
      status: "ok",
      toolCalls: 1,
      editCalls: 0,
      firstEditMs: null,
    });

    insertValidationRun(
      db,
      "sha-1a",
      false,
      [
        { name: "diff-guard", ok: true, output: "ok", durationMs: 40 },
        { name: "build", ok: false, output: "fail", duration_ms: 210 },
      ],
      "2026-01-01T00:00:22.000Z"
    );
    insertValidationRun(
      db,
      "sha-1b",
      true,
      [
        { name: "diff-guard", ok: true, output: "ok", durationMs: 50 },
        { name: "build", ok: true, output: "ok", durationMs: 300 },
        { name: "test", ok: true, output: "ok" },
      ],
      "2026-01-01T00:00:33.000Z"
    );

    const captureStmt = db.prepare(
      "INSERT INTO review_captures (version_id, attempt, kind, page_key, path, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    );
    captureStmt.run(vFinal, 1, "candidate", "dashboard", "shots/d1.png", "2026-01-01T00:00:35.000Z");
    captureStmt.run(vFinal, 1, "candidate", "settings", "shots/d2.png", "2026-01-01T00:00:35.400Z");
    captureStmt.run(vFinal, 1, "reference", "dashboard", "shots/d3.png", "2026-01-01T00:00:35.900Z");

    // Iteration 2: failed, no correction, no telemetry rows.
    const it2 = insertIteration(db, orgId, "failed", "2026-01-01T00:00:40.000Z", {
      error: "agent failed: boom",
    });
    insertStage(db, {
      iterationId: it2,
      attempt: 0,
      stage: "plan",
      status: "passed",
      startedAt: "2026-01-01T00:00:45.000Z",
      finishedAt: "2026-01-01T00:00:46.000Z",
      artifact: {},
    });
    insertStage(db, {
      iterationId: it2,
      attempt: 0,
      stage: "implement",
      status: "failed",
      startedAt: "2026-01-01T00:00:46.000Z",
      finishedAt: "2026-01-01T00:00:48.000Z",
      error: "agent failed: boom",
    });

    // Iteration 3: completed without correction; review report lives in
    // review_json fallback (no review stage artifact defects parsed).
    const it3 = insertIteration(db, orgId, "completed", "2026-01-01T00:00:50.000Z", {
      reviewJson: { verdict: "pass", defects: [{ id: "D1", severity: "low" }] },
    });
    insertStage(db, {
      iterationId: it3,
      attempt: 0,
      stage: "plan",
      status: "passed",
      startedAt: "2026-01-01T00:00:52.000Z",
      finishedAt: "2026-01-01T00:00:53.000Z",
      artifact: {},
    });
    insertStage(db, {
      iterationId: it3,
      attempt: 0,
      stage: "implement",
      status: "passed",
      startedAt: "2026-01-01T00:00:53.000Z",
      finishedAt: "2026-01-01T00:00:55.000Z",
      artifact: { commitSha: "sha-unvalidated" },
    });
    insertStage(db, {
      iterationId: it3,
      attempt: 0,
      stage: "review",
      status: "passed",
      startedAt: "2026-01-01T00:00:55.000Z",
      finishedAt: "2026-01-01T00:00:56.000Z",
      artifact: { verdict: "pass" },
    });
    insertStage(db, {
      iterationId: it3,
      attempt: 0,
      stage: "promote",
      status: "passed",
      startedAt: "2026-01-01T00:00:56.000Z",
      finishedAt: "2026-01-01T00:00:57.000Z",
      artifact: {},
    });

    // Iteration 4: escalated after one correction -> not approved.
    const it4 = insertIteration(db, orgId, "escalated", "2026-01-01T00:00:58.000Z", {
      attempt: 1,
      error: "blocking visual defects",
    });
    insertStage(db, {
      iterationId: it4,
      attempt: 1,
      stage: "implement",
      status: "failed",
      startedAt: "2026-01-01T00:01:00.000Z",
      finishedAt: "2026-01-01T00:01:01.000Z",
      error: "still broken",
    });
  } finally {
    db.close();
  }
}

const FIXED_NOW = "2026-01-02T00:00:00.000Z";

describe("computeIterationPerf", () => {
  test("aggregates per-iteration metrics and campaign summary with telemetry", () => {
    const dbPath = freshDbPath("full");
    seedFullFixture(dbPath);
    const report = computeIterationPerf({ dbPath, now: FIXED_NOW });
    expect(report.generatedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(report.iterations.map((i) => i.id)).toEqual([1, 2, 3, 4]);

    const it1 = report.iterations[0];
    expect(it1.slug).toBe("acme");
    expect(it1.status).toBe("completed");
    expect(it1.attempt).toBe(1);
    expect(it1.attemptCount).toBe(2);
    expect(it1.corrections).toBe(1);
    expect(it1.corrected).toBe(true);
    expect(it1.retries).toBe(1);
    expect(it1.failedStages).toBe(1);
    expect(it1.totalWallMs).toBe(29_000);
    expect(it1.timeToApprovalMs).toBe(29_000);
    expect(it1.queueMs).toBe(10_000);
    expect(it1.firstStageStartedAt).toBe("2026-01-01T00:00:10.000Z");
    expect(it1.lastStageFinishedAt).toBe("2026-01-01T00:00:39.000Z");

    const byStage = Object.fromEntries(it1.stages.map((s) => [s.stage, s]));
    expect(byStage.plan).toMatchObject({
      runs: 1,
      passed: 1,
      failed: 0,
      totalMs: 2000,
      passedMs: 2000,
      failedMs: null,
      avgMs: 2000,
    });
    expect(byStage.implement).toMatchObject({
      runs: 3,
      passed: 2,
      failed: 1,
      totalMs: 10_000,
      passedMs: 7000,
      failedMs: 3000,
      avgMs: 3333,
    });
    expect(byStage.review).toMatchObject({ runs: 2, passed: 2, failed: 0, totalMs: 4000 });

    expect(it1.review).toEqual({
      verdict: "pass",
      defects: 1,
      blockingDefects: 0,
      bySeverity: { critical: 0, high: 0, medium: 1, low: 0 },
      stageRuns: 2,
      verdictMismatch: false,
    });

    expect(it1.captures).toMatchObject({
      count: 3,
      candidate: 2,
      reference: 1,
      other: 0,
      timingMs: 900,
    });
    expect(it1.captures?.versions).toContain(it1.captures?.versions[0]);

    expect(it1.agentRuns.count).toBe(4);
    expect(it1.agentRuns.byStage).toEqual({ implement: 2, plan: 1, review: 1 });
    expect(it1.agentRuns.byStatus).toEqual({ ok: 4 });
    expect(it1.agentRuns.durationMs).toBe(8900);
    expect(it1.agentRuns.avgDurationMs).toBe(2225);
    expect(it1.agentRuns.toolCalls).toBe(15);
    expect(it1.agentRuns.editCalls).toBe(3);
    expect(it1.agentRuns.toolCallsPerEdit).toBe(5);
    expect(it1.agentRuns.firstEdit).toEqual({
      count: 2,
      avgMs: 1100,
      minMs: 700,
      maxMs: 1500,
    });
    expect(it1.agentRuns.tokens).toEqual({ input: 600, output: 130, total: 730 });
    expect(it1.agentRuns.byModel["model-a"]).toEqual({
      runs: 3,
      durationMs: 7100,
      avgDurationMs: 2367,
      toolCalls: 11,
      editCalls: 2,
      firstEditAvgMs: 1500,
    });
    expect(it1.agentRuns.byModel["model-b"]).toEqual({
      runs: 1,
      durationMs: 1800,
      avgDurationMs: 1800,
      toolCalls: 4,
      editCalls: 1,
      firstEditAvgMs: 700,
    });

    expect(it1.validation).toMatchObject({
      runs: 2,
      latestOk: true,
      totalChecks: 5,
      checksPassed: 4,
      checksFailed: 1,
      checksWithDuration: 4,
      totalCheckDurationMs: 600,
      avgCheckDurationMs: 150,
      runDurationMs: null,
    });
    const checks = Object.fromEntries((it1.validation?.byCheck ?? []).map((c) => [c.name, c]));
    expect(checks.build).toMatchObject({
      runs: 2,
      passed: 1,
      failed: 1,
      durationCount: 2,
      totalDurationMs: 510,
      avgDurationMs: 255,
    });
    expect(checks["diff-guard"]).toMatchObject({
      runs: 2,
      passed: 2,
      failed: 0,
      avgDurationMs: 45,
    });
    expect(checks.test).toMatchObject({
      runs: 1,
      passed: 1,
      failed: 0,
      durationCount: 0,
      totalDurationMs: null,
      avgDurationMs: null,
    });

    expect(it1.timeBreakdown).toEqual({
      queueMs: 10_000,
      totalWallMs: 29_000,
      stageSumMs: 25_000,
      agentMs: 8900,
      nonAgentMs: 16_100,
      modelMs: null,
      toolMs: null,
    });

    const it2 = report.iterations[1];
    expect(it2).toMatchObject({
      slug: "acme",
      status: "failed",
      attempt: 0,
      attemptCount: 1,
      corrections: 0,
      corrected: false,
      retries: 0,
      failedStages: 1,
      totalWallMs: 3000,
      timeToApprovalMs: null,
      queueMs: 5000,
      review: null,
      captures: null,
      validation: null,
      error: "agent failed: boom",
    });
    expect(it2.agentRuns).toMatchObject({
      count: 0,
      durationMs: null,
      avgDurationMs: null,
      toolCalls: null,
      editCalls: null,
      toolCallsPerEdit: null,
      firstEdit: null,
      tokens: null,
    });
    expect(it2.timeBreakdown).toMatchObject({ agentMs: null, nonAgentMs: null, modelMs: null, toolMs: null });

    const it3 = report.iterations[2];
    expect(it3.review).toMatchObject({
      verdict: "pass",
      defects: 1,
      blockingDefects: 0,
      bySeverity: { critical: 0, high: 0, medium: 0, low: 1 },
      stageRuns: 1,
    });
    expect(it3.timeToApprovalMs).toBe(5000);

    const it4 = report.iterations[3];
    expect(it4.corrected).toBe(true);
    expect(it4.status).toBe("escalated");
    expect(it4.timeToApprovalMs).toBeNull();
    expect(it4.attemptCount).toBe(2);

    const s = report.summary;
    expect(s.iterationCount).toBe(4);
    expect(s.statusCounts).toEqual({ completed: 2, escalated: 1, failed: 1 });
    expect(s.completedCount).toBe(2);
    expect(s.correctedIterations).toBe(2);
    expect(s.correctionSuccesses).toBe(1);
    expect(s.correctionSuccessRate).toBe(0.5);
    expect(s.avgTotalWallMs).toBe(9500);
    expect(s.avgTimeToApprovalMs).toBe(17_000);
    expect(s.avgQueueMs).toBe(4750);
    expect(s.avgStageSumMs).toBe(8500);
    expect(s.avgOrchestrationOverheadMs).toBe(16_100);
    expect(s.avgCorrections).toBe(0.5);
    expect(s.review).toEqual({
      iterationsWithReview: 2,
      pass: 2,
      correction: 0,
      otherVerdicts: 0,
      defects: 2,
      blockingDefects: 0,
      bySeverity: { critical: 0, high: 0, medium: 1, low: 1 },
    });
    expect(s.captures).toMatchObject({
      total: 3,
      candidate: 2,
      reference: 1,
      iterationsWithCaptures: 1,
      avgSpanMs: 900,
    });
    expect(s.agentRuns.count).toBe(4);
    expect(s.agentRuns.durationMs).toBe(8900);
    expect(s.agentRuns.toolCallsPerEdit).toBe(5);
    expect(s.validation).toMatchObject({
      runs: 2,
      latestOk: true,
      totalChecks: 5,
      checksWithDuration: 4,
      avgCheckDurationMs: 150,
    });
    expect(s.timeBreakdown).toEqual({
      queueAvgMs: 4750,
      stageSumAvgMs: 8500,
      agentDurationAvgMs: 8900,
      orchestrationOverheadAvgMs: 16_100,
      modelMs: null,
      toolMs: null,
    });

    const planStat = s.stageStats.find((st) => st.stage === "plan");
    expect(planStat).toMatchObject({
      runs: 3,
      passed: 3,
      failed: 0,
      totalMs: 4000,
      avgMs: 1333,
    });
    const implStat = s.stageStats.find((st) => st.stage === "implement");
    expect(implStat).toMatchObject({
      runs: 6,
      passed: 3,
      failed: 3,
      totalMs: 15_000,
      avgMs: 2500,
    });
    expect(s.avgStageTimesMs.plan).toBe(1333);
    expect(s.avgStageTimesMs.implement).toBe(2500);
  });

  test("reports failed/timed-out/stagnant runs and telemetry coverage explicitly", () => {
    const dbPath = freshDbPath("failed-coverage");
    const db = openMigrated(dbPath, true);
    try {
      const orgId = insertOrg(db, "acme");
      const itId = insertIteration(db, orgId, "failed", "2026-01-01T00:00:00.000Z", {
        error: "agent failed: boom",
      });
      insertAgentRun(db, {
        iterationId: itId,
        stage: "implement",
        model: "model-a",
        usageJson: JSON.stringify({ input: 100, output: 20, total: 120 }),
        createdAt: "2026-01-01T00:00:01.000Z",
        finishedAt: "2026-01-01T00:00:02.000Z",
        durationMs: 1000,
        status: "ok",
        toolCalls: 2,
        editCalls: 1,
      });
      insertAgentRun(db, {
        iterationId: itId,
        stage: "implement",
        model: "model-a",
        usageJson: JSON.stringify({ input: 50, output: 10, total: 60 }),
        createdAt: "2026-01-01T00:00:03.000Z",
        finishedAt: "2026-01-01T00:00:05.000Z",
        durationMs: 2000,
        status: "failed",
        toolCalls: 4,
        editCalls: 0,
      });
      insertAgentRun(db, {
        iterationId: itId,
        stage: "implement",
        model: "model-b",
        usageJson: "{}",
        createdAt: "2026-01-01T00:00:06.000Z",
        finishedAt: "2026-01-01T00:00:07.500Z",
        durationMs: 1500,
        status: "timeout",
        toolCalls: 1,
        editCalls: 0,
      });
      insertAgentRun(db, {
        iterationId: itId,
        stage: "implement",
        model: "model-b",
        usageJson: "{}",
        createdAt: "2026-01-01T00:00:08.000Z",
        finishedAt: null,
        durationMs: null,
        status: "stagnation",
        toolCalls: 3,
        editCalls: 0,
      });
      insertAgentRun(db, {
        iterationId: itId,
        stage: "plan",
        model: "model-a",
        usageJson: "{}",
        createdAt: "2026-01-01T00:00:09.000Z",
        finishedAt: "2026-01-01T00:00:09.500Z",
        durationMs: 500,
        status: null,
        toolCalls: 1,
        editCalls: 0,
      });
    } finally {
      db.close();
    }

    const report = computeIterationPerf({ dbPath, now: FIXED_NOW });
    const runs = report.iterations[0].agentRuns;
    expect(runs.count).toBe(5);
    expect(runs.byStatus).toEqual({
      failed: 1,
      ok: 1,
      stagnation: 1,
      timeout: 1,
      unknown: 1,
    });
    expect(runs.runsWithDuration).toBe(4);
    expect(runs.runsMissingDuration).toBe(1);
    expect(runs.runsWithUsage).toBe(2);
    expect(runs.runsMissingUsage).toBe(3);
    expect(runs.runsWithToolCalls).toBe(5);
    expect(runs.runsMissingToolCalls).toBe(0);
    expect(runs.runsWithEditCalls).toBe(5);
    expect(runs.runsMissingEditCalls).toBe(0);
    expect(runs.tokens).toEqual({ input: 150, output: 30, total: 180 });
    expect(runs.durationMs).toBe(5000);
    expect(runs.avgDurationMs).toBe(1250);

    expect(runs.failedRuns).toBe(3);
    expect(runs.failedByStatus).toEqual({ failed: 1, stagnation: 1, timeout: 1 });
    expect(runs.failedRunsWithUsage).toBe(1);
    expect(runs.failedDurationMs).toBe(3500);
    expect(runs.failedAvgDurationMs).toBe(1750);
    expect(runs.failedToolCalls).toBe(8);
    expect(runs.failedEditCalls).toBe(0);
    expect(runs.failedTokens).toEqual({ input: 50, output: 10, total: 60 });

    expect(runs.succeededRuns).toBe(1);
    expect(runs.succeededRunsWithUsage).toBe(1);
    expect(runs.succeededDurationMs).toBe(1000);
    expect(runs.succeededAvgDurationMs).toBe(1000);
    expect(runs.succeededToolCalls).toBe(2);
    expect(runs.succeededEditCalls).toBe(1);
    expect(runs.succeededTokens).toEqual({ input: 100, output: 20, total: 120 });
    expect(runs.otherStatusRuns).toBe(1);

    const summaryRuns = report.summary.agentRuns;
    expect(summaryRuns.failedRuns).toBe(3);
    expect(summaryRuns.failedByStatus).toEqual({ failed: 1, stagnation: 1, timeout: 1 });
    expect(summaryRuns.runsWithUsage).toBe(2);
    expect(summaryRuns.runsMissingUsage).toBe(3);
    expect(summaryRuns.failedTokens).toEqual({ input: 50, output: 10, total: 60 });

    const markdown = formatPerfReport(report);
    expect(markdown).toContain(
      "| Agent run outcomes | succeeded 1, failed 3 (failed=1, stagnation=1, timeout=1), other status 1 |"
    );
    expect(markdown).toContain(
      "| Agent telemetry coverage | duration 4/5 (missing 1), usage 2/5 (missing 3), tools 5/5 (missing 0), edits 5/5 (missing 0) |"
    );
    expect(markdown).toContain(
      "| Failed agent run cost/time | 3 run(s): duration 3.50s (avg 1.75s), tools 8, edits 0, tokens 60 total (in 50, out 10) (usage 1/3) |"
    );
    expect(markdown).toContain("failed 3 (failed=1, stagnation=1, timeout=1)");
  });

  test("tolerates older schema without telemetry columns and missing check durations", () => {
    const dbPath = freshDbPath("old-schema");
    const db = openMigrated(dbPath, false);
    try {
      const orgId = insertOrg(db, "legacy");
      const it = insertIteration(db, orgId, "completed", "2026-01-01T00:00:00.000Z");
      insertStage(db, {
        iterationId: it,
        attempt: 0,
        stage: "plan",
        status: "passed",
        startedAt: "2026-01-01T00:00:01.000Z",
        finishedAt: "2026-01-01T00:00:03.000Z",
        artifact: {},
      });
      insertStage(db, {
        iterationId: it,
        attempt: 0,
        stage: "implement",
        status: "passed",
        startedAt: "2026-01-01T00:00:03.000Z",
        finishedAt: "2026-01-01T00:00:05.000Z",
        artifact: { commitSha: "legacy-sha" },
      });
      // Base schema agent_runs row (no duration/tool columns exist).
      db.prepare(
        `INSERT INTO agent_runs (iteration_id, stage, model, attempt, commit_sha, usage_json, created_at)
         VALUES (?, 'implement', 'old-model', 0, 'legacy-sha', '{}', '2026-01-01T00:00:03.000Z')`
      ).run(it);
      insertValidationRun(
        db,
        "legacy-sha",
        true,
        [{ name: "diff-guard", ok: true, output: "ok" }, { name: "build", ok: true, output: "ok" }],
        "2026-01-01T00:00:04.500Z"
      );
    } finally {
      db.close();
    }

    const report = computeIterationPerf({ dbPath, now: FIXED_NOW });
    expect(report.iterations).toHaveLength(1);
    const it = report.iterations[0];
    expect(it.agentRuns.count).toBe(1);
    expect(it.agentRuns.byStage).toEqual({ implement: 1 });
    expect(it.agentRuns.byModel["old-model"]).toEqual({
      runs: 1,
      durationMs: null,
      avgDurationMs: null,
      toolCalls: null,
      editCalls: null,
      firstEditAvgMs: null,
    });
    expect(it.agentRuns.runsWithDuration).toBe(0);
    expect(it.agentRuns.durationMs).toBeNull();
    expect(it.agentRuns.avgDurationMs).toBeNull();
    expect(it.agentRuns.toolCalls).toBeNull();
    expect(it.agentRuns.editCalls).toBeNull();
    expect(it.agentRuns.toolCallsPerEdit).toBeNull();
    expect(it.agentRuns.firstEdit).toBeNull();
    expect(it.agentRuns.tokens).toBeNull();
    expect(it.timeBreakdown).toMatchObject({
      queueMs: 1000,
      totalWallMs: 4000,
      stageSumMs: 4000,
      agentMs: null,
      nonAgentMs: null,
      modelMs: null,
      toolMs: null,
    });
    expect(it.validation).toMatchObject({
      runs: 1,
      totalChecks: 2,
      checksPassed: 2,
      checksWithDuration: 0,
      totalCheckDurationMs: null,
      avgCheckDurationMs: null,
      runDurationMs: null,
    });
    expect(report.summary.agentRuns.durationMs).toBeNull();
    expect(report.summary.validation?.avgCheckDurationMs).toBeNull();
    expect(report.summary.correctionSuccessRate).toBeNull();
  });

  test("running iterations count elapsed time to now and empty/missing tables are tolerated", () => {
    const dbPath = freshDbPath("running");
    const db = openMigrated(dbPath, true);
    let iterationId: number;
    try {
      const orgId = insertOrg(db, "running-org");
      iterationId = insertIteration(db, orgId, "running", "2026-01-01T00:00:00.000Z");
      insertStage(db, {
        iterationId,
        attempt: 0,
        stage: "plan",
        status: "passed",
        startedAt: "2026-01-01T00:00:02.000Z",
        finishedAt: "2026-01-01T00:00:04.000Z",
        artifact: {},
      });
      insertStage(db, {
        iterationId,
        attempt: 0,
        stage: "implement",
        status: "running",
        startedAt: "2026-01-01T00:00:04.000Z",
      });
    } finally {
      db.close();
    }

    const report = computeIterationPerf({ dbPath, now: "2026-01-01T00:00:10.000Z" });
    const it = report.iterations[0];
    expect(it.status).toBe("running");
    expect(it.totalWallMs).toBe(8000); // first stage start 2s -> now 10s
    expect(it.queueMs).toBe(2000);
    expect(it.timeToApprovalMs).toBeNull();
    const impl = it.stages.find((s) => s.stage === "implement");
    expect(impl).toMatchObject({ running: 1, passed: 0, failed: 0, totalMs: 6000, avgMs: 6000 });

    // Filtering to one iteration.
    const only = computeIterationPerf({ dbPath, now: "2026-01-01T00:00:10.000Z", iterationId });
    expect(only.iterations.map((i) => i.id)).toEqual([iterationId]);
    expect(only.summary.iterationCount).toBe(1);

    // Empty SQLite database (no schema at all) is empty, not a crash.
    const emptyPath = freshDbPath("empty");
    const emptyDb = new Database(emptyPath);
    emptyDb.close();
    const empty = computeIterationPerf({ dbPath: emptyPath, now: FIXED_NOW });
    expect(empty.iterations).toEqual([]);
    expect(empty.summary.iterationCount).toBe(0);
    expect(empty.summary.correctionSuccessRate).toBeNull();

    // Missing optional tables: drop agent/validation/capture/stage tables.
    const partialPath = freshDbPath("partial");
    const partialDb = new Database(partialPath);
    partialDb.exec(`
      CREATE TABLE organizations (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL);
      CREATE TABLE customization_iterations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        organization_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      INSERT INTO organizations (slug) VALUES ('partial');
      INSERT INTO customization_iterations (organization_id, status, created_at) VALUES (1, 'queued', '2026-01-01T00:00:00.000Z');
    `);
    partialDb.close();
    const partial = computeIterationPerf({ dbPath: partialPath, now: "2026-01-01T00:00:05.000Z" });
    expect(partial.iterations).toHaveLength(1);
    expect(partial.iterations[0].slug).toBe("partial");
    expect(partial.iterations[0].stages).toEqual([]);
    expect(partial.iterations[0].totalWallMs).toBeNull();
    expect(partial.iterations[0].queueMs).toBe(5000);
    expect(partial.iterations[0].captures).toBeNull();

    expect(() => computeIterationPerf({ dbPath: join(TMP_ROOT, "missing.db") })).toThrow(/database not found/);
  });

  test("recovered and stale stage rows on non-running iterations are not counted as actively running", () => {
    const dbPath = freshDbPath("recovered-stages");
    const db = openMigrated(dbPath, true);
    try {
      const orgId = insertOrg(db, "recovered-org");
      // Recovered iteration: its open stage was closed with a terminal failed row.
      const recovered = insertIteration(db, orgId, "paused", "2026-01-01T00:00:00.000Z", {
        error: "builder restart: paused on boot",
      });
      insertStage(db, {
        iterationId: recovered,
        attempt: 0,
        stage: "implement",
        status: "failed",
        startedAt: "2026-01-01T00:00:02.000Z",
        finishedAt: "2026-01-01T00:00:05.000Z",
        error: "agent interrupted; builder restart: stage closed on boot",
        artifact: { commitSha: "abc" },
      });
      // Legacy stale row: still marked running while its iteration is paused.
      const legacy = insertIteration(db, orgId, "paused", "2026-01-01T00:00:00.000Z");
      insertStage(db, {
        iterationId: legacy,
        attempt: 0,
        stage: "implement",
        status: "running",
        startedAt: "2026-01-01T00:00:02.000Z",
      });
    } finally {
      db.close();
    }

    const report = computeIterationPerf({ dbPath, now: "2026-01-01T00:00:10.000Z" });
    const recovered = report.iterations.find((i) => i.id === 1)!;
    expect(recovered.failedStages).toBe(1);
    const recoveredImpl = recovered.stages.find((s) => s.stage === "implement")!;
    expect(recoveredImpl).toMatchObject({
      running: 0,
      failed: 1,
      other: 0,
      totalMs: 3000,
      failedMs: 3000,
    });
    expect(recovered.totalWallMs).toBe(3000);
    expect(recovered.timeBreakdown.stageSumMs).toBe(3000);

    const legacy = report.iterations.find((i) => i.id === 2)!;
    const legacyImpl = legacy.stages.find((s) => s.stage === "implement")!;
    expect(legacyImpl).toMatchObject({ running: 0, failed: 0, other: 1, totalMs: null });
    expect(report.summary.stageStats.find((s) => s.stage === "implement")?.running).toBe(0);
  });

  test("formatPerfReport renders markdown tables and explicit null metrics", () => {
    const dbPath = freshDbPath("format");
    seedFullFixture(dbPath);
    const report = computeIterationPerf({ dbPath, now: FIXED_NOW });
    const markdown = formatPerfReport(report);
    expect(markdown).toContain("# Iteration Performance Report");
    expect(markdown).toContain("## Summary");
    expect(markdown).toContain("## Latency SLOs");
    expect(markdown).toContain("| activePipeline |");
    expect(markdown).toContain("## Stage timings");
    expect(markdown).toContain("## Validation checks");
    expect(markdown).toContain("## Iterations");
    expect(markdown).toContain("| implement | 6 | 3 | 3 |");
    expect(markdown).toContain("Correction success rate | 50.00% (1/2)");
    expect(markdown).toContain("#### Iteration 1 — acme (completed)");
    expect(markdown).toContain("model null; tool null");
    expect(markdown).toContain("Agent runs: 0 run(s), duration null");
    expect(markdown).toContain("Validation: null");

    const one = computeIterationPerf({ dbPath, now: FIXED_NOW, iterationId: 2 });
    const single = formatPerfReport(one);
    expect(single).toContain("#### Iteration 2 — acme (failed)");
    expect(single).not.toContain("#### Iteration 1");
  });
});
