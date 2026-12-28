import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getDb, runMigrations } from "../db";

/**
 * Portable snapshot of learning state that is safe to carry across isolated
 * databases (for example benchmark arms that each get a fresh SQLite DB).
 *
 * Experience runs, analyses and artifacts are intentionally excluded: they
 * describe execution in one database. Knowledge, strategies, proposals,
 * evaluations and promotion history are portable; ids are preserved so
 * evidence references remain stable.
 */

export const LEARNING_SNAPSHOT_VERSION = 1;

export interface LearningSnapshotTables {
  knowledge_entries: Array<Record<string, unknown>>;
  knowledge_evidence: Array<Record<string, unknown>>;
  knowledge_status_history: Array<Record<string, unknown>>;
  agent_strategies: Array<Record<string, unknown>>;
  learning_proposals: Array<Record<string, unknown>>;
  strategy_evaluations: Array<Record<string, unknown>>;
  strategy_promotions: Array<Record<string, unknown>>;
}

export interface LearningSnapshot {
  snapshotVersion: number;
  exportedAt: string;
  tables: LearningSnapshotTables;
}

export interface ImportLearningResult {
  knowledge: number;
  knowledgeEvidence: number;
  knowledgeStatusHistory: number;
  strategies: number;
  proposals: number;
  evaluations: number;
  promotions: number;
  skipped: number;
}

export interface LearningStateSummary {
  experiences: number;
  pendingAnalyses: number;
  analyses: number;
  knowledge: number;
  knowledgeByStatus: Record<string, number>;
  nonBaselineActiveStrategies: Array<{ agent: string; version: string }>;
  proposals: number;
  evaluations: number;
  promotions: number;
}

