-- Explicit generation execution lineage.
-- Forward-only; runMigrations' ledger applies each file once.
--
-- generation_cycles gives every attempt loop a stable identity (including
-- fresh cycles created by retryEscalated where attempt resets to 0).
-- iteration_stages gains a globally unique execution_id, cycle_id and trigger
-- fields; stage_execution_edges records causal relationships explicitly
-- (retry after failure, follows, fresh cycle after escalation, override) so
-- history never depends on timestamp ordering.

CREATE TABLE IF NOT EXISTS generation_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_id TEXT NOT NULL UNIQUE,
  iteration_id INTEGER NOT NULL REFERENCES customization_iterations(id) ON DELETE CASCADE,
  cycle_number INTEGER NOT NULL,
  trigger_kind TEXT NOT NULL DEFAULT 'initial',
  trigger_from_execution_id TEXT,
  spec_revision_id INTEGER,
  status TEXT NOT NULL DEFAULT 'running',
  reason TEXT,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  finished_at TEXT,
  UNIQUE(iteration_id, cycle_number)
);

CREATE INDEX IF NOT EXISTS idx_generation_cycles_iteration
  ON generation_cycles(iteration_id, cycle_number);

ALTER TABLE customization_iterations ADD COLUMN current_cycle_id INTEGER REFERENCES generation_cycles(id);

ALTER TABLE iteration_stages ADD COLUMN execution_id TEXT;

ALTER TABLE iteration_stages ADD COLUMN cycle_id INTEGER REFERENCES generation_cycles(id);

ALTER TABLE iteration_stages ADD COLUMN trigger_execution_id TEXT;

ALTER TABLE iteration_stages ADD COLUMN trigger_kind TEXT;

ALTER TABLE iteration_stages ADD COLUMN validation_run_id INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS idx_iteration_stages_execution_id
  ON iteration_stages(execution_id) WHERE execution_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_iteration_stages_cycle
  ON iteration_stages(cycle_id, attempt, stage);

CREATE TABLE IF NOT EXISTS stage_execution_edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_stage_id INTEGER REFERENCES iteration_stages(id) ON DELETE CASCADE,
  to_stage_id INTEGER REFERENCES iteration_stages(id) ON DELETE CASCADE,
  from_execution_id TEXT,
  to_execution_id TEXT,
  relation TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(from_execution_id, to_execution_id, relation)
);

CREATE INDEX IF NOT EXISTS idx_stage_execution_edges_from
  ON stage_execution_edges(from_execution_id);

CREATE INDEX IF NOT EXISTS idx_stage_execution_edges_to
  ON stage_execution_edges(to_execution_id);
