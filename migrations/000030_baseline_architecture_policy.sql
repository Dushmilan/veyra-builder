-- Baseline-as-Reference Architecture Policy (v1.0.0).
-- Forward-only migration. Stores baseline transformation decisions, explicit
-- approvals for protected-invariant changes, and baseline lineage records.

CREATE TABLE IF NOT EXISTS architecture_decision_records (
  id TEXT PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  slug TEXT,
  iteration_id INTEGER,
  version_id INTEGER,
  scope TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  baseline_ref TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  artifact_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS architecture_transformation_decisions (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL REFERENCES architecture_decision_records(id) ON DELETE CASCADE,
  decision_key TEXT NOT NULL,
  component TEXT NOT NULL,
  treatment TEXT NOT NULL CHECK (treatment IN ('retain', 'extend', 'replace', 'remove', 'introduce')),
  requirement_refs_json TEXT NOT NULL DEFAULT '[]',
  justification TEXT NOT NULL,
  consequences TEXT NOT NULL,
  paths_json TEXT NOT NULL DEFAULT '[]',
  protected_invariants_json TEXT NOT NULL DEFAULT '[]',
  approval_required INTEGER NOT NULL DEFAULT 0,
  approval_status TEXT NOT NULL DEFAULT 'not_required',
  created_at TEXT NOT NULL,
  UNIQUE (record_id, decision_key)
);

CREATE TABLE IF NOT EXISTS protected_change_approvals (
  id TEXT PRIMARY KEY,
  organization_slug TEXT NOT NULL,
  decision_key TEXT NOT NULL,
  invariants_json TEXT NOT NULL,
  approver TEXT NOT NULL,
  approver_role TEXT NOT NULL,
  rationale TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  UNIQUE (organization_slug, decision_key)
);

CREATE TABLE IF NOT EXISTS baseline_lineages (
  id TEXT PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  slug TEXT NOT NULL,
  baseline_ref TEXT,
  baseline_commit TEXT,
  policy_version TEXT NOT NULL,
  parent_baseline_commit TEXT,
  source TEXT NOT NULL CHECK (source IN ('provision', 'upgrade', 'manual')),
  note TEXT,
  recorded_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_arch_records_slug_created
  ON architecture_decision_records (slug, created_at);

CREATE INDEX IF NOT EXISTS idx_arch_decisions_record
  ON architecture_transformation_decisions (record_id);

CREATE INDEX IF NOT EXISTS idx_baseline_lineages_slug_recorded
  ON baseline_lineages (slug, recorded_at);

CREATE TRIGGER IF NOT EXISTS arch_decision_records_immutable_update
  BEFORE UPDATE ON architecture_decision_records
BEGIN
  SELECT RAISE(ABORT, 'architecture decision records are immutable');
END;

CREATE TRIGGER IF NOT EXISTS arch_decision_records_immutable_delete
  BEFORE DELETE ON architecture_decision_records
BEGIN
  SELECT RAISE(ABORT, 'architecture decision records cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS arch_transformation_decisions_immutable_update
  BEFORE UPDATE ON architecture_transformation_decisions
BEGIN
  SELECT RAISE(ABORT, 'architecture transformation decisions are immutable');
END;

CREATE TRIGGER IF NOT EXISTS arch_transformation_decisions_immutable_delete
  BEFORE DELETE ON architecture_transformation_decisions
BEGIN
  SELECT RAISE(ABORT, 'architecture transformation decisions cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS protected_change_approvals_immutable_update
  BEFORE UPDATE ON protected_change_approvals
BEGIN
  SELECT RAISE(ABORT, 'protected change approvals are immutable');
END;

CREATE TRIGGER IF NOT EXISTS protected_change_approvals_immutable_delete
  BEFORE DELETE ON protected_change_approvals
BEGIN
  SELECT RAISE(ABORT, 'protected change approvals cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS baseline_lineages_immutable_update
  BEFORE UPDATE ON baseline_lineages
BEGIN
  SELECT RAISE(ABORT, 'baseline lineage records are immutable');
END;

CREATE TRIGGER IF NOT EXISTS baseline_lineages_immutable_delete
  BEFORE DELETE ON baseline_lineages
BEGIN
  SELECT RAISE(ABORT, 'baseline lineage records cannot be deleted');
END;
