-- R-006 M2 C3: dedicated atomic canonical decision ledger and revision binding.
-- Forward-only. Legacy spec_decisions/provenance_json remain read-only evidence
-- and are never treated as canonical verified state by this schema.

CREATE TABLE IF NOT EXISTS decision_ledgers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  revision_id INTEGER NOT NULL REFERENCES customization_brief_revisions(id) ON DELETE CASCADE,
  ledger_version INTEGER NOT NULL,
  presence TEXT NOT NULL CHECK (presence IN ('recorded', 'unrecorded')),
  schema_version INTEGER NOT NULL,
  contract_version TEXT NOT NULL,
  normalization_version TEXT NOT NULL,
  derivation_rule_set_version TEXT NOT NULL,
  projection_version TEXT NOT NULL,
  equivalence_policy_version TEXT NOT NULL,
  versions_json TEXT NOT NULL,
  policy_manifest_json TEXT NOT NULL,
  input_manifest_json TEXT NOT NULL,
  input_manifest_digest TEXT NOT NULL,
  normalized_inputs_json TEXT NOT NULL,
  normalized_inputs_digest TEXT NOT NULL,
  discovery_input_projection_digest TEXT NOT NULL,
  discovery_artifact_json TEXT,
  customer_stated_evidence_json TEXT NOT NULL DEFAULT '{}',
  expected_set_json TEXT NOT NULL,
  expected_set_digest TEXT NOT NULL,
  ledger_digest TEXT NOT NULL,
  stored_verification_proof TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(revision_id, ledger_version)
);

CREATE INDEX IF NOT EXISTS idx_decision_ledgers_revision
  ON decision_ledgers(revision_id, ledger_version DESC);

CREATE INDEX IF NOT EXISTS idx_decision_ledgers_org
  ON decision_ledgers(organization_id, revision_id);

CREATE TABLE IF NOT EXISTS decision_ledger_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id INTEGER NOT NULL REFERENCES decision_ledgers(id) ON DELETE CASCADE,
  decision_id TEXT NOT NULL,
  path TEXT NOT NULL,
  origin TEXT NOT NULL,
  assumption_class TEXT NOT NULL,
  conflict_group TEXT,
  evidence_ref TEXT,
  stored_blocking_flag INTEGER NOT NULL CHECK (stored_blocking_flag IN (0, 1)),
  resolution_json TEXT,
  informational INTEGER NOT NULL DEFAULT 0 CHECK (informational IN (0, 1)),
  UNIQUE(ledger_id, decision_id),
  UNIQUE(ledger_id, path)
);

CREATE INDEX IF NOT EXISTS idx_decision_ledger_decisions_ledger
  ON decision_ledger_decisions(ledger_id);

CREATE TABLE IF NOT EXISTS decision_ledger_conflict_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_id INTEGER NOT NULL REFERENCES decision_ledgers(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL,
  member_content_digests_json TEXT NOT NULL,
  group_resolution_digest TEXT NOT NULL,
  selected TEXT NOT NULL,
  UNIQUE(ledger_id, group_id)
);

-- Append-only canonical evidence: revisions create a new ledger_version rather
-- than mutating a committed representation.
CREATE TRIGGER IF NOT EXISTS decision_ledgers_no_update
BEFORE UPDATE ON decision_ledgers
BEGIN
  SELECT RAISE(ABORT, 'decision_ledgers is append-only');
END;

CREATE TRIGGER IF NOT EXISTS decision_ledgers_no_delete
BEFORE DELETE ON decision_ledgers
BEGIN
  SELECT RAISE(ABORT, 'decision_ledgers is append-only');
END;

CREATE TRIGGER IF NOT EXISTS decision_ledger_decisions_no_update
BEFORE UPDATE ON decision_ledger_decisions
BEGIN
  SELECT RAISE(ABORT, 'decision_ledger_decisions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS decision_ledger_decisions_no_delete
BEFORE DELETE ON decision_ledger_decisions
BEGIN
  SELECT RAISE(ABORT, 'decision_ledger_decisions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS decision_ledger_conflict_groups_no_update
BEFORE UPDATE ON decision_ledger_conflict_groups
BEGIN
  SELECT RAISE(ABORT, 'decision_ledger_conflict_groups is append-only');
END;

CREATE TRIGGER IF NOT EXISTS decision_ledger_conflict_groups_no_delete
BEFORE DELETE ON decision_ledger_conflict_groups
BEGIN
  SELECT RAISE(ABORT, 'decision_ledger_conflict_groups is append-only');
END;
