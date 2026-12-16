-- Custom app discovery + setup brief revisions.
-- Forward-only. Each revision is an immutable snapshot of the business
-- description, the canonical App Spec v1 blueprint (+ setup form) and the
-- customer's setup answers / deterministic seed rows. The latest revision is
-- the active brief consumed by the generation pipeline.
-- Also keeps the initial free-text business description on the project so
-- the setup page can prefill it before the first revision exists.

CREATE TABLE IF NOT EXISTS customization_brief_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  business_description TEXT NOT NULL DEFAULT '',
  blueprint_json TEXT NOT NULL,
  setup_data_json TEXT NOT NULL DEFAULT '{}',
  seed_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(organization_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_brief_revisions_org_revision
  ON customization_brief_revisions(organization_id, revision);

ALTER TABLE customization_projects ADD COLUMN business_description TEXT;
