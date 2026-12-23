-- Workstream B: bridge approved change specs into pipeline iterations.
--
-- Links an iteration to the approved specs it implements. A spec-backed
-- iteration is a change iteration (kind `iteration`) even with zero feedback
-- items, and a spec bridges only once: the bridge query picks approved specs
-- with no link row. Failed clarification runs unlink their specs so they can
-- bridge again after the customer answers.

CREATE TABLE IF NOT EXISTS iteration_specs (
  iteration_id INTEGER NOT NULL REFERENCES customization_iterations(id),
  spec_id INTEGER NOT NULL REFERENCES change_specs(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (iteration_id, spec_id)
);

CREATE INDEX IF NOT EXISTS idx_iteration_specs_spec
  ON iteration_specs(spec_id);
