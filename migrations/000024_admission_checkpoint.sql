-- R-006 M5 C6: admission checkpoints, immutable transition log, and staged
-- per-organization/per-entry-point enforcement scopes. Forward-only.

CREATE TABLE IF NOT EXISTS decision_admission_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checkpoint_id TEXT NOT NULL UNIQUE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  entry_point TEXT NOT NULL,
  operation_kind TEXT NOT NULL,
  iteration_id INTEGER,
  attempt_key TEXT,
  status TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('issued', 'claimed', 'consumed', 'revoked', 'expired')),
  manifest_digest TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  input_manifest_digest TEXT NOT NULL,
  ledger_digest TEXT NOT NULL,
  expected_set_digest TEXT NOT NULL,
  authorization_state_digest TEXT NOT NULL,
  versions_json TEXT NOT NULL,
  policy_manifest_json TEXT NOT NULL,
  setup_materialization_digest TEXT,
  setup_commit_sha TEXT,
  lineage_checkpoint_id TEXT,
  version_manifest_digest TEXT,
  issued_at TEXT NOT NULL,
  claimed_at TEXT,
  consumed_at TEXT,
  revoked_at TEXT,
  revoke_reason_class TEXT,
  nonce TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_admission_checkpoints_org
  ON decision_admission_checkpoints(organization_id, entry_point, status);

CREATE INDEX IF NOT EXISTS idx_admission_checkpoints_iteration
  ON decision_admission_checkpoints(organization_id, iteration_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_admission_checkpoints_active_operation
  ON decision_admission_checkpoints(
    organization_id,
    entry_point,
    operation_kind,
    COALESCE(iteration_id, -1),
    COALESCE(attempt_key, '')
  )
  WHERE status IN ('issued', 'claimed');

CREATE TABLE IF NOT EXISTS decision_admission_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checkpoint_id TEXT NOT NULL,
  organization_id INTEGER NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('issue', 'claim', 'setup_commit', 'consume', 'revoke')),
  detail_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_admission_transitions_checkpoint
  ON decision_admission_transitions(checkpoint_id, id);

CREATE TRIGGER IF NOT EXISTS decision_admission_transitions_no_update
BEFORE UPDATE ON decision_admission_transitions
BEGIN
  SELECT RAISE(ABORT, 'decision_admission_transitions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS decision_admission_transitions_no_delete
BEFORE DELETE ON decision_admission_transitions
BEGIN
  SELECT RAISE(ABORT, 'decision_admission_transitions is append-only');
END;

CREATE TABLE IF NOT EXISTS decision_enforcement_scopes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  entry_point TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('inactive', 'shadow', 'enforce', 'rolled_back')),
  policy_versions_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  UNIQUE(organization_id, entry_point)
);

CREATE TABLE IF NOT EXISTS decision_activation_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL,
  entry_point TEXT NOT NULL,
  from_phase TEXT,
  to_phase TEXT NOT NULL,
  actor TEXT NOT NULL,
  note TEXT,
  policy_versions_json TEXT NOT NULL,
  occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activation_events_org
  ON decision_activation_events(organization_id, occurred_at, id);

CREATE TRIGGER IF NOT EXISTS decision_activation_events_no_update
BEFORE UPDATE ON decision_activation_events
BEGIN
  SELECT RAISE(ABORT, 'decision_activation_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS decision_activation_events_no_delete
BEFORE DELETE ON decision_activation_events
BEGIN
  SELECT RAISE(ABORT, 'decision_activation_events is append-only');
END;
