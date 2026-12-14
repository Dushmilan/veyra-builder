-- Supervisor-controlled multi-agent pipeline persistence (spec §Persistence).
-- Forward-only; follows the 000004 pattern (plain ADD COLUMN statements —
-- SQLite has no ADD COLUMN IF NOT EXISTS, and runMigrations' ledger in
-- lib/db.ts guarantees each file applies exactly once).
--
-- iteration_stages: one write-ahead row per stage attempt; resume = first
-- stage not `passed` in the current attempt (see lib/pipeline-state.ts).
-- customization_iterations gains the pipeline phase/attempt plus the
-- planner contract and review report slot and the paused/escalated
-- statuses (status machine enforced in lib/pipeline-state.ts, no CHECK —
-- same convention as feedback_items.status).
-- preview_versions gains a lifecycle state (candidate|active|superseded|
-- discarded) and the per-version review token that gates candidate
-- routing. state defaults to 'active' so existing rows keep their meaning;
-- rows that were already inactive at migration time have no state history
-- and are backfilled to 'superseded' below.
-- review_captures stores the candidate/reference screenshot sets the
-- review stage judges.
-- agent_runs gains stage/model/attempt attribution per pipeline turn.

CREATE TABLE IF NOT EXISTS iteration_stages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  iteration_id INTEGER NOT NULL REFERENCES customization_iterations(id),
  attempt INTEGER NOT NULL DEFAULT 0,
  stage TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  run_id INTEGER REFERENCES agent_runs(id),
  artifact_json TEXT,
  error TEXT,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_iteration_stages_iteration_attempt
  ON iteration_stages(iteration_id, attempt);

CREATE INDEX IF NOT EXISTS idx_iteration_stages_iteration_status
  ON iteration_stages(iteration_id, status);

ALTER TABLE customization_iterations ADD COLUMN phase TEXT;

ALTER TABLE customization_iterations ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;

ALTER TABLE customization_iterations ADD COLUMN planner_spec_json TEXT;

ALTER TABLE customization_iterations ADD COLUMN review_json TEXT;

ALTER TABLE preview_versions ADD COLUMN state TEXT NOT NULL DEFAULT 'active';

ALTER TABLE preview_versions ADD COLUMN review_token TEXT;

-- Backfill: pre-existing inactive versions were superseded by the active
-- flip; the currently active row keeps the 'active' default.
UPDATE preview_versions SET state = 'superseded' WHERE is_active = 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_preview_versions_review_token
  ON preview_versions(review_token) WHERE review_token IS NOT NULL;

CREATE TABLE IF NOT EXISTS review_captures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id INTEGER NOT NULL REFERENCES preview_versions(id),
  attempt INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'candidate',
  page_key TEXT NOT NULL,
  viewport_json TEXT,
  path TEXT NOT NULL,
  sha256 TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_review_captures_version_attempt
  ON review_captures(version_id, attempt);

CREATE INDEX IF NOT EXISTS idx_review_captures_version_kind
  ON review_captures(version_id, kind);

ALTER TABLE agent_runs ADD COLUMN stage TEXT;

ALTER TABLE agent_runs ADD COLUMN model TEXT;

ALTER TABLE agent_runs ADD COLUMN attempt INTEGER;
