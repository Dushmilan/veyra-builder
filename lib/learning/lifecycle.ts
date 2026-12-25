import { randomUUID } from "node:crypto";
import { getDb, runMigrations } from "../db";
import { canonicalJson } from "./util";
import { redactValue } from "./redact";
import { getKnowledgeEntry, type KnowledgeEntry } from "./knowledge";
import {
  activateStrategy,
  createCandidateStrategy,
  getActiveStrategy,
  getStrategy,
  rollbackStrategy,
  type AgentStrategy,
} from "./strategies";

/**
 * Improvement proposals, independent strategy evaluation and promotion gate.
 *
 * A proposal may create a candidate strategy, but only an evaluation that
 * shows improvement with no regression permits promotion. Rollback restores
 * a prior strategy version and keeps full history.
 */

export interface ProposalInput {
  title: string;
  agent: string;
  role?: string | null;
  observedProblem: string;
  evidenceRefs?: string[];
  rootCauseHypothesis: string;
  proposedChange: Record<string, unknown>;
  expectedBenefit: string;
  potentialRegressions?: string[];
  evaluationMethodology: string;
  costEstimate?: Record<string, unknown>;
  targetStrategy: string;
  baseVersion: string;
  candidateVersion?: string | null;
}

export interface LearningProposal {
  id: string;
  title: string;
  agent: string;
  role: string | null;
  observed_problem: string;
  evidence_refs_json: string;
  root_cause_hypothesis: string;
  proposed_change_json: string;
  expected_benefit: string;
  potential_regressions_json: string;
  evaluation_methodology: string;
  cost_estimate_json: string;
  target_strategy: string;
  base_version: string;
  candidate_version: string | null;
  status: "proposed" | "evaluating" | "promoted" | "rejected";
  created_at: string;
  updated_at: string;
}

