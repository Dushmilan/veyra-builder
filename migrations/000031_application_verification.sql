-- Application verification and business-simulation evidence (forward-only).
-- Reports bind to exact candidate/domain/app-spec/scenario-suite/dataset inputs.

CREATE TABLE IF NOT EXISTS application_verification_runs (
  run_id TEXT PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  version_id INTEGER REFERENCES preview_versions(id) ON DELETE SET NULL,
  iteration_id INTEGER,
  mode TEXT NOT NULL DEFAULT 'report',
  candidate_revision TEXT NOT NULL,
  base_commit TEXT,
  domain_bundle_digest TEXT NOT NULL,
  app_spec_digest TEXT NOT NULL,
  scenario_suite_digest TEXT NOT NULL,
  dataset_identity TEXT NOT NULL,
  oracle_version TEXT NOT NULL,
  evaluator_version TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  scenario_version TEXT NOT NULL,
  scenario_digest TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed', 'inconclusive')),
  hard_failure INTEGER NOT NULL DEFAULT 0,
  evidence_complete INTEGER NOT NULL DEFAULT 0,
  seal_valid INTEGER NOT NULL DEFAULT 0,
  evidence_manifest_digest TEXT,
  report_sha256 TEXT NOT NULL,
  report_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_application_verification_version
  ON application_verification_runs(version_id, finished_at);

CREATE INDEX IF NOT EXISTS idx_application_verification_org
  ON application_verification_runs(organization_id, finished_at);

CREATE INDEX IF NOT EXISTS idx_application_verification_scenario
  ON application_verification_runs(scenario_id, finished_at);
