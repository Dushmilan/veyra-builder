import { randomUUID } from "node:crypto";
import { getDb, runMigrations } from "../db";
import { putArtifact } from "./artifacts";
import { canonicalJson } from "./util";
import { storeExperienceArtifact } from "./experience";
import type { AppEvaluationReport } from "../app-evaluator";

export interface AppEvaluationRow {
  id: string;
  organization_id: number | null;
  version_id: number | null;
  iteration_id: number | null;
  experience_id: string | null;
  plan_id: string;
  plan_sha256: string;
  evaluator_version: string;
  ok: number;
  report_artifact_sha256: string | null;
  failure_count: number;
  started_at: string;
  finished_at: string;
  duration_ms: number;
}

/** Persist application evaluation evidence linked to execution and version. */
export function recordAppEvaluation(
  report: AppEvaluationReport,
  opts: { organizationId?: number | null; experienceId?: string | null } = {}
): AppEvaluationRow {
  runMigrations();
  const id = `ape_${randomUUID().replace(/-/g, "")}`;
  const json = canonicalJson(report);
  let artifactSha: string | null = null;
  try {
    if (opts.experienceId) {
      const stored = storeExperienceArtifact({
        experienceId: opts.experienceId,
        organizationId: opts.organizationId ?? null,
        kind: "app_evaluation_report",
        mime: "application/json",
        content: json,
        redact: false,
      });
      artifactSha = stored?.sha256 ?? null;
    } else {
      artifactSha = putArtifact(json, { redact: false }).sha256;
    }
  } catch {
    artifactSha = null;
  }
  getDb()
    .prepare(
      `INSERT INTO app_evaluations
        (id, organization_id, version_id, iteration_id, experience_id, plan_id, plan_sha256,
         evaluator_version, ok, report_artifact_sha256, failure_count, started_at, finished_at, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      opts.organizationId ?? null,
      report.versionId ?? null,
      report.iterationId ?? null,
      opts.experienceId ?? report.experienceId ?? null,
      report.planId,
      report.planSha256,
      report.evaluatorVersion,
      report.ok ? 1 : 0,
      artifactSha,
      report.failures.length,
      report.startedAt,
      report.finishedAt,
      report.durationMs
    );
  return getAppEvaluation(id)!;
}

export function getAppEvaluation(id: string): AppEvaluationRow | null {
  runMigrations();
  return (getDb().prepare("SELECT * FROM app_evaluations WHERE id = ?").get(id) as AppEvaluationRow | undefined) ?? null;
}

export function listAppEvaluations(query: { organizationId?: number; versionId?: number; limit?: number } = {}): AppEvaluationRow[] {
  runMigrations();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (query.organizationId !== undefined) {
    clauses.push("organization_id = ?");
    params.push(query.organizationId);
  }
  if (query.versionId !== undefined) {
    clauses.push("version_id = ?");
    params.push(query.versionId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(query.limit ?? 100, 500));
  return getDb()
    .prepare(`SELECT * FROM app_evaluations ${where} ORDER BY started_at DESC, id DESC LIMIT ?`)
    .all(...params, limit) as AppEvaluationRow[];
}