export interface StrategyEvaluation {
  id: string;
  proposal_id: string | null;
  agent: string;
  base_version: string;
  candidate_version: string;
  task_set_json: string;
  metrics_json: string;
  base_metrics_json: string;
  candidate_metrics_json: string;
  regression_passed: number;
  passed: number;
  evaluator_version: string;
  cost_json: string;
  created_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function createProposal(input: ProposalInput): LearningProposal {
  runMigrations();
  const fields = [
    input.title,
    input.agent,
    input.observedProblem,
    input.rootCauseHypothesis,
    input.expectedBenefit,
    input.evaluationMethodology,
    input.targetStrategy,
    input.baseVersion,
  ];
  if (fields.some((value) => typeof value !== "string" || value.trim().length === 0)) {
    throw new Error("proposal requires title, agent, problem, hypothesis, benefit, methodology, targetStrategy and baseVersion");
  }
  const id = `prp_${randomUUID().replace(/-/g, "")}`;
  const ts = nowIso();
  getDb()
    .prepare(
      `INSERT INTO learning_proposals
        (id, title, agent, role, observed_problem, evidence_refs_json, root_cause_hypothesis,
         proposed_change_json, expected_benefit, potential_regressions_json, evaluation_methodology,
         cost_estimate_json, target_strategy, base_version, candidate_version, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`
    )
    .run(
      id,
      input.title.trim(),
      input.agent,
      input.role ?? null,
      input.observedProblem,
      canonicalJson(input.evidenceRefs ?? []),
      input.rootCauseHypothesis,
      canonicalJson(redactValue(input.proposedChange ?? {})),
      input.expectedBenefit,
      canonicalJson(input.potentialRegressions ?? []),
      input.evaluationMethodology,
      canonicalJson(input.costEstimate ?? {}),
      input.targetStrategy,
      input.baseVersion,
      input.candidateVersion ?? null,
      ts,
      ts
    );
  return getProposal(id)!;
}

export function getProposal(id: string): LearningProposal | null {
  runMigrations();
  return (getDb().prepare("SELECT * FROM learning_proposals WHERE id = ?").get(id) as LearningProposal | undefined) ?? null;
}

export function listProposals(status?: LearningProposal["status"]): LearningProposal[] {
  runMigrations();
  const rows = (
    status
      ? getDb().prepare("SELECT * FROM learning_proposals WHERE status = ? ORDER BY created_at DESC").all(status)
      : getDb().prepare("SELECT * FROM learning_proposals ORDER BY created_at DESC").all()
  ) as LearningProposal[];
  return rows;
}

/**
 * Create a candidate strategy and a proposal from a knowledge entry. The
 * candidate stays inactive until evaluated and promoted.
 */
export function proposeFromKnowledge(
  knowledgeId: string,
  opts: { agent?: string; title?: string; promptAppendix?: string } = {}
): { knowledge: KnowledgeEntry; strategy: AgentStrategy; proposal: LearningProposal } {
  const knowledge = getKnowledgeEntry(knowledgeId);
  if (!knowledge) throw new Error(`unknown knowledge entry ${knowledgeId}`);
  if (knowledge.status === "rejected" || knowledge.status === "superseded") {
    throw new Error(`knowledge ${knowledgeId} is ${knowledge.status} and cannot seed a proposal`);
  }
  let agent = opts.agent ?? knowledge.agent ?? undefined;
  if (!agent) {
    try {
      const meta = JSON.parse(knowledge.metadata_json) as Record<string, unknown>;
      if (typeof meta.ownerAgent === "string") agent = meta.ownerAgent;
    } catch {
      // ignore
    }
  }
  if (!agent) throw new Error("proposal requires an agent (knowledge entry has no agent)");
  const base = getActiveStrategy(agent);
  const appendix =
    opts.promptAppendix ??
    `Validated engineering guidance (apply only when relevant): ${knowledge.title}. ${knowledge.description}`;
  const candidate = createCandidateStrategy(
    agent,
    { promptAppendix: appendix },
    { notes: `proposal from knowledge ${knowledge.id}` }
  );
  const proposal = createProposal({
    title: opts.title ?? `Apply lesson: ${knowledge.title}`,
    agent,
    role: base.role,
    observedProblem: knowledge.description,
    evidenceRefs: JSON.parse(knowledge.evidence_refs_json) as string[],
    rootCauseHypothesis: `Repeated evidence (${knowledge.evidence_strength}) supports this lesson.`,
    proposedChange: { promptAppendix: appendix, knowledgeId: knowledge.id },
    expectedBenefit: "Improved relevant task success without regressions.",
    potentialRegressions: ["Prompt appendix may distract on unrelated tasks or increase token usage."],
    evaluationMethodology: "Independent fixture evaluation comparing active vs candidate strategy on identical tasks; no regression on previously passing tasks.",
    costEstimate: { extraPromptTokens: Math.ceil(appendix.length / 4) },
    targetStrategy: agent,
    baseVersion: base.version,
    candidateVersion: candidate.version,
  });
  getDb()
    .prepare("UPDATE learning_proposals SET candidate_version = ?, updated_at = ? WHERE id = ?")
    .run(candidate.version, nowIso(), proposal.id);
  return { knowledge, strategy: candidate, proposal: getProposal(proposal.id)! };
}

export interface StrategyTask {
  id: string;
  agent: string;
  prompt: string;
  /** Deterministic pass check on the produced output. */
  validate: (output: string) => boolean;
}

export const DEFAULT_EVALUATION_TASKS: StrategyTask[] = [
  {
    id: "eval-app-spec-grounding",
    agent: "planning",
    prompt: "Return a JSON task contract for a dashboard update; it must name allowedPaths frontend/ and app-spec/app.json.",
    validate: (output) => /allowedPaths/i.test(output) && /frontend\//.test(output) && /app-spec\/app\.json/.test(output),
  },
  {
    id: "eval-bounded-edit",
    agent: "implementation",
    prompt: "State the first bounded action for a contract that allows only frontend/app/page.tsx.",
    validate: (output) => /frontend\/app\/page\.tsx/.test(output) && /edit|change|modify/i.test(output),
  },
  {
    id: "eval-contract-groupby",
    agent: "discovery",
    prompt: "Name a valid view groupBy field type for App Spec v1.",
    validate: (output) => /workflow|select/i.test(output),
  },
];

export interface StrategyTaskRequest {
  taskId: string;
  agent: string;
  prompt: string;
  strategyVersion: string;
}

export interface StrategyTaskResult {
  output: string;
  tokens?: number;
  toolCalls?: number;
  error?: string;
}

export interface StrategyTaskRunner {
  (request: StrategyTaskRequest): Promise<StrategyTaskResult>;
}

function promptForStrategy(task: StrategyTask, strategy: AgentStrategy): string {
  const appendix = strategy.content.promptAppendix.trim();
  return appendix ? `${task.prompt}\n\n${appendix}` : task.prompt;
}

interface Metrics {
  tasks: number;
  passed: number;
  successRate: number;
  regressions: number;
  tokens: number | null;
  toolCalls: number | null;
  failedTaskIds: string[];
}

async function runSide(
  tasks: StrategyTask[],
  strategy: AgentStrategy,
  runner: StrategyTaskRunner
): Promise<{ metrics: Metrics; perTask: Record<string, { passed: boolean; error?: string }> }> {
  const perTask: Record<string, { passed: boolean; error?: string }> = {};
  let passed = 0;
  let tokens = 0;
  let tokensKnown = true;
  let toolCalls = 0;
  let toolsKnown = true;
  const failedTaskIds: string[] = [];
  for (const task of tasks) {
    let result: StrategyTaskResult;
    try {
      result = await runner({
        taskId: task.id,
        agent: task.agent,
        prompt: promptForStrategy(task, strategy),
        strategyVersion: strategy.version,
      });
    } catch (err) {
      result = { output: "", error: err instanceof Error ? err.message : String(err) };
    }
    if (result.error) {
      perTask[task.id] = { passed: false, error: result.error };
      failedTaskIds.push(task.id);
    } else {
      let ok = false;
      try {
        ok = task.validate(result.output ?? "");
      } catch (err) {
        ok = false;
        result = { ...result, error: err instanceof Error ? err.message : String(err) };
      }
      perTask[task.id] = ok ? { passed: true } : { passed: false, ...(result.error ? { error: result.error } : {}) };
      if (ok) passed += 1;
      else failedTaskIds.push(task.id);
    }
    if (typeof result.tokens === "number") tokens += result.tokens;
    else tokensKnown = false;
    if (typeof result.toolCalls === "number") toolCalls += result.toolCalls;
    else toolsKnown = false;
  }
  const total = tasks.length;
  return {
    metrics: {
      tasks: total,
      passed,
      successRate: total === 0 ? 0 : passed / total,
      regressions: 0,
      tokens: tokensKnown ? tokens : null,
      toolCalls: toolsKnown ? toolCalls : null,
      failedTaskIds,
    },
    perTask,
  };
}

export interface EvaluateProposalInput {
  proposalId: string;
  runner: StrategyTaskRunner;
  tasks?: StrategyTask[];
  /** Require strict success-rate improvement (default true). */
  requireImprovement?: boolean;
}

export async function evaluateProposal(input: EvaluateProposalInput): Promise<StrategyEvaluation> {
  runMigrations();
  const proposal = getProposal(input.proposalId);
  if (!proposal) throw new Error(`unknown proposal ${input.proposalId}`);
  if (!proposal.candidate_version) throw new Error("proposal has no candidate strategy version");
  const base = getStrategy(proposal.agent, proposal.base_version);
  const candidate = getStrategy(proposal.agent, proposal.candidate_version);
  if (!base) throw new Error(`unknown base strategy ${proposal.agent}@${proposal.base_version}`);
  if (!candidate) throw new Error(`unknown candidate strategy ${proposal.agent}@${proposal.candidate_version}`);
  const tasks = (input.tasks ?? DEFAULT_EVALUATION_TASKS).filter((task) => task.agent === proposal.agent || input.tasks !== undefined);
  if (tasks.length === 0) throw new Error(`no evaluation tasks available for agent ${proposal.agent}`);
  getDb().prepare("UPDATE learning_proposals SET status = 'evaluating', updated_at = ? WHERE id = ?").run(nowIso(), proposal.id);
  const baseRun = await runSide(tasks, base, input.runner);
  const candidateRun = await runSide(tasks, candidate, input.runner);
  const regressions = tasks.filter((task) => baseRun.perTask[task.id]?.passed && !candidateRun.perTask[task.id]?.passed).length;
  const regressionPassed = regressions === 0;
  const requireImprovement = input.requireImprovement !== false;
  const improved = requireImprovement
    ? candidateRun.metrics.successRate > baseRun.metrics.successRate
    : candidateRun.metrics.successRate >= baseRun.metrics.successRate;
  const passed = regressionPassed && improved;
  const id = `evl_${randomUUID().replace(/-/g, "")}`;
  const ts = nowIso();
  const baseMetrics = { ...baseRun.metrics, regressions: 0 };
  const candidateMetrics = { ...candidateRun.metrics, regressions };
  const cost = {
    baseTokens: baseRun.metrics.tokens,
    candidateTokens: candidateRun.metrics.tokens,
    extraTokens:
      baseRun.metrics.tokens !== null && candidateRun.metrics.tokens !== null
        ? candidateRun.metrics.tokens - baseRun.metrics.tokens
        : null,
  };
  getDb()
    .prepare(
      `INSERT INTO strategy_evaluations
        (id, proposal_id, agent, base_version, candidate_version, task_set_json, metrics_json,
         base_metrics_json, candidate_metrics_json, regression_passed, passed, evaluator_version,
         cost_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'fixture-evaluator-v1', ?, ?)`
    )
    .run(
      id,
      proposal.id,
      proposal.agent,
      proposal.base_version,
      proposal.candidate_version,
      canonicalJson(tasks.map((task) => ({ id: task.id, agent: task.agent }))),
      canonicalJson({ passed, regressions, regressionPassed, improved }),
      canonicalJson(baseMetrics),
      canonicalJson(candidateMetrics),
      regressionPassed ? 1 : 0,
      passed ? 1 : 0,
      canonicalJson(cost),
      ts
    );
  getDb().prepare("UPDATE learning_proposals SET status = 'proposed', updated_at = ? WHERE id = ?").run(ts, proposal.id);
  return getEvaluation(id)!;
}

export function getEvaluation(id: string): StrategyEvaluation | null {
  runMigrations();
  return (getDb().prepare("SELECT * FROM strategy_evaluations WHERE id = ?").get(id) as StrategyEvaluation | undefined) ?? null;
}

export function latestEvaluationForProposal(proposalId: string): StrategyEvaluation | null {
  runMigrations();
  const row = getDb()
    .prepare("SELECT * FROM strategy_evaluations WHERE proposal_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(proposalId) as StrategyEvaluation | undefined;
  return row ?? null;
}

export function promoteProposal(
  proposalId: string,
  evaluationId: string,
  actor: string,
  reason = "independent evaluation passed"
): { proposal: LearningProposal; strategy: AgentStrategy } {
  runMigrations();
  const proposal = getProposal(proposalId);
  if (!proposal) throw new Error(`unknown proposal ${proposalId}`);
  if (proposal.status === "rejected") throw new Error("rejected proposal cannot be promoted");
  const evaluation = getEvaluation(evaluationId);
  if (!evaluation) throw new Error(`unknown evaluation ${evaluationId}`);
  if (evaluation.proposal_id !== proposalId) throw new Error("evaluation does not belong to this proposal");
  if (evaluation.passed !== 1 || evaluation.regression_passed !== 1) {
    throw new Error("promotion refused: evaluation did not pass without regressions");
  }
  if (!proposal.candidate_version || evaluation.candidate_version !== proposal.candidate_version) {
    throw new Error("promotion refused: evaluation version does not match proposal candidate");
  }
  const strategy = activateStrategy(proposal.agent, proposal.candidate_version, {
    actor,
    reason,
    proposalId,
    evaluationId,
    action: "promote",
  });
  getDb().prepare("UPDATE learning_proposals SET status = 'promoted', updated_at = ? WHERE id = ?").run(nowIso(), proposalId);
  return { proposal: getProposal(proposalId)!, strategy };
}

export function rejectProposal(proposalId: string, reason: string): LearningProposal {
  const proposal = getProposal(proposalId);
  if (!proposal) throw new Error(`unknown proposal ${proposalId}`);
  getDb().prepare("UPDATE learning_proposals SET status = 'rejected', updated_at = ? WHERE id = ?").run(nowIso(), proposalId);
  if (proposal.candidate_version) {
    getDb()
      .prepare("UPDATE agent_strategies SET status = 'rejected' WHERE agent = ? AND version = ? AND status = 'candidate'")
      .run(proposal.agent, proposal.candidate_version);
  }
  return getProposal(proposalId)!;
}

export { rollbackStrategy };
