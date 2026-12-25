-- Knowledge repository, deterministic failure analyses and retrieval logs
-- (Veyra learning system, Phase 2-3). Forward-only.

CREATE TABLE IF NOT EXISTS knowledge_entries (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('agent', 'shared_engineering', 'business')),
  organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  agent TEXT,
  roles_json TEXT NOT NULL DEFAULT '[]',
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  conditions_json TEXT NOT NULL DEFAULT '[]',
  limitations_json TEXT NOT NULL DEFAULT '[]',
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  originating_execution_ids_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL NOT NULL DEFAULT 0.5,
  evidence_strength TEXT NOT NULL DEFAULT 'weak',
  status TEXT NOT NULL DEFAULT 'candidate',
  version INTEGER NOT NULL DEFAULT 1,
  supersedes_id TEXT REFERENCES knowledge_entries(id),
  expires_at TEXT,
  review_at TEXT,
  content_hash TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  validated_at TEXT,
  CHECK (scope != 'business' OR organization_id IS NOT NULL),
  CHECK (scope = 'business' OR organization_id IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_scope_status
  ON knowledge_entries(scope, status);

CREATE INDEX IF NOT EXISTS idx_knowledge_org
  ON knowledge_entries(organization_id, status);

CREATE INDEX IF NOT EXISTS idx_knowledge_agent_role
  ON knowledge_entries(agent, category, status);

CREATE TABLE IF NOT EXISTS knowledge_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  knowledge_id TEXT NOT NULL REFERENCES knowledge_entries(id) ON DELETE CASCADE,
  evidence_type TEXT NOT NULL,
  ref TEXT NOT NULL,
  sha256 TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(knowledge_id, evidence_type, ref)
);

CREATE TABLE IF NOT EXISTS knowledge_status_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  knowledge_id TEXT NOT NULL REFERENCES knowledge_entries(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor TEXT,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_knowledge_status_history
  ON knowledge_status_history(knowledge_id, created_at);

CREATE TABLE IF NOT EXISTS knowledge_retrieval_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  experience_id TEXT,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  agent TEXT,
  role TEXT,
  task_type TEXT,
  query_sha256 TEXT NOT NULL,
  query_excerpt TEXT,
  returned_ids_json TEXT NOT NULL DEFAULT '[]',
  returned_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_knowledge_retrieval_experience
  ON knowledge_retrieval_log(experience_id);

CREATE TABLE IF NOT EXISTS learning_analyses (
  id TEXT PRIMARY KEY,
  experience_id TEXT NOT NULL UNIQUE REFERENCES experience_runs(id) ON DELETE CASCADE,
  failure_domain TEXT NOT NULL,
  failure_code TEXT NOT NULL,
  root_cause_hypothesis TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5,
  deterministic INTEGER NOT NULL DEFAULT 1,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
