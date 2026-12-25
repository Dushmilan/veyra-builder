import { getDb, runMigrations } from "../db";
import { canonicalJson, sha256Hex } from "./util";
import type { AgentRole } from "../models";

/**
 * Versioned agent strategy registry.
 *
 * Every model turn resolves an active strategy version for its agent. The
 * baseline content has an empty prompt appendix, so default prompts remain
 * byte-identical to existing builders. Candidate strategies are never live
 * until promotion records an evaluation id and updates the registry.
 */

export interface AgentDefinition {
  agent: string;
  role: AgentRole;
  stage: string;
  label: string;
}

export const AGENT_DEFINITIONS: AgentDefinition[] = [
  { agent: "discovery", role: "plan", stage: "discovery", label: "Requirement discovery" },
  { agent: "architecture_review", role: "plan", stage: "fidelity_audit", label: "Architecture fidelity audit" },
  { agent: "architecture_repair", role: "plan", stage: "fidelity_repair", label: "Architecture fidelity repair" },
  { agent: "requirement_analysis", role: "plan", stage: "enrich", label: "Requirement analysis and translation" },
  { agent: "planning", role: "plan", stage: "plan", label: "Planning" },
  { agent: "implementation", role: "implement", stage: "implement", label: "Implementation" },
  { agent: "correction", role: "implement", stage: "implement", label: "Correction and iteration" },
  { agent: "code_review", role: "review", stage: "review", label: "Code review" },
  { agent: "testing_validation", role: "review", stage: "gates", label: "Testing and validation" },
];

export const BASELINE_STRATEGY_VERSION = "1.0.0";
export const STRATEGY_STATUSES = ["candidate", "active", "superseded", "rolled_back", "rejected"] as const;
export type StrategyStatus = (typeof STRATEGY_STATUSES)[number];

export interface StrategyContent {
  promptTemplate: string;
  promptTemplateVersion: string;
  promptAppendix: string;
  policy: Record<string, unknown>;
}

export interface AgentStrategy {
  id: number;
  agent: string;
  role: AgentRole;
  stage: string;
  version: string;
  content: StrategyContent;
  content_sha256: string;
  status: StrategyStatus;
  parent_version: string | null;
  notes: string | null;
  created_at: string;
  activated_at: string | null;
  deactivated_at: string | null;
}

interface StrategyRow {
  id: number;
  agent: string;
  role: AgentRole;
  stage: string;
  version: string;
  content_json: string;
  content_sha256: string;
  status: StrategyStatus;
  parent_version: string | null;
  notes: string | null;
  created_at: string;
  activated_at: string | null;
  deactivated_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function toStrategy(row: StrategyRow): AgentStrategy {
  return {
    ...row,
    content: JSON.parse(row.content_json) as StrategyContent,
  };
}

function definitionFor(agent: string): AgentDefinition {
  const def = AGENT_DEFINITIONS.find((item) => item.agent === agent);
  if (!def) throw new Error(`unknown agent strategy ${JSON.stringify(agent)}`);
  return def;
}

export function baselineStrategyContent(agent: string): StrategyContent {
  const def = definitionFor(agent);
  return {
    promptTemplate: def.stage,
    promptTemplateVersion: `${def.stage}-baseline-v1`,
    promptAppendix: "",
    policy: {},
  };
}

export function ensureBaselineStrategies(): void {
  runMigrations();
  const db = getDb();
  for (const def of AGENT_DEFINITIONS) {
    const existing = db
      .prepare("SELECT id FROM agent_strategies WHERE agent = ? AND version = ?")
      .get(def.agent, BASELINE_STRATEGY_VERSION) as { id: number } | undefined;
    if (existing) continue;
    const content = baselineStrategyContent(def.agent);
    const json = canonicalJson(content);
    db.prepare(
      `INSERT INTO agent_strategies
        (agent, role, stage, version, content_json, content_sha256, status, notes, created_at, activated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', 'baseline strategy (empty prompt appendix)', ?, ?)`
    ).run(def.agent, def.role, def.stage, BASELINE_STRATEGY_VERSION, json, sha256Hex(json), nowIso(), nowIso());
  }
}

export function listStrategies(agent?: string): AgentStrategy[] {
  ensureBaselineStrategies();
  const rows = (
    agent
      ? getDb().prepare("SELECT * FROM agent_strategies WHERE agent = ? ORDER BY id DESC").all(agent)
      : getDb().prepare("SELECT * FROM agent_strategies ORDER BY agent, id DESC").all()
  ) as StrategyRow[];
  return rows.map(toStrategy);
}

export function getStrategy(agent: string, version: string): AgentStrategy | null {
  ensureBaselineStrategies();
  const row = getDb()
    .prepare("SELECT * FROM agent_strategies WHERE agent = ? AND version = ?")
    .get(agent, version) as StrategyRow | undefined;
  return row ? toStrategy(row) : null;
}

export function getActiveStrategy(agent: string): AgentStrategy {
  ensureBaselineStrategies();
  const row = getDb()
    .prepare("SELECT * FROM agent_strategies WHERE agent = ? AND status = 'active' ORDER BY id DESC LIMIT 1")
    .get(agent) as StrategyRow | undefined;
  if (!row) {
    const def = definitionFor(agent);
    return {
      id: 0,
      agent,
      role: def.role,
      stage: def.stage,
      version: BASELINE_STRATEGY_VERSION,
      content: baselineStrategyContent(agent),
      content_sha256: "",
      status: "active",
      parent_version: null,
      notes: null,
      created_at: "",
      activated_at: null,
      deactivated_at: null,
    };
  }
  return toStrategy(row);
}

export function createCandidateStrategy(
  agent: string,
  content: Partial<StrategyContent>,
  opts: { version?: string; notes?: string } = {}
): AgentStrategy {
  ensureBaselineStrategies();
  const def = definitionFor(agent);
  const active = getActiveStrategy(agent);
  const merged: StrategyContent = {
    ...baselineStrategyContent(agent),
    ...active.content,
    ...content,
    policy: { ...(active.content.policy ?? {}), ...(content.policy ?? {}) },
  };
  let version = opts.version ?? bumpPatch(active.version);
  if (!opts.version) {
    let guard = 0;
    while (getStrategy(agent, version) && guard < 1000) {
      version = bumpPatch(version);
      guard += 1;
    }
  }
  const existing = getStrategy(agent, version);
  if (existing) throw new Error(`strategy ${agent}@${version} already exists`);
  const json = canonicalJson(merged);
  getDb()
    .prepare(
      `INSERT INTO agent_strategies
        (agent, role, stage, version, content_json, content_sha256, status, parent_version, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?)`
    )
    .run(agent, def.role, def.stage, version, json, sha256Hex(json), active.version, opts.notes ?? null, nowIso());
  return getStrategy(agent, version)!;
}

function bumpPatch(version: string): string {
  const parts = version.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) return "1.0.1";
  const next = Number(parts[2]) + 1;
  return `${parts[0]}.${parts[1]}.${next}`;
}

