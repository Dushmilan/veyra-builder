-- Veyra Builder initial schema (better-sqlite3).
-- Forward-only migration. Guards:
--   1. one active version per environment (partial unique index)
--   2. single-flight one running iteration per org (partial unique index)
--   3. append-only session_token_ledger (trigger rejects UPDATE/DELETE)
--   4. feedback preview_version_id immutable (trigger rejects reassignment)

PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS organizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS customization_projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  business_profile_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS customization_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES customization_projects(id),
  status TEXT NOT NULL DEFAULT 'open',
  token_budget INTEGER NOT NULL DEFAULT 0,
  tokens_reserved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS session_token_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES customization_sessions(id),
  kind TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TRIGGER IF NOT EXISTS trg_session_token_ledger_no_update
BEFORE UPDATE ON session_token_ledger
BEGIN
  SELECT RAISE(ABORT, 'session_token_ledger is append-only: UPDATE rejected');
END;

CREATE TRIGGER IF NOT EXISTS trg_session_token_ledger_no_delete
BEFORE DELETE ON session_token_ledger
BEGIN
  SELECT RAISE(ABORT, 'session_token_ledger is append-only: DELETE rejected');
END;

CREATE TABLE IF NOT EXISTS preview_environments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  kind TEXT NOT NULL,
  host TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS preview_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  environment_id INTEGER NOT NULL REFERENCES preview_environments(id),
  commit_sha TEXT NOT NULL,
  artifact_digest TEXT,
  is_active INTEGER NOT NULL DEFAULT 0,
  validation_result TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Guard: one active version per environment.
CREATE UNIQUE INDEX IF NOT EXISTS idx_preview_versions_one_active
  ON preview_versions(environment_id) WHERE is_active = 1;

CREATE TABLE IF NOT EXISTS preview_data_environments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  db_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'provisioned',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS feedback_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  preview_version_id INTEGER NOT NULL REFERENCES preview_versions(id),
  page TEXT NOT NULL DEFAULT '/',
  target TEXT,
  bbox_json TEXT,
  viewport_json TEXT,
  message TEXT NOT NULL DEFAULT '',
  category TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Guard: feedback stays pinned to its original preview version.
CREATE TRIGGER IF NOT EXISTS trg_feedback_items_version_immutable
BEFORE UPDATE OF preview_version_id ON feedback_items
WHEN OLD.preview_version_id IS NOT NEW.preview_version_id
BEGIN
  SELECT RAISE(ABORT, 'feedback_items.preview_version_id is immutable');
END;

CREATE TABLE IF NOT EXISTS feedback_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id INTEGER NOT NULL REFERENCES feedback_items(id),
  path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'screenshot',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS customization_iterations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Guard: single-flight — one running iteration per org.
CREATE UNIQUE INDEX IF NOT EXISTS idx_iterations_single_flight
  ON customization_iterations(organization_id) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS iteration_feedback (
  iteration_id INTEGER NOT NULL REFERENCES customization_iterations(id),
  feedback_id INTEGER NOT NULL REFERENCES feedback_items(id),
  PRIMARY KEY (iteration_id, feedback_id)
);

CREATE TABLE IF NOT EXISTS iteration_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  iteration_id INTEGER NOT NULL REFERENCES customization_iterations(id),
  path TEXT NOT NULL,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS customer_approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  version_id INTEGER NOT NULL REFERENCES preview_versions(id),
  status TEXT NOT NULL DEFAULT 'pending',
  valid INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS production_releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  version_id INTEGER NOT NULL REFERENCES preview_versions(id),
  status TEXT NOT NULL DEFAULT 'pending',
  snapshot_path TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER REFERENCES customization_sessions(id),
  iteration_id INTEGER REFERENCES customization_iterations(id),
  commit_sha TEXT,
  usage_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS validation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  commit_sha TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  checks_json TEXT NOT NULL DEFAULT '[]',
  build_log TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  claimed_at TEXT
);
