-- Filesystem-truth mutation telemetry + generalized fidelity findings.
-- Forward-only; runMigrations' ledger applies each file once.

ALTER TABLE tool_calls ADD COLUMN has_mutation INTEGER NOT NULL DEFAULT 0;

ALTER TABLE tool_calls ADD COLUMN mutation_paths_json TEXT;

ALTER TABLE agent_runs ADD COLUMN mutation_events INTEGER;

ALTER TABLE agent_runs ADD COLUMN first_mutation_ms INTEGER;

ALTER TABLE agent_runs ADD COLUMN mutation_paths_json TEXT;

ALTER TABLE agent_executions ADD COLUMN mutation_events INTEGER;

ALTER TABLE agent_executions ADD COLUMN mutation_paths_json TEXT;

ALTER TABLE fidelity_findings ADD COLUMN assumption_class TEXT;

ALTER TABLE fidelity_findings ADD COLUMN provenance_origin TEXT;