export function activateStrategy(
  agent: string,
  version: string,
  opts: { actor: string; reason?: string; proposalId?: string | null; evaluationId?: string | null; action?: "promote" | "rollback" }
): AgentStrategy {
  ensureBaselineStrategies();
  const db = getDb();
  const target = getStrategy(agent, version);
  if (!target) throw new Error(`unknown strategy ${agent}@${version}`);
  if (target.status === "active") return target;
  if (target.status === "rejected") throw new Error(`strategy ${agent}@${version} is rejected and cannot be activated`);
  const current = db
    .prepare("SELECT * FROM agent_strategies WHERE agent = ? AND status = 'active' LIMIT 1")
    .get(agent) as StrategyRow | undefined;
  const ts = nowIso();
  const tx = db.transaction(() => {
    if (current) {
      db.prepare(
        `UPDATE agent_strategies SET status = ?, deactivated_at = ? WHERE id = ?`
      ).run(opts.action === "rollback" ? "rolled_back" : "superseded", ts, current.id);
    }
    db.prepare(
      `UPDATE agent_strategies SET status = 'active', activated_at = ?, deactivated_at = NULL WHERE id = ?`
    ).run(ts, target.id);
    db.prepare(
      `INSERT INTO strategy_promotions
        (agent, role, from_version, to_version, action, proposal_id, evaluation_id, actor, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      agent,
      target.role,
      current?.version ?? null,
      target.version,
      opts.action ?? "promote",
      opts.proposalId ?? null,
      opts.evaluationId ?? null,
      opts.actor,
      opts.reason ?? null,
      ts
    );
  });
  tx();
  return getStrategy(agent, version)!;
}

export function rollbackStrategy(agent: string, version: string, actor: string, reason: string): AgentStrategy {
  return activateStrategy(agent, version, { actor, reason, action: "rollback" });
}

export function promotionHistory(agent?: string): Array<Record<string, unknown>> {
  ensureBaselineStrategies();
  return (
    agent
      ? getDb().prepare("SELECT * FROM strategy_promotions WHERE agent = ? ORDER BY id DESC").all(agent)
      : getDb().prepare("SELECT * FROM strategy_promotions ORDER BY id DESC").all()
  ) as Array<Record<string, unknown>>;
}

/** Resolve which strategy agent owns one runAgent turn. */
export function resolveAgentForTurn(stage: string, attempt?: number | null): string {
  if (stage === "implement") return attempt && attempt > 0 ? "correction" : "implementation";
  switch (stage) {
    case "discovery":
      return "discovery";
    case "fidelity_audit":
      return "architecture_review";
    case "fidelity_repair":
      return "architecture_repair";
    case "enrich":
      return "requirement_analysis";
    case "plan":
      return "planning";
    case "review":
      return "code_review";
    default:
      return "implementation";
  }
}

/** Append an activated strategy's prompt appendix (empty on baseline). */
export function applyStrategyAppendix(agent: string, prompt: string): { prompt: string; strategy: AgentStrategy } {
  const strategy = getActiveStrategy(agent);
  const appendix = strategy.content.promptAppendix.trim();
  if (!appendix) return { prompt, strategy };
  return { prompt: `${prompt}\n\n${appendix}`, strategy };
}
