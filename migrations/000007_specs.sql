-- Task 4.1 structured change-request specs, scoped per organization.
-- Forward-only migration. The status machine
-- (draft|submitted|approved|rejected|superseded) is enforced in
-- lib/specs.ts — same convention as feedback_items.status (no CHECK;
-- parsing is the enforcement point).

CREATE TABLE IF NOT EXISTS change_specs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  environment_id INTEGER REFERENCES preview_environments(id),
  title TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_change_specs_org_status
  ON change_specs(organization_id, status);
CREATE INDEX IF NOT EXISTS idx_change_specs_org_env
  ON change_specs(organization_id, environment_id);
