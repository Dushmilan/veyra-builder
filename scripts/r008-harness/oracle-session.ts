/**
 * R-008 Phase 4 oracle session wrapper.
 *
 * Wraps the frozen deterministic oracle implementation (scripts/r008-oracle.ts)
 * with:
 *   - arm guard (Arm A must never contact the oracle)
 *   - question/round budgets from protocol section 8
 *   - verbatim JSONL interaction logging (protocol section 5.4)
 *   - M12 burden accounting (calls, gaps, duplicates, statuses, rounds)
 *
 * The oracle itself is untouched; its pinned implementation hash remains valid.
 */
import {
  answerQuestion,
  loadDossier,
  logInteraction,
  normalizeText,
  respondToChangeRequest,
  respondToRecommendation,
  type Dossier,
  type OracleChangeRequest,
  type OracleRecommendation,
  type OracleResponse,
} from "../r008-oracle";
import type { DecisionClass } from "./contracts";

export type R008Arm = "A" | "B" | "C";

export const R008_MAX_ORACLE_CALLS = 15;
export const R008_MAX_CLARIFICATION_ROUNDS = 3;

export type OracleBudgetErrorCode =
  | "R008_ORACLE_QUESTION_LIMIT"
  | "R008_CLARIFICATION_ROUND_LIMIT";

export class OracleBudgetExceededError extends Error {
  readonly code: OracleBudgetErrorCode;
  constructor(code: OracleBudgetErrorCode, message: string) {
    super(message);
    this.name = "OracleBudgetExceededError";
    this.code = code;
  }
}

export interface OracleSessionOptions {
  dossierPath: string;
  logPath: string;
  runId: string;
  arm: R008Arm;
  businessId: string;
  /** Optional pinned dossier file sha256 (hex or sha256:<hex>). */
  expectedDossierSha256?: string;
  maxOracleCalls?: number;
  maxClarificationRounds?: number;
}

export interface OracleCallMeta {
  decisionClass?: DecisionClass | string;
  /** Explicit low-impact classification for M12 burden accounting. */
  lowImpact?: boolean;
  round?: number;
}

export interface OracleSessionMetrics {
  totalOracleCalls: number;
  questionCalls: number;
  decisionCalls: number;
  lowImpactQuestionsAsked: number;
  consequentialHighImpactQuestionsAsked: number;
  duplicateQuestionCount: number;
  duplicateQuestionRate: number;
  clarificationRounds: number;
  answerStatusCounts: Record<string, number>;
  decisionOutcomeCounts: Record<string, number>;
  oracleGapCount: number;
  oracleGapRate: number;
  decisionUnknownRequiresConfirmationCount: number;
  burdenFailures: string[];
  maxOracleCalls: number;
  maxClarificationRounds: number;
}

