-- Agent run telemetry (P1 guardrails): finish time, duration, outcome and
-- tool/edit activity per agent_runs row. Forward-only; follows the 000004/
-- 000009 pattern (plain ADD COLUMN statements — SQLite has no ADD COLUMN IF
-- NOT EXISTS, and runMigrations' ledger in lib/db.ts guarantees each file
-- applies exactly once). created_at remains the run start timestamp.
--
-- status values written by worker/agent.ts:
--   running | success | failed | timeout | stagnation
-- first_edit_ms is elapsed milliseconds from run start to the first edit/
-- write/patch tool event (NULL when no edit tool was seen).

ALTER TABLE agent_runs ADD COLUMN finished_at TEXT;

ALTER TABLE agent_runs ADD COLUMN duration_ms INTEGER;

ALTER TABLE agent_runs ADD COLUMN status TEXT;

ALTER TABLE agent_runs ADD COLUMN tool_calls INTEGER;

ALTER TABLE agent_runs ADD COLUMN edit_calls INTEGER;

ALTER TABLE agent_runs ADD COLUMN first_edit_ms INTEGER;

ALTER TABLE agent_runs ADD COLUMN error TEXT;