function tableRows(table: string, orderBy: string): Array<Record<string, unknown>> {
  return getDb().prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`).all() as Array<Record<string, unknown>>;
}

export function exportLearningSnapshot(): LearningSnapshot {
  runMigrations();
  return {
    snapshotVersion: LEARNING_SNAPSHOT_VERSION,
    exportedAt: new Date().toISOString(),
    tables: {
      knowledge_entries: tableRows("knowledge_entries", "rowid"),
      knowledge_evidence: tableRows("knowledge_evidence", "rowid"),
      knowledge_status_history: tableRows("knowledge_status_history", "rowid"),
      agent_strategies: tableRows("agent_strategies", "id"),
      learning_proposals: tableRows("learning_proposals", "rowid"),
      strategy_evaluations: tableRows("strategy_evaluations", "rowid"),
      strategy_promotions: tableRows("strategy_promotions", "id"),
    },
  };
}

export function exportLearningSnapshotToFile(path: string): LearningSnapshot {
  const snapshot = exportLearningSnapshot();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  return snapshot;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function rowsFrom(tables: Record<string, unknown>, name: string): Array<Record<string, unknown>> {
  const raw = tables[name];
  if (!Array.isArray(raw)) return [];
  return raw.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
}

function valueOrNull(row: Record<string, unknown>, key: string): unknown {
  const value = row[key];
  return value === undefined ? null : value;
}

export function importLearningSnapshot(snapshot: unknown): ImportLearningResult {
  runMigrations();
  const root = asRecord(snapshot);
  if (!root || root.snapshotVersion !== LEARNING_SNAPSHOT_VERSION || !asRecord(root.tables)) {
    throw new Error(`unsupported learning snapshot (expected snapshotVersion ${LEARNING_SNAPSHOT_VERSION})`);
  }
  const tables = root.tables as Record<string, unknown>;
  const db = getDb();
  const result: ImportLearningResult = {
    knowledge: 0,
    knowledgeEvidence: 0,
    knowledgeStatusHistory: 0,
    strategies: 0,
    proposals: 0,
    evaluations: 0,
    promotions: 0,
    skipped: 0,
  };

  db.transaction(() => {
    const orgIds = new Set(
      (db.prepare("SELECT id FROM organizations").all() as Array<{ id: number }>).map((row) => row.id)
    );
    const knowledgeIds = new Set(
      (db.prepare("SELECT id FROM knowledge_entries").all() as Array<{ id: string }>).map((row) => row.id)
    );
    const newKnowledgeIds = new Set<string>();

    const insertKnowledge = db.prepare(
      `INSERT OR IGNORE INTO knowledge_entries
        (id, scope, organization_id, agent, roles_json, category, title, description,
         conditions_json, limitations_json, evidence_refs_json, originating_execution_ids_json,
         confidence, evidence_strength, status, version, supersedes_id, expires_at, review_at,
         content_hash, metadata_json, created_at, updated_at, validated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rowsFrom(tables, "knowledge_entries")) {
      const id = String(row.id ?? "");
      if (!id) {
        result.skipped += 1;
        continue;
      }
      const scope = String(row.scope ?? "");
      const organizationId = row.organization_id === null || row.organization_id === undefined ? null : Number(row.organization_id);
      if (scope === "business" && (organizationId === null || !orgIds.has(organizationId))) {
        result.skipped += 1;
        continue;
      }
      const supersedesRaw = row.supersedes_id === null || row.supersedes_id === undefined ? null : String(row.supersedes_id);
      const supersedes = supersedesRaw && knowledgeIds.has(supersedesRaw) ? supersedesRaw : null;
      const info = insertKnowledge.run(
        id,
        scope,
        organizationId,
        valueOrNull(row, "agent"),
        row.roles_json ?? "[]",
        row.category ?? "",
        row.title ?? "",
        row.description ?? "",
        row.conditions_json ?? "[]",
        row.limitations_json ?? "[]",
        row.evidence_refs_json ?? "[]",
        row.originating_execution_ids_json ?? "[]",
        row.confidence ?? 0.5,
        row.evidence_strength ?? "weak",
        row.status ?? "candidate",
        row.version ?? 1,
        supersedes,
        valueOrNull(row, "expires_at"),
        valueOrNull(row, "review_at"),
        row.content_hash ?? "",
        row.metadata_json ?? "{}",
        row.created_at ?? new Date().toISOString(),
        row.updated_at ?? new Date().toISOString(),
        valueOrNull(row, "validated_at")
      );
      if (info.changes > 0) {
        result.knowledge += 1;
        knowledgeIds.add(id);
        newKnowledgeIds.add(id);
      }
    }

    const insertEvidence = db.prepare(
      `INSERT OR IGNORE INTO knowledge_evidence (knowledge_id, evidence_type, ref, sha256, created_at)
       VALUES (?, ?, ?, ?, ?)`
    );
    for (const row of rowsFrom(tables, "knowledge_evidence")) {
      const knowledgeId = String(row.knowledge_id ?? "");
      if (!knowledgeIds.has(knowledgeId)) continue;
      const info = insertEvidence.run(
        knowledgeId,
        row.evidence_type ?? "",
        row.ref ?? "",
        valueOrNull(row, "sha256"),
        row.created_at ?? new Date().toISOString()
      );
      if (info.changes > 0) result.knowledgeEvidence += 1;
    }

    const insertHistory = db.prepare(
      `INSERT INTO knowledge_status_history (knowledge_id, from_status, to_status, actor, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const row of rowsFrom(tables, "knowledge_status_history")) {
      const knowledgeId = String(row.knowledge_id ?? "");
      if (!newKnowledgeIds.has(knowledgeId)) continue;
      insertHistory.run(
        knowledgeId,
        valueOrNull(row, "from_status"),
        row.to_status ?? "candidate",
        valueOrNull(row, "actor"),
        valueOrNull(row, "reason"),
        row.created_at ?? new Date().toISOString()
      );
      result.knowledgeStatusHistory += 1;
    }

    const findStrategy = db.prepare("SELECT id FROM agent_strategies WHERE agent = ? AND version = ?");
    const supersedeActive = db.prepare(
      "UPDATE agent_strategies SET status = 'superseded', deactivated_at = ? WHERE agent = ? AND status = 'active'"
    );
    const insertStrategy = db.prepare(
      `INSERT INTO agent_strategies
        (agent, role, stage, version, content_json, content_sha256, status,
         parent_version, notes, created_at, activated_at, deactivated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rowsFrom(tables, "agent_strategies")) {
      const agent = String(row.agent ?? "");
      const version = String(row.version ?? "");
      if (!agent || !version) {
        result.skipped += 1;
        continue;
      }
      if (findStrategy.get(agent, version)) continue;
      if (row.status === "active") {
        supersedeActive.run(row.deactivated_at ?? new Date().toISOString(), agent);
      }
      insertStrategy.run(
        agent,
        row.role ?? "plan",
        row.stage ?? agent,
        version,
        row.content_json ?? "{}",
        row.content_sha256 ?? "",
        row.status ?? "candidate",
        valueOrNull(row, "parent_version"),
        valueOrNull(row, "notes"),
        row.created_at ?? new Date().toISOString(),
        valueOrNull(row, "activated_at"),
        valueOrNull(row, "deactivated_at")
      );
      result.strategies += 1;
    }

    const proposalIds = new Set(
      (db.prepare("SELECT id FROM learning_proposals").all() as Array<{ id: string }>).map((row) => row.id)
    );
    const insertProposal = db.prepare(
      `INSERT OR IGNORE INTO learning_proposals
        (id, title, agent, role, observed_problem, evidence_refs_json, root_cause_hypothesis,
         proposed_change_json, expected_benefit, potential_regressions_json, evaluation_methodology,
         cost_estimate_json, target_strategy, base_version, candidate_version, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rowsFrom(tables, "learning_proposals")) {
      const id = String(row.id ?? "");
      if (!id) {
        result.skipped += 1;
        continue;
      }
      const info = insertProposal.run(
        id,
        row.title ?? "",
        row.agent ?? "",
        valueOrNull(row, "role"),
        row.observed_problem ?? "",
        row.evidence_refs_json ?? "[]",
        row.root_cause_hypothesis ?? "",
        row.proposed_change_json ?? "{}",
        row.expected_benefit ?? "",
        row.potential_regressions_json ?? "[]",
        row.evaluation_methodology ?? "",
        row.cost_estimate_json ?? "{}",
        row.target_strategy ?? "",
        row.base_version ?? "",
        valueOrNull(row, "candidate_version"),
        row.status ?? "proposed",
        row.created_at ?? new Date().toISOString(),
        row.updated_at ?? new Date().toISOString()
      );
      if (info.changes > 0) {
        result.proposals += 1;
        proposalIds.add(id);
      }
    }

    const evaluationIds = new Set(
      (db.prepare("SELECT id FROM strategy_evaluations").all() as Array<{ id: string }>).map((row) => row.id)
    );
    const insertEvaluation = db.prepare(
      `INSERT OR IGNORE INTO strategy_evaluations
        (id, proposal_id, agent, base_version, candidate_version, task_set_json, metrics_json,
         base_metrics_json, candidate_metrics_json, regression_passed, passed, evaluator_version, cost_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rowsFrom(tables, "strategy_evaluations")) {
      const id = String(row.id ?? "");
      if (!id) {
        result.skipped += 1;
        continue;
      }
      const proposalRaw = row.proposal_id === null || row.proposal_id === undefined ? null : String(row.proposal_id);
      const proposalId = proposalRaw && proposalIds.has(proposalRaw) ? proposalRaw : null;
      const info = insertEvaluation.run(
        id,
        proposalId,
        row.agent ?? "",
        row.base_version ?? "",
        row.candidate_version ?? "",
        row.task_set_json ?? "[]",
        row.metrics_json ?? "{}",
        row.base_metrics_json ?? "{}",
        row.candidate_metrics_json ?? "{}",
        row.regression_passed ?? 0,
        row.passed ?? 0,
        row.evaluator_version ?? "",
        row.cost_json ?? "{}",
        row.created_at ?? new Date().toISOString()
      );
      if (info.changes > 0) {
        result.evaluations += 1;
        evaluationIds.add(id);
      }
    }

    const insertPromotion = db.prepare(
      `INSERT INTO strategy_promotions
        (agent, role, from_version, to_version, action, proposal_id, evaluation_id, actor, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of rowsFrom(tables, "strategy_promotions")) {
      const proposalRaw = row.proposal_id === null || row.proposal_id === undefined ? null : String(row.proposal_id);
      const evaluationRaw = row.evaluation_id === null || row.evaluation_id === undefined ? null : String(row.evaluation_id);
      insertPromotion.run(
        row.agent ?? "",
        row.role ?? "plan",
        valueOrNull(row, "from_version"),
        row.to_version ?? "",
        row.action ?? "promote",
        proposalRaw && proposalIds.has(proposalRaw) ? proposalRaw : null,
        evaluationRaw && evaluationIds.has(evaluationRaw) ? evaluationRaw : null,
        row.actor ?? "import",
        valueOrNull(row, "reason"),
        row.created_at ?? new Date().toISOString()
      );
      result.promotions += 1;
    }
  })();

  return result;
}

export function importLearningSnapshotFromFile(path: string): ImportLearningResult | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  return importLearningSnapshot(JSON.parse(raw) as unknown);
}

export function exportLearningSnapshotFileBestEffort(path: string): boolean {
  try {
    exportLearningSnapshotToFile(path);
    return true;
  } catch {
    return false;
  }
}

export function importLearningSnapshotFileBestEffort(path: string): ImportLearningResult | null {
  try {
    return importLearningSnapshotFromFile(path);
  } catch {
    return null;
  }
}

export function learningStateSummary(): LearningStateSummary {
  runMigrations();
  const db = getDb();
  const scalar = (sql: string): number => {
    try {
      const row = db.prepare(sql).get() as { count: number } | undefined;
      return row?.count ?? 0;
    } catch {
      return 0;
    }
  };
  const knowledgeByStatus: Record<string, number> = {};
  try {
    const rows = db
      .prepare("SELECT status, COUNT(*) AS count FROM knowledge_entries GROUP BY status")
      .all() as Array<{ status: string; count: number }>;
    for (const row of rows) knowledgeByStatus[row.status] = row.count;
  } catch {
    // keep empty
  }
  const nonBaselineActiveStrategies = (
    db
      .prepare("SELECT agent, version FROM agent_strategies WHERE status = 'active' AND version != '1.0.0' ORDER BY agent, version")
      .all() as Array<{ agent: string; version: string }>
  ).map((row) => ({ agent: row.agent, version: row.version }));
  return {
    experiences: scalar("SELECT COUNT(*) AS count FROM experience_runs"),
    pendingAnalyses: scalar(
      `SELECT COUNT(*) AS count FROM experience_runs e
       LEFT JOIN learning_analyses a ON a.experience_id = e.id
       WHERE e.finished_at IS NOT NULL AND a.id IS NULL`
    ),
    analyses: scalar("SELECT COUNT(*) AS count FROM learning_analyses"),
    knowledge: scalar("SELECT COUNT(*) AS count FROM knowledge_entries"),
    knowledgeByStatus,
    nonBaselineActiveStrategies,
    proposals: scalar("SELECT COUNT(*) AS count FROM learning_proposals"),
    evaluations: scalar("SELECT COUNT(*) AS count FROM strategy_evaluations"),
    promotions: scalar("SELECT COUNT(*) AS count FROM strategy_promotions"),
  };
}
