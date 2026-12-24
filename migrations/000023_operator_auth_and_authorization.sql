-- R-006 M3 C4: Builder-local operator credentials/sessions, organization
-- membership/role storage, and immutable exact-binding authorization events.
-- Forward-only. Self-declared roles/headers/caller actor strings are not stored
-- as authentication. Authorization events are append-only.

CREATE TABLE IF NOT EXISTS operator_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  disabled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS organization_memberships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES operator_users(id) ON DELETE CASCADE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(user_id, organization_id)
);

CREATE INDEX IF NOT EXISTS idx_org_memberships_org
  ON organization_memberships(organization_id, active);

CREATE TABLE IF NOT EXISTS operator_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES operator_users(id) ON DELETE CASCADE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  channel_ref TEXT NOT NULL UNIQUE,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_operator_sessions_user
  ON operator_sessions(user_id, organization_id);

CREATE TABLE IF NOT EXISTS authorization_events (
  event_id TEXT PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('grant', 'revoke', 'supersede')),
  covered_decision_ids_json TEXT NOT NULL,
  actor_principal_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind = 'human'),
  actor_organization_id INTEGER NOT NULL,
  actor_role TEXT NOT NULL,
  actor_permission_ref TEXT NOT NULL,
  channel_ref TEXT NOT NULL,
  event_timestamp TEXT NOT NULL,
  resolution_content_digests_json TEXT NOT NULL,
  dependency_binding_digests_json TEXT NOT NULL,
  question_presentation_digests_json TEXT NOT NULL,
  evidence_presented_digests_json TEXT NOT NULL,
  conflict_group_id TEXT,
  group_resolution_digest TEXT,
  prior_event_id TEXT,
  target_event_id TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_authorization_events_org
  ON authorization_events(organization_id, event_timestamp, created_at);

CREATE TRIGGER IF NOT EXISTS authorization_events_no_update
BEFORE UPDATE ON authorization_events
BEGIN
  SELECT RAISE(ABORT, 'authorization_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS authorization_events_no_delete
BEFORE DELETE ON authorization_events
BEGIN
  SELECT RAISE(ABORT, 'authorization_events is append-only');
END;
