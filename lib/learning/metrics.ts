import { getDb, runMigrations } from "../db";
import { verifyExperienceArtifacts, type ExperienceRun } from "./experience";

/**
 * Cost and operational overhead accounting for the learning system.
 * Deterministic; no model calls.
 */

export interface LearningMetrics {
  executionCount: number;
  executionsSuccess: number;
  executionsFailed: number;
  captureOverheadMs: { total: number; average: number };
  executionTokens: number;
  analysisCount: number;
  analysesDeterministic: number;
  analysesModel: number;
  knowledgeByStatus: Record<string, number>;
  knowledgeByScope: Record<string, number>;
  retrievalCount: number;
  retrievalTokens: number;
  averageRetrievalTokens: number;
  evaluationCount: number;
  evaluationExtraTokens: number;
  appEvaluationCount: number;
  appEvaluationsPassed: number;
  artifactCount: number;
  artifactBytes: number;
  artifactIntegrityFailures: number;
  validatedLessons: number;
  learningTokensTotal: number;
  tokensPerValidatedLesson: number | null;
}

export function computeLearningMetrics(): LearningMetrics {
  runMigrations();
  const db = getDb();
  const experiences = db.prepare("SELECT * FROM experience_runs").all() as ExperienceRun[];
  let captureOverhead = 0;
  let captureCount = 0;
  let executionTokens = 0;
  for (const exp of experiences) {
    if (typeof exp.total_tokens === "number") executionTokens += exp.total_tokens;
    try {
      const meta = JSON.parse(exp.metadata_json) as Record<string, unknown>;
      if (typeof meta.captureOverheadMs === "number" && Number.isFinite(meta.captureOverheadMs)) {
        captureOverhead += meta.captureOverheadMs;
        captureCount += 1;
      }
    } catch {
      // ignore malformed metadata
    }
  }
  const statusRows = db.prepare("SELECT status, COUNT(*) AS count FROM knowledge_entries GROUP BY status").all() as Array<{ status: string; count: number }>;
  const knowledgeByStatus: Record<string, number> = {};
  for (const row of statusRows) knowledgeByStatus[row.status] = row.count;
  const scopeRows = db.prepare("SELECT scope, COUNT(*) AS count FROM knowledge_entries GROUP BY scope").all() as Array<{ scope: string; count: number }>;
  const knowledgeByScope: Record<string, number> = {};
  for (const row of scopeRows) knowledgeByScope[row.scope] = row.count;
  const analyses = db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN deterministic = 1 THEN 1 ELSE 0 END) AS det FROM learning_analyses").get() as { total: number; det: number | null };
  const retrieval = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(returned_tokens), 0) AS tokens FROM knowledge_retrieval_log").get() as { count: number; tokens: number };
  const evaluations = db.prepare("SELECT cost_json FROM strategy_evaluations").all() as Array<{ cost_json: string }>;
  let evaluationExtraTokens = 0;
  for (const row of evaluations) {
    try {
      const cost = JSON.parse(row.cost_json) as Record<string, unknown>;
      if (typeof cost.extraTokens === "number" && Number.isFinite(cost.extraTokens)) evaluationExtraTokens += cost.extraTokens;
    } catch {
      // ignore
    }
  }
  const appEvals = db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(ok), 0) AS passed FROM app_evaluations").get() as { total: number; passed: number };
  const artifacts = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM experience_artifacts").get() as { count: number; bytes: number };
  const integrity = verifyExperienceArtifacts();
  const validatedLessons = (knowledgeByStatus.validated ?? 0) + (knowledgeByStatus.promoted ?? 0);
  const learningTokensTotal = retrieval.tokens + evaluationExtraTokens;
  return {
    executionCount: experiences.length,
    executionsSuccess: experiences.filter((exp) => exp.status === "success").length,
    executionsFailed: experiences.filter((exp) => exp.status !== "success" && exp.status !== "running").length,
    captureOverheadMs: {
      total: captureOverhead,
      average: captureCount === 0 ? 0 : captureOverhead / captureCount,
    },
    executionTokens,
    analysisCount: analyses.total ?? 0,
    analysesDeterministic: analyses.det ?? 0,
    analysesModel: (analyses.total ?? 0) - (analyses.det ?? 0),
    knowledgeByStatus,
    knowledgeByScope,
    retrievalCount: retrieval.count,
    retrievalTokens: retrieval.tokens,
    averageRetrievalTokens: retrieval.count === 0 ? 0 : retrieval.tokens / retrieval.count,
    evaluationCount: evaluations.length,
    evaluationExtraTokens,
    appEvaluationCount: appEvals.total ?? 0,
    appEvaluationsPassed: appEvals.passed ?? 0,
    artifactCount: artifacts.count,
    artifactBytes: artifacts.bytes,
    artifactIntegrityFailures: integrity.failed.length,
    validatedLessons,
    learningTokensTotal,
    tokensPerValidatedLesson: validatedLessons === 0 ? null : learningTokensTotal / validatedLessons,
  };
}
