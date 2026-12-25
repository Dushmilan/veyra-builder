-- Strategy registry, improvement proposals, independent evaluations and
-- promotion/rollback history (Veyra learning system, Phase 3). Forward-only.

CREATE TABLE IF NOT EXISTS agent_strategies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  role TEXT NOT NULL,
  stage TEXT NOT NULL,
  version TEXT NOT NULL,
  content_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate'
    CHECK (status IN ('candidate', 'active', 'superseded', 'rolled_back', 'rejected')),
  parent_version TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  activated_at TEXT,
  deactivated_at TEXT,
  UNIQUE(agent, version)
);

CREATE INDEX IF NOT EXISTS idx_agent_strategies_agent_status
  ON agent_strategies(agent, status);

CREATE TABLE IF NOT EXISTS learning_proposals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  agent TEXT NOT NULL,
  role TEXT,
  observed_problem TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  root_cause_hypothesis TEXT NOT NULL,
  proposed_change_json TEXT NOT NULL DEFAULT '{}',
  expected_benefit TEXT NOT NULL,
  potential_regressions_json TEXT NOT NULL DEFAULT '[]',
  evaluation_methodology TEXT NOT NULL,
  cost_estimate_json TEXT NOT NULL DEFAULT '{}',
  target_strategy TEXT NOT NULL,
  base_version TEXT NOT NULL,
  candidate_version TEXT,
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'evaluating', 'promoted', 'rejected')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_learning_proposals_status
  ON learning_proposals(status, created_at);

CREATE TABLE IF NOT EXISTS strategy_evaluations (
  id TEXT PRIMARY KEY,
  proposal_id TEXT REFERENCES learning_proposals(id) ON DELETE SET NULL,
  agent TEXT NOT NULL,
  base_version TEXT NOT NULL,
  candidate_version TEXT NOT NULL,
  task_set_json TEXT NOT NULL,
  metrics_json TEXT NOT NULL,
  base_metrics_json TEXT NOT NULL,
  candidate_metrics_json TEXT NOT NULL,
  regression_passed INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 0,
  evaluator_version TEXT NOT NULL,
  cost_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_strategy_evaluations_proposal
  ON strategy_evaluations(proposal_id, created_at);

CREATE TABLE IF NOT EXISTS strategy_promotions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  role TEXT NOT NULL,
  from_version TEXT,
  to_version TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('promote', 'rollback')),
  proposal_id TEXT REFERENCES learning_proposals(id) ON DELETE SET NULL,
  evaluation_id TEXT REFERENCES strategy_evaluations(id) ON DELETE SET NULL,
  actor TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_strategy_promotions_agent
  ON strategy_promotions(agent, created_at);
