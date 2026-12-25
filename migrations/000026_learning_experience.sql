-- Persistent agent experience store (Veyra learning system, Phase 1).
-- Forward-only; runMigrations' ledger applies each file once.
--
-- experience_runs: normalized execution record for one agent/role turn.
--   Raw counters/usage remain in agent_runs; experience_runs links to it and
--   adds role/agent/strategy attribution, failure classification and durable
--   correlation IDs. Missing values stay NULL (never fabricated as zero).
-- experience_events: append-only structured events for an execution.
-- experience_artifacts: content-addressed artifact references. The bytes live
--   under data/learning/artifacts/<sha256>; hashes are verified on read.

CREATE TABLE IF NOT EXISTS experience_runs (
  id TEXT PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  slug TEXT,
  iteration_id INTEGER,
  stage TEXT NOT NULL,
  role TEXT NOT NULL,
  agent TEXT NOT NULL,
  task_type TEXT,
  strategy_version TEXT,
  model TEXT,
  provider TEXT,
  objective TEXT,
  input_refs_json TEXT NOT NULL DEFAULT '[]',
  knowledge_refs_json TEXT NOT NULL DEFAULT '[]',
  agent_run_id INTEGER REFERENCES agent_runs(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'running',
  outcome TEXT,
  failure_class TEXT,
  failure_code TEXT,
  error_message TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  tool_calls INTEGER,
  edit_calls INTEGER,
  mutation_events INTEGER,
  first_edit_ms INTEGER,
  first_mutation_ms INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_experience_runs_org_started
  ON experience_runs(organization_id, started_at);

CREATE INDEX IF NOT EXISTS idx_experience_runs_agent_status
  ON experience_runs(agent, status);

CREATE INDEX IF NOT EXISTS idx_experience_runs_role_type
  ON experience_runs(role, task_type);

CREATE INDEX IF NOT EXISTS idx_experience_runs_failure
  ON experience_runs(failure_class, failure_code);

CREATE INDEX IF NOT EXISTS idx_experience_runs_iteration
  ON experience_runs(iteration_id);

CREATE TABLE IF NOT EXISTS experience_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  experience_id TEXT NOT NULL REFERENCES experience_runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  payload_sha256 TEXT,
  observed_at TEXT NOT NULL,
  UNIQUE(experience_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_experience_events_kind
  ON experience_events(kind, observed_at);

CREATE TABLE IF NOT EXISTS experience_artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  experience_id TEXT REFERENCES experience_runs(id) ON DELETE SET NULL,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  path TEXT NOT NULL,
  mime TEXT,
  kind TEXT NOT NULL DEFAULT 'artifact',
  redacted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(sha256, kind)
);

CREATE INDEX IF NOT EXISTS idx_experience_artifacts_experience
  ON experience_artifacts(experience_id);

-- Finished execution records are immutable evidence.
CREATE TRIGGER IF NOT EXISTS experience_runs_immutable_update
BEFORE UPDATE ON experience_runs
WHEN OLD.finished_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'experience_runs: finished records are immutable');
END;

CREATE TRIGGER IF NOT EXISTS experience_runs_no_delete
BEFORE DELETE ON experience_runs
BEGIN
  SELECT RAISE(ABORT, 'experience_runs: historical evidence cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS experience_events_no_update
BEFORE UPDATE ON experience_events
BEGIN
  SELECT RAISE(ABORT, 'experience_events: append-only');
END;

CREATE TRIGGER IF NOT EXISTS experience_events_no_delete
BEFORE DELETE ON experience_events
BEGIN
  SELECT RAISE(ABORT, 'experience_events: append-only');
END;
