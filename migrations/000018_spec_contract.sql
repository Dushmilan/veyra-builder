-- App Spec provenance / uncertainty ledger.
-- Forward-only; runMigrations' ledger applies each file once.
--
-- Every consequential configuration value in a discovery blueprint is
-- recorded in spec_decisions with its origin. Missing provenance from the
-- model is materialized as a blocking unresolved decision; generation checks
-- spec_decisions for unresolved rows before starting. Legacy revisions keep
-- NULL provenance_json / no rows and are treated as legacy_unverified.

ALTER TABLE customization_brief_revisions ADD COLUMN contract_version INTEGER;

ALTER TABLE customization_brief_revisions ADD COLUMN provenance_json TEXT;

CREATE TABLE IF NOT EXISTS spec_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  revision_id INTEGER NOT NULL REFERENCES customization_brief_revisions(id) ON DELETE CASCADE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  path TEXT NOT NULL,
  origin TEXT NOT NULL,
  assumption_class TEXT NOT NULL,
  evidence TEXT,
  question TEXT,
  blocking INTEGER NOT NULL DEFAULT 0,
  decision_id TEXT,
  resolved_by TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(revision_id, path)
);

CREATE INDEX IF NOT EXISTS idx_spec_decisions_org_blocking
  ON spec_decisions(organization_id, blocking);

CREATE INDEX IF NOT EXISTS idx_spec_decisions_revision
  ON spec_decisions(revision_id);
