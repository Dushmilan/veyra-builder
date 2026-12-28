import { getDb, runMigrations } from "../db";
import { canonicalJson, sha256Hex } from "../learning/util";
import type { VerificationReport } from "./contracts";

export interface VerificationRunRow {
  run_id: string;
  organization_id: number | null;
  version_id: number | null;
  iteration_id: number | null;
  mode: "off" | "report" | "gate";
  candidate_revision: string;
  base_commit: string | null;
  domain_bundle_digest: string;
  app_spec_digest: string;
  scenario_suite_digest: string;
  dataset_identity: string;
  oracle_version: string;
  evaluator_version: string;
  scenario_id: string;
  scenario_version: string;
  scenario_digest: string;
  outcome: "passed" | "failed" | "inconclusive";
  hard_failure: number;
  evidence_complete: number;
  seal_valid: number;
  evidence_manifest_digest: string | null;
  report_sha256: string;
  report_json: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  created_at: string;
}

export function verificationReportSha256(report: VerificationReport): string {
  return sha256Hex(canonicalJson(report));
}

/**
 * Persist an immutable verification report. The canonical report bytes are
 * hash-recorded in the same row so later database tampering is detectable.
 */
export function saveVerificationReport(
  report: VerificationReport,
  context: {
    organizationId?: number | null;
    versionId?: number | null;
    iterationId?: number | null;
    mode?: "report" | "gate";
  } = {}
): VerificationRunRow {
  runMigrations();
  const json = canonicalJson(report);
  const sha = sha256Hex(json);
  const db = getDb();
  const existing = db
    .prepare("SELECT * FROM application_verification_runs WHERE run_id = ?")
    .get(report.runId) as VerificationRunRow | undefined;
  if (existing) {
    if (existing.report_sha256 !== sha || existing.report_json !== json) {
      throw new Error(`verification run ${report.runId} already exists with different report content`);
    }
    return existing;
  }
  db.prepare(
    `INSERT INTO application_verification_runs
      (run_id, organization_id, version_id, iteration_id, mode,
       candidate_revision, base_commit, domain_bundle_digest, app_spec_digest,
       scenario_suite_digest, dataset_identity, oracle_version, evaluator_version,
       scenario_id, scenario_version, scenario_digest, outcome, hard_failure,
       evidence_complete, seal_valid, evidence_manifest_digest, report_sha256,
       report_json, started_at, finished_at, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    report.runId,
    context.organizationId ?? null,
    context.versionId ?? null,
    context.iterationId ?? null,
    context.mode ?? "report",
    report.binding.candidateRevision,
    report.binding.baseCommit,
    report.binding.domainBundleDigest,
    report.binding.appSpecDigest,
    report.binding.scenarioSuiteDigest,
    report.binding.datasetIdentity,
    report.binding.oracleVersion,
    report.binding.evaluatorVersion,
    report.scenarioId,
    report.scenarioVersion,
    report.scenarioDigest,
    report.outcome,
    report.hardFailure ? 1 : 0,
    report.evidenceComplete ? 1 : 0,
    report.sealValid ? 1 : 0,
    report.evidenceManifestDigest,
    sha,
    json,
    report.startedAt,
    report.finishedAt,
    report.durationMs
  );
  return getVerificationRun(report.runId)!;
}

export function getVerificationRun(runId: string): VerificationRunRow | null {
  runMigrations();
  return (
    (getDb().prepare("SELECT * FROM application_verification_runs WHERE run_id = ?").get(runId) as
      | VerificationRunRow
      | undefined) ?? null
  );
}

export function verificationReportFromRow(row: VerificationRunRow): {
  report: VerificationReport | null;
  intact: boolean;
} {
  const intact = sha256Hex(row.report_json) === row.report_sha256;
  if (!intact) return { report: null, intact: false };
  const report = JSON.parse(row.report_json) as VerificationReport;
  return { report, intact: canonicalJson(report) === row.report_json };
}

export function latestVerificationRunsForVersion(versionId: number, limit = 20): VerificationRunRow[] {
  runMigrations();
  return getDb()
    .prepare(
      `SELECT * FROM application_verification_runs
        WHERE version_id = ?
        ORDER BY finished_at DESC, run_id DESC
        LIMIT ?`
    )
    .all(versionId, Math.max(1, Math.min(limit, 200))) as VerificationRunRow[];
} 
