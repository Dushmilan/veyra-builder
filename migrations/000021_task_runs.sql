-- Per-task implement attempts plus JSON task artifacts (P1).
-- Forward-only; runMigrations' ledger applies each file once.
--
-- Each row is one task turn inside an implement stage attempt. Tool-call and
-- observed filesystem mutation telemetry are stored separately so edit-tool
-- events stay distinguishable from actual mutations.

CREATE TABLE IF NOT EXISTS iteration_task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  iteration_id INTEGER NOT NULL REFERENCES customization_iterations(id) ON DELETE CASCADE,
  stage_id INTEGER REFERENCES iteration_stages(id) ON DELETE SET NULL,
  attempt INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  task_index INTEGER NOT NULL,
  task_count INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  commit_sha TEXT,
  context_chars INTEGER,
  prompt_chars INTEGER,
  duration_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  tool_calls INTEGER,
  edit_tool_calls INTEGER,
  effective_edit_calls INTEGER,
  mutation_events INTEGER,
  mutation_paths_json TEXT,
  artifact_path TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_iteration_task_runs_attempt
  ON iteration_task_runs(iteration_id, attempt, task_index);

CREATE INDEX IF NOT EXISTS idx_iteration_task_runs_stage
  ON iteration_task_runs(stage_id);
