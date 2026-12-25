-- Independent application evaluation evidence (Veyra harness Phase 4).
-- Forward-only.

CREATE TABLE IF NOT EXISTS app_evaluations (
  id TEXT PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  version_id INTEGER REFERENCES preview_versions(id) ON DELETE SET NULL,
  iteration_id INTEGER,
  experience_id TEXT REFERENCES experience_runs(id) ON DELETE SET NULL,
  plan_id TEXT NOT NULL,
  plan_sha256 TEXT NOT NULL,
  evaluator_version TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  report_artifact_sha256 TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_app_evaluations_version
  ON app_evaluations(version_id, started_at);

CREATE INDEX IF NOT EXISTS idx_app_evaluations_org
  ON app_evaluations(organization_id, started_at);
