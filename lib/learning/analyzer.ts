import { randomUUID } from "node:crypto";
import { getDb, runMigrations } from "../db";
import { canonicalJson, sha256Hex } from "./util";
import { classifyFailure, type FailureDomain } from "./classify";
import { getExperienceRun, listExperienceRuns, type ExperienceRun } from "./experience";
import {
  createKnowledgeEntry,
  listKnowledgeEntries,
  type KnowledgeEntry,
  type KnowledgeScope,
} from "./knowledge";

/**
 * Deterministic learning analyst.
 *
 * Failure classification reuses `classifyFailure`; known failure classes are
 * never sent to a model. Only `unclassified` failures may optionally be sent
 * to a caller-supplied model runner (explicit opt-in; cached on the analysis).
 */

export interface AnalysisResult {
  id: string;
  experienceId: string;
  failureDomain: string;
  failureCode: string;
  rootCauseHypothesis: string;
  confidence: number;
  deterministic: boolean;
  evidence: Record<string, unknown>;
}

interface AnalysisRow {
  id: string;
  experience_id: string;
  failure_domain: string;
  failure_code: string;
  root_cause_hypothesis: string;
  confidence: number;
  deterministic: number;
  evidence_json: string;
  created_at: string;
}

function toResult(row: AnalysisRow): AnalysisResult {
  return {
    id: row.id,
    experienceId: row.experience_id,
    failureDomain: row.failure_domain,
    failureCode: row.failure_code,
    rootCauseHypothesis: row.root_cause_hypothesis,
    confidence: row.confidence,
    deterministic: row.deterministic === 1,
    evidence: JSON.parse(row.evidence_json) as Record<string, unknown>,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function hypothesisFor(domain: FailureDomain, code: string, run: ExperienceRun): string {
  if (run.status === "success") return "Execution completed successfully with recorded telemetry.";
  switch (code) {
    case "sandbox_command_unresolved":
      return "Required host command could not be resolved by the sandbox before model execution.";
    case "snapshot_schema_mismatch":
      return "Observation harness queried a column that does not exist in the source database schema.";
    case "materialization_conflict":
      return "Canonical App Spec files in the workspace differed from the validated contract before implementation.";
    case "workspace_state_invalid":
      return "Workspace git state (mirror/worktree linkage or baseline) was invalid.";
    case "evaluation_infrastructure":
      return "The capture or application evaluator could not execute its own infrastructure.";
    case "budget_exhausted":
      return "Configured token budget guard stopped the execution.";
    case "infra_network":
      return "Backing service or network transport was unavailable.";
    case "tool_interface_failure":
      return "The agent-computer tool interface rejected the invocation contract.";
    case "requirement_information_gap":
      return "Execution was blocked because required requirement information was missing or ambiguous.";
    case "invalid_blueprint_contract":
      return "Discovery turn emitted a blueprint that violated the structured App Spec contract (e.g. groupBy on a non workflow/select field or malformed filter).";
    case "invalid_structured_output":
      return "Agent turn returned output that failed structured schema validation for its stage contract.";
    case "evaluation_assertion_failure":
      return "Produced change failed a deterministic gate, validation check or acceptance assertion.";
    case "agent_stagnation":
      return "Agent spent its bounded exploration budget without meaningful mutation progress.";
    case "agent_timeout":
      return "Agent turn exceeded its wall-clock execution budget.";
    case "unclassified":
      return `Unclassified failure (${domain}); no deterministic attribution rule matched, so no agent lesson is inferred.`;
    default:
      return `Recorded failure ${code} in domain ${domain}.`;
  }
}

export function analyzeExperience(experienceId: string): AnalysisResult {
  runMigrations();
  const existing = getDb()
    .prepare("SELECT * FROM learning_analyses WHERE experience_id = ?")
    .get(experienceId) as AnalysisRow | undefined;
  if (existing) return toResult(existing);
  const run = getExperienceRun(experienceId);
  if (!run) throw new Error(`unknown experience ${experienceId}`);
  let domain: string;
  let code: string;
  let confidence = 0.9;
  if (run.status === "success") {
    domain = "success";
    code = "completed";
  } else if (run.failure_class && run.failure_code) {
    domain = run.failure_class;
    code = run.failure_code;
    confidence = 0.9;
  } else {
    const classified = classifyFailure(run.error_message ?? run.status);
    domain = classified.domain;
    code = classified.code;
    confidence = classified.confidence;
  }
  const evidence = {
    status: run.status,
    stage: run.stage,
    role: run.role,
    agent: run.agent,
    taskType: run.task_type,
    strategyVersion: run.strategy_version,
    model: run.model,
    errorMessage: run.error_message,
    durationMs: run.duration_ms,
    toolCalls: run.tool_calls,
    editCalls: run.edit_calls,
    mutationEvents: run.mutation_events,
    firstEditMs: run.first_edit_ms,
    firstMutationMs: run.first_mutation_ms,
    totalTokens: run.total_tokens,
  };
  const id = `ana_${randomUUID().replace(/-/g, "")}`;
  const hypothesis = hypothesisFor(domain as FailureDomain, code, run);
  getDb()
    .prepare(
      `INSERT INTO learning_analyses
        (id, experience_id, failure_domain, failure_code, root_cause_hypothesis, confidence, deterministic, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .run(id, experienceId, domain, code, hypothesis, confidence, canonicalJson(evidence), nowIso());
  return {
    id,
    experienceId,
    failureDomain: domain,
    failureCode: code,
    rootCauseHypothesis: hypothesis,
    confidence,
    deterministic: true,
    evidence,
  };
}

export function analyzePendingExperiences(limit = 500): AnalysisResult[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT e.id FROM experience_runs e
       LEFT JOIN learning_analyses a ON a.experience_id = e.id
       WHERE e.finished_at IS NOT NULL AND a.id IS NULL
       ORDER BY e.started_at ASC LIMIT ?`
    )
    .all(limit) as Array<{ id: string }>;
  return rows.map((row) => analyzeExperience(row.id));
}

export function getAnalysis(experienceId: string): AnalysisResult | null {
  runMigrations();
  const row = getDb()
    .prepare("SELECT * FROM learning_analyses WHERE experience_id = ?")
    .get(experienceId) as AnalysisRow | undefined;
  return row ? toResult(row) : null;
}

export interface ExtractLessonsOptions {
  minFailureOccurrences?: number;
  minSuccessOccurrences?: number;
  limit?: number;
}

export interface ExtractedLesson {
  knowledgeId: string;
  autoKey: string;
  scope: KnowledgeScope;
  title: string;
  description: string;
  evidenceCount: number;
}

const FAILURE_LESSONS: Record<string, { scope: KnowledgeScope; category: string; title: (agent: string) => string; description: (count: number, agent: string) => string }> = {
  invalid_blueprint_contract: {
    scope: "shared_engineering",
    category: "structured_contract",
    title: () => "App Spec blueprint views must only group by workflow/select fields",
    description: (count, agent) =>
      `Across ${count} ${agent} execution(s), discovery produced blueprints whose views used groupBy on relation fields or emitted malformed filter structures. Validated rule: a view groupBy must name a field whose type is workflow or select; compile the App Spec contract boundary before any implementation step.`,
  },
  invalid_structured_output: {
    scope: "agent",
    category: "structured_contract",
    title: (agent) => `${agent}: return schema-valid structured output before proceeding`,
    description: (count, agent) =>
      `Across ${count} ${agent} execution(s), structured output failed schema validation. Re-read the stage schema, include every required field with the declared type, and validate before finishing the turn.`,
  },
  agent_stagnation: {
    scope: "agent",
    category: "bounded_autonomy",
    title: (agent) => `${agent}: stop exploring and make a bounded, relevant edit`,
    description: (count, agent) =>
      `Across ${count} ${agent} execution(s), the bounded autonomy guard fired after tool-call or idle-time exploration without mutation progress. Inspect the minimum relevant files, identify the target path from the contract, then make the smallest in-scope edit promptly.`,
  },
  agent_timeout: {
    scope: "agent",
    category: "bounded_autonomy",
    title: (agent) => `${agent}: stay within the wall-clock budget by targeting the edit`,
    description: (count, agent) =>
      `Across ${count} ${agent} execution(s), the turn hit its wall-clock timeout. Avoid whole-repository exploration, repeated reads or full reruns; edit only contract-scoped files and finish.`,
  },
  evaluation_assertion_failure: {
    scope: "agent",
    category: "validation",
    title: (agent) => `${agent}: run the targeted deterministic check for the affected surface`,
    description: (count, agent) =>
      `Across ${count} ${agent} execution(s), produced changes failed a deterministic gate or acceptance assertion. Check TypeScript, unit tests and contract-scoped acceptance behavior for the changed files before finishing.`,
  },
};

function existingAutoKeys(): Map<string, KnowledgeEntry> {
  const out = new Map<string, KnowledgeEntry>();
  const rows = getDb().prepare("SELECT * FROM knowledge_entries WHERE status NOT IN ('rejected','superseded')").all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    try {
      const meta = JSON.parse(String(row.metadata_json ?? "{}")) as Record<string, unknown>;
      if (typeof meta.autoKey === "string" && !out.has(meta.autoKey)) {
        out.set(meta.autoKey, row as unknown as KnowledgeEntry);
      }
    } catch {
      // Ignore malformed metadata.
    }
  }
  return out;
}

/**
 * Extract candidate lessons from repeated deterministic analyses. Refuses to
 * create a lesson from non-agent domains, requires repeated evidence by
 * default, and never creates validated/promoted entries.
 */
export function extractLessons(opts: ExtractLessonsOptions = {}): ExtractedLesson[] {
  runMigrations();
  analyzePendingExperiences();
  const minFailures = Math.max(1, opts.minFailureOccurrences ?? 2);
  const minSuccesses = Math.max(1, opts.minSuccessOccurrences ?? 3);
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
  const rows = getDb()
    .prepare(
      `SELECT e.id AS experience_id, e.agent, e.role, e.stage, e.status, e.task_type, e.failure_class, e.failure_code,
              a.failure_domain, a.failure_code AS analysis_code, a.root_cause_hypothesis
       FROM experience_runs e
       JOIN learning_analyses a ON a.experience_id = e.id
       WHERE e.finished_at IS NOT NULL
       ORDER BY e.started_at ASC LIMIT ?`
    )
    .all(limit) as Array<{
      experience_id: string;
      agent: string;
      role: string;
      stage: string;
      status: string;
      task_type: string | null;
      failure_class: string | null;
      failure_code: string | null;
      failure_domain: string;
      analysis_code: string;
      root_cause_hypothesis: string;
    }>;
  const failureGroups = new Map<string, typeof rows>();
  const successGroups = new Map<string, typeof rows>();
  for (const row of rows) {
    if (row.failure_domain === "agent_behavior") {
      const key = `${row.agent}|${row.task_type ?? row.stage}|${row.analysis_code}`;
      const list = failureGroups.get(key) ?? [];
      list.push(row);
      failureGroups.set(key, list);
    } else if (row.status === "success") {
      const key = `${row.agent}|${row.task_type ?? row.stage}`;
      const list = successGroups.get(key) ?? [];
      list.push(row);
      successGroups.set(key, list);
    }
  }
  const keys = existingAutoKeys();
  const created: ExtractedLesson[] = [];
  for (const [key, list] of failureGroups) {
    const [agent, taskType, code] = key.split("|") as [string, string, string];
    if (list.length < minFailures) continue;
    const autoKey = `auto:${agent}:${taskType}:${code}`;
    if (keys.has(autoKey)) continue;
    const template = FAILURE_LESSONS[code];
    if (!template) continue;
    const ids = [...new Set(list.map((row) => row.experience_id))];
    const description = template.description(ids.length, agent);
    const createdEntry = createKnowledgeEntry({
      scope: template.scope,
      organizationId: null,
      agent: template.scope === "agent" ? agent : null,
      roles: template.scope === "agent" ? [] : [list[0]?.role ?? "plan"],
      category: template.category,
      title: template.title(agent),
      description,
      conditions: [`task_type:${taskType}`, `failure_code:${code}`],
      limitations: ["Candidate lesson from deterministic failure classification; not experimentally validated."],
      evidenceRefs: ids.map((id) => `experience:${id}`),
      originatingExecutionIds: ids,
      confidence: Math.min(0.7, 0.3 + 0.05 * ids.length),
      evidenceStrength: ids.length >= 4 ? "moderate" : "weak",
      metadata: { autoKey, ownerAgent: agent, failureCode: code, taskType },
    });
    keys.set(autoKey, createdEntry);
    created.push({
      knowledgeId: createdEntry.id,
      autoKey,
      scope: createdEntry.scope,
      title: createdEntry.title,
      description: createdEntry.description,
      evidenceCount: ids.length,
    });
  }
  for (const [key, list] of successGroups) {
    const [agent, taskType] = key.split("|") as [string, string];
    if (list.length < minSuccesses) continue;
    const autoKey = `auto-success:${agent}:${taskType}`;
    if (keys.has(autoKey)) continue;
    const ids = [...new Set(list.map((row) => row.experience_id))];
    const entry = createKnowledgeEntry({
      scope: "agent",
      organizationId: null,
      agent,
      roles: [],
      category: "successful_pattern",
      title: `${agent}: validated successful pattern for ${taskType}`,
      description: `${ids.length} recorded ${agent} executions for ${taskType} completed successfully with recorded telemetry. Prefer the same bounded approach: stay within the task contract scope, validate with targeted checks and commit only the relevant changes.`,
      conditions: [`task_type:${taskType}`, "outcome:success"],
      limitations: ["Success pattern derived from telemetry only; candidate until independently evaluated."],
      evidenceRefs: ids.map((id) => `experience:${id}`),
      originatingExecutionIds: ids,
      confidence: Math.min(0.6, 0.25 + 0.05 * ids.length),
      evidenceStrength: "weak",
      metadata: { autoKey, failureCode: "success" },
    });
    keys.set(autoKey, entry);
    created.push({
      knowledgeId: entry.id,
      autoKey,
      scope: entry.scope,
      title: entry.title,
      description: entry.description,
      evidenceCount: ids.length,
    });
  }
  return created;
}

export interface ModelDiagnosisRunner {
  (prompt: string): Promise<string>;
}

/**
 * Optional model-based root-cause diagnosis for an unclassified failure.
 * Explicitly caller-invoked; result is cached in learning_analyses and marked
 * non-deterministic. Deterministic classes never call this.
 */
export async function diagnoseUnclassifiedWithModel(
  experienceId: string,
  runner: ModelDiagnosisRunner
): Promise<AnalysisResult> {
  const existing = analyzeExperience(experienceId);
  if (existing.failureDomain !== "unclassified") return existing;
  const run = getExperienceRun(experienceId);
  if (!run) throw new Error(`unknown experience ${experienceId}`);
  const prompt = [
    "Diagnose one failed agent execution. Return one concise root-cause sentence.",
    "Do not invent data; state uncertainty when telemetry is insufficient.",
    `Stage: ${run.stage}; role: ${run.role}; agent: ${run.agent}; status: ${run.status}`,
    `Error: ${run.error_message ?? "(none)"}`,
    `Tool calls: ${run.tool_calls ?? "unavailable"}; edit calls: ${run.edit_calls ?? "unavailable"}; mutation events: ${run.mutation_events ?? "unavailable"}`,
  ].join("\n");
  const diagnosis = (await runner(prompt)).trim().slice(0, 1000);
  const digest = sha256Hex(diagnosis);
  const row = getDb()
    .prepare("SELECT evidence_json FROM learning_analyses WHERE experience_id = ?")
    .get(experienceId) as { evidence_json: string } | undefined;
  let evidence: Record<string, unknown> = {};
  try {
    evidence = JSON.parse(row?.evidence_json ?? "{}") as Record<string, unknown>;
  } catch {
    evidence = {};
  }
  evidence.modelDiagnosisSha256 = digest;
  getDb()
    .prepare(
      `UPDATE learning_analyses
         SET root_cause_hypothesis = ?, deterministic = 0, evidence_json = ?
       WHERE experience_id = ?`
    )
    .run(diagnosis, canonicalJson(evidence), experienceId);
  return getAnalysis(experienceId)!;
}

export function lessonKnowledgeEntries(status?: "candidate" | "under_evaluation" | "validated" | "promoted"): KnowledgeEntry[] {
  return listKnowledgeEntries({ ...(status ? { status } : {}), limit: 2000 });
}
