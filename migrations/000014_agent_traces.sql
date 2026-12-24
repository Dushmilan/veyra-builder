-- Agent execution traces for the discovery pipeline (observability Phase 1-2).
-- Forward-only; runMigrations' ledger applies each file once.
--
-- pipeline_traces: one row per logical agent workflow (discovery trace spans
-- the initial discovery turn plus every fidelity audit/repair turn).
-- agent_executions: one row per model turn; links to the existing agent_runs
-- ledger row when the turn ran through worker/agent.ts. Raw prompt/response
-- blobs live under data/traces/<trace_id>/ and are referenced by *_artifact
-- relative paths; hashes/byte counts are always stored here even when the blob
-- is truncated or blob persistence is disabled.
-- tool_calls: tool invocations observed on the agent turn's JSONL stream.
-- fidelity_findings: issues reported by one audit execution (issue ids reset
-- per report, so uniqueness is scoped to the execution).
-- repair_applications: one row per repair turn with before/after blueprint
-- hashes, deterministic structural diff and repair authorization outcome.

CREATE TABLE IF NOT EXISTS pipeline_traces (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  organization_id INTEGER REFERENCES organizations(id),
  status TEXT NOT NULL DEFAULT 'running',
  prompt_version TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  error TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_pipeline_traces_kind ON pipeline_traces(kind, started_at);

CREATE TABLE IF NOT EXISTS agent_executions (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL REFERENCES pipeline_traces(id) ON DELETE CASCADE,
  parent_execution_id TEXT REFERENCES agent_executions(id) ON DELETE CASCADE,
  agent_run_id INTEGER REFERENCES agent_runs(id) ON DELETE SET NULL,
  stage TEXT NOT NULL,
  turn INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  prompt_template TEXT,
  prompt_template_version TEXT,
  prompt_sha256 TEXT,
  prompt_bytes INTEGER,
  prompt_artifact TEXT,
  prompt_truncated INTEGER NOT NULL DEFAULT 0,
  raw_response_sha256 TEXT,
  raw_response_bytes INTEGER,
  raw_response_artifact TEXT,
  raw_response_truncated INTEGER NOT NULL DEFAULT 0,
  parsed_sha256 TEXT,
  normalized_sha256 TEXT,
  validated_sha256 TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  edit_call_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  error TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_agent_executions_trace ON agent_executions(trace_id, started_at);

CREATE INDEX IF NOT EXISTS idx_agent_executions_agent_run ON agent_executions(agent_run_id);

CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id TEXT NOT NULL REFERENCES agent_executions(id) ON DELETE CASCADE,
  tool_call_id TEXT,
  name TEXT NOT NULL,
  is_edit INTEGER NOT NULL DEFAULT 0,
  sequence INTEGER NOT NULL,
  observed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tool_calls_execution ON tool_calls(execution_id, sequence);

CREATE TABLE IF NOT EXISTS fidelity_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id TEXT NOT NULL REFERENCES pipeline_traces(id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL REFERENCES agent_executions(id) ON DELETE CASCADE,
  audit_turn INTEGER NOT NULL DEFAULT 0,
  issue_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  description TEXT NOT NULL,
  brief_evidence TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  verdict TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(execution_id, issue_id)
);

CREATE INDEX IF NOT EXISTS idx_fidelity_findings_trace ON fidelity_findings(trace_id, execution_id);

CREATE TABLE IF NOT EXISTS repair_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id TEXT NOT NULL REFERENCES pipeline_traces(id) ON DELETE CASCADE,
  audit_execution_id TEXT REFERENCES agent_executions(id) ON DELETE SET NULL,
  repair_execution_id TEXT REFERENCES agent_executions(id) ON DELETE SET NULL,
  repair_turn INTEGER NOT NULL,
  finding_ids_json TEXT NOT NULL DEFAULT '[]',
  before_sha256 TEXT NOT NULL,
  after_sha256 TEXT NOT NULL,
  diff_json TEXT NOT NULL DEFAULT '{}',
  auth_status TEXT NOT NULL,
  auth_details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_repair_applications_trace ON repair_applications(trace_id, repair_turn);