function normalizedDecisionKey(request: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ["topic", "title", "recommendation", "description", "summary", "name"]) {
    const value = request[key];
    if (typeof value === "string" && value.trim()) parts.push(value.trim());
  }
  return normalizeText(parts.join(" ")) || normalizeText(JSON.stringify(request));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class OracleSession {
  readonly dossier: Dossier;
  readonly dossierSha256: string;
  readonly logPath: string;
  readonly arm: R008Arm;
  readonly businessId: string;
  private readonly runId: string;
  private readonly maxOracleCalls: number;
  private readonly maxClarificationRounds: number;

  private calls = 0;
  private questionCalls = 0;
  private decisionCalls = 0;
  private lowImpactQuestions = 0;
  private consequentialHighImpactQuestions = 0;
  private duplicateQuestions = 0;
  private rounds = 0;
  private gaps = 0;
  private decisionUnknownRequiresConfirmation = 0;
  private readonly seenQuestions = new Set<string>();
  private readonly answerStatusCounts: Record<string, number> = {};
  private readonly decisionOutcomeCounts: Record<string, number> = {};
  private readonly burdenFailures: string[] = [];

  constructor(options: OracleSessionOptions) {
    if (options.arm === "A") {
      throw new Error("R-008 Arm A must not contact the customer oracle");
    }
    const loaded = loadDossier(options.dossierPath);
    if (loaded.dossier.schemaVersion !== "r008-dossier-1") {
      throw new Error(`unsupported dossier schemaVersion ${JSON.stringify(loaded.dossier.schemaVersion)}`);
    }
    if (loaded.dossier.businessId !== options.businessId) {
      throw new Error(
        `dossier ${options.dossierPath} is for ${loaded.dossier.businessId}, not ${options.businessId}`
      );
    }
    if (options.expectedDossierSha256) {
      const expected = options.expectedDossierSha256.replace(/^sha256:/, "");
      if (loaded.sha256 !== expected) {
        throw new Error(
          `dossier ${options.dossierPath} sha256 ${loaded.sha256} does not match pinned ${expected}`
        );
      }
    }
    this.dossier = loaded.dossier;
    this.dossierSha256 = loaded.sha256;
    this.logPath = options.logPath;
    this.arm = options.arm;
    this.businessId = options.businessId;
    this.runId = options.runId;
    this.maxOracleCalls = options.maxOracleCalls ?? R008_MAX_ORACLE_CALLS;
    this.maxClarificationRounds = options.maxClarificationRounds ?? R008_MAX_CLARIFICATION_ROUNDS;
  }

  private markBurden(code: string): void {
    if (!this.burdenFailures.includes(code)) this.burdenFailures.push(code);
  }

  private assertCallBudget(operation: string): void {
    if (this.calls >= this.maxOracleCalls) {
      this.markBurden("oracle_question_limit_exceeded");
      throw new OracleBudgetExceededError(
        "R008_ORACLE_QUESTION_LIMIT",
        `oracle call budget ${this.maxOracleCalls} exceeded while attempting ${operation}`
      );
    }
  }

  /** Start the next clarification round; fails closed after the configured maximum. */
  beginClarificationRound(): number {
    if (this.rounds >= this.maxClarificationRounds) {
      this.markBurden("clarification_round_limit_exceeded");
      throw new OracleBudgetExceededError(
        "R008_CLARIFICATION_ROUND_LIMIT",
        `clarification round limit ${this.maxClarificationRounds} exceeded`
      );
    }
    this.rounds += 1;
    return this.rounds;
  }

  private appendLog(
    operation: string,
    rawRequest: unknown,
    normalizedKey: string,
    matchMethod: string,
    response: OracleResponse
  ): void {
    const matchedEntryIds =
      response.matchedEntryIds ?? (response.matchedEntryId ? [response.matchedEntryId] : []);
    logInteraction(this.logPath, {
      runId: this.runId,
      arm: this.arm,
      businessId: this.businessId,
      operation,
      rawRequest,
      normalizedKey,
      matchMethod,
      matchedEntryIds,
      response,
      dossierSha256: this.dossierSha256,
      loggedAt: new Date().toISOString(),
    });
  }

  askQuestion(question: string, meta: OracleCallMeta = {}): OracleResponse {
    this.assertCallBudget("answer_question");
    this.calls += 1;
    this.questionCalls += 1;
    const normalizedKey = normalizeText(question);
    if (this.seenQuestions.has(normalizedKey)) this.duplicateQuestions += 1;
    else this.seenQuestions.add(normalizedKey);

    const lowImpact =
      meta.lowImpact === true || meta.decisionClass === "low_impact_reversible";
    if (lowImpact) this.lowImpactQuestions += 1;
    else this.consequentialHighImpactQuestions += 1;

    const response = answerQuestion(this.dossier, question);
    const status = response.status ?? "unknown";
    this.answerStatusCounts[status] = (this.answerStatusCounts[status] ?? 0) + 1;
    if (response.gap === true) this.gaps += 1;
    this.appendLog(
      "answer_question",
      question,
      normalizedKey,
      response.method ?? "none",
      response
    );
    return response;
  }

  respondToRecommendation(
    recommendation: OracleRecommendation,
    meta: OracleCallMeta = {}
  ): OracleResponse {
    this.assertCallBudget("respond_to_recommendation");
    this.calls += 1;
    this.decisionCalls += 1;
    if (meta.lowImpact === true || meta.decisionClass === "low_impact_reversible") {
      this.lowImpactQuestions += 1;
    }
    const request = recommendation as unknown as Record<string, unknown>;
    const normalizedKey = normalizedDecisionKey(request);
    const response = respondToRecommendation(this.dossier, recommendation);
    const outcome = response.outcome ?? "unknown_requires_confirmation";
    this.decisionOutcomeCounts[outcome] = (this.decisionOutcomeCounts[outcome] ?? 0) + 1;
    if (outcome === "unknown_requires_confirmation") {
      this.decisionUnknownRequiresConfirmation += 1;
    }
    this.appendLog(
      "respond_to_recommendation",
      recommendation,
      normalizedKey,
      response.policyApplied ?? "none",
      response
    );
    return response;
  }

  respondToChangeRequest(
    changeRequest: OracleChangeRequest,
    meta: OracleCallMeta = {}
  ): OracleResponse {
    this.assertCallBudget("respond_to_change_request");
    this.calls += 1;
    this.decisionCalls += 1;
    if (meta.lowImpact === true || meta.decisionClass === "low_impact_reversible") {
      this.lowImpactQuestions += 1;
    }
    const request = changeRequest as unknown as Record<string, unknown>;
    const normalizedKey = normalizedDecisionKey(request);
    const response = respondToChangeRequest(this.dossier, changeRequest);
    const outcome = response.outcome ?? "unknown_requires_confirmation";
    this.decisionOutcomeCounts[outcome] = (this.decisionOutcomeCounts[outcome] ?? 0) + 1;
    if (outcome === "unknown_requires_confirmation") {
      this.decisionUnknownRequiresConfirmation += 1;
    }
    this.appendLog(
      "respond_to_change_request",
      changeRequest,
      normalizedKey,
      response.policyApplied ?? "none",
      response
    );
    return response;
  }

  getMetrics(): OracleSessionMetrics {
    const questionDenominator = this.questionCalls;
    return {
      totalOracleCalls: this.calls,
      questionCalls: this.questionCalls,
      decisionCalls: this.decisionCalls,
      lowImpactQuestionsAsked: this.lowImpactQuestions,
      consequentialHighImpactQuestionsAsked: this.consequentialHighImpactQuestions,
      duplicateQuestionCount: this.duplicateQuestions,
      duplicateQuestionRate:
        questionDenominator === 0 ? 0 : this.duplicateQuestions / questionDenominator,
      clarificationRounds: this.rounds,
      answerStatusCounts: { ...this.answerStatusCounts },
      decisionOutcomeCounts: { ...this.decisionOutcomeCounts },
      oracleGapCount: this.gaps,
      oracleGapRate: questionDenominator === 0 ? 0 : this.gaps / questionDenominator,
      decisionUnknownRequiresConfirmationCount: this.decisionUnknownRequiresConfirmation,
      burdenFailures: [...this.burdenFailures],
      maxOracleCalls: this.maxOracleCalls,
      maxClarificationRounds: this.maxClarificationRounds,
    };
  }
}

/** Build a default session log record check helper for callers/tests. */
export function isOracleResponseForArm(response: OracleResponse, businessId: string): boolean {
  return isPlainObject(response) && response.businessId === businessId;
}
