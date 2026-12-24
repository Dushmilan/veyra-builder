-- R-006 M6 PD-05/PD-06: shadow diagnostic telemetry (diagnostics only; never
-- writes verified state or mutates decisions/authorizations) and activation
-- iteration-transition visibility audit. Append-only.

CREATE TABLE IF NOT EXISTS decision_shadow_diagnostics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  revision_id INTEGER,
  ledger_id INTEGER,
  entry_point TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('admit', 'refuse')),
  admission_would_succeed INTEGER NOT NULL CHECK (admission_would_succeed IN (0, 1)),
  primary_reason TEXT,
  reason_classes_json TEXT NOT NULL,
  affected_paths_json TEXT NOT NULL DEFAULT '[]',
  diagnostic_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shadow_diagnostics_org
  ON decision_shadow_diagnostics(organization_id, occurred_at, id);

CREATE TRIGGER IF NOT EXISTS decision_shadow_diagnostics_no_update
BEFORE UPDATE ON decision_shadow_diagnostics
BEGIN
  SELECT RAISE(ABORT, 'decision_shadow_diagnostics is append-only');
END;

CREATE TRIGGER IF NOT EXISTS decision_shadow_diagnostics_no_delete
BEFORE DELETE ON decision_shadow_diagnostics
BEGIN
  SELECT RAISE(ABORT, 'decision_shadow_diagnostics is append-only');
END;

CREATE TABLE IF NOT EXISTS decision_activation_iteration_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL,
  iteration_id INTEGER NOT NULL,
  prior_status TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('paused_for_activation', 'requires_fresh_checkpoint', 'retired')),
  actor TEXT NOT NULL,
  note TEXT,
  occurred_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activation_iteration_audit_org
  ON decision_activation_iteration_audit(organization_id, occurred_at, id);

CREATE TRIGGER IF NOT EXISTS decision_activation_iteration_audit_no_update
BEFORE UPDATE ON decision_activation_iteration_audit
BEGIN
  SELECT RAISE(ABORT, 'decision_activation_iteration_audit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS decision_activation_iteration_audit_no_delete
BEFORE DELETE ON decision_activation_iteration_audit
BEGIN
  SELECT RAISE(ABORT, 'decision_activation_iteration_audit is append-only');
END;
