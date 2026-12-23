-- Workstream B: requirement enrichment persistence.
--
-- One row per subject (a change spec or a feedback item): the structured
-- requirement the enrichment stage produced, including provenance and the
-- customer's answers to its clarifications. A spec's payload_json keeps the
-- customer's original structured input; this table is the analyzed form and
-- the single place clarification answers are recorded, so blocking questions
-- stay visible across requests and pipeline runs.

CREATE TABLE IF NOT EXISTS requirement_enrichments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  subject_kind TEXT NOT NULL,
  subject_id INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'fallback',
  context_hash TEXT NOT NULL DEFAULT '',
  requirement_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (subject_kind, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_requirement_enrichments_org
  ON requirement_enrichments(organization_id, subject_kind);
