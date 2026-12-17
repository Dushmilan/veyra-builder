-- Live pipeline progress diagnostics (issue #5).
--
-- agent_runs gains the turn's resolved wall-clock timeout budget and the
-- last observed agent stream/event timestamp so operators can see "what is
-- happening?" from the API/UI while a turn is still running (and after a
-- pause/restart). Both columns are nullable: older rows keep working and
-- simply report unknown timing rather than a fabricated value.
-- Forward-only; follows the 000004/000009/000010 pattern (plain ADD COLUMN
-- statements — the migration ledger in lib/db.ts applies each file once).

ALTER TABLE agent_runs ADD COLUMN last_activity_at TEXT;

ALTER TABLE agent_runs ADD COLUMN timeout_ms INTEGER;

CREATE INDEX IF NOT EXISTS idx_agent_runs_iteration ON agent_runs(iteration_id);
