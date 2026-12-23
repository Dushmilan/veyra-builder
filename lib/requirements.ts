/**
 * Workstream B: structured requirement representation.
 *
 * A structured requirement captures the six dimensions of business intent
 * (intent, business context, expected behavior, scope, constraints,
 * acceptance criteria) as statements that carry their provenance. The
 * provenance is what keeps enrichment honest: an explicit or confirmed
 * statement is binding, inferred/baseline statements are hypotheses backed by
 * a reference to the collected context, and unresolved items must stay
 * visible instead of being silently decided by an agent.
 *
 * Everything here is pure storage/validation logic (no DB, no LLM), so it is
 * shared by the change-spec payload, the enrichment engine, and the pipeline
 * prompt formatter. Parsing is the enforcement point, same convention as
 * lib/specs.ts: unknown keys are dropped, malformed input throws.
 */

export const REQUIREMENT_SOURCES = [
  "explicit",
  "inferred",
  "baseline",
  "unresolved",
  "confirmed",
] as const;

export type RequirementSource = (typeof REQUIREMENT_SOURCES)[number];

export const REQUIREMENT_DIMENSIONS = [
  "intent",
  "businessContext",
  "expectedBehavior",
  "constraints",
  "acceptanceCriteria",
] as const;

export type RequirementDimension = (typeof REQUIREMENT_DIMENSIONS)[number];

export const REQUIREMENT_CLARIFICATION_STATUSES = ["open", "answered"] as const;

export type RequirementClarificationStatus = (typeof REQUIREMENT_CLARIFICATION_STATUSES)[number];

export const REQUIREMENT_LIMITS = {
  statementsPerDimension: 50,
  statementChars: 2_000,
  evidenceChars: 500,
  clarifications: 50,
  questionChars: 1_000,
  whyChars: 500,
  answerChars: 4_000,
  scopeItems: 50,
  scopeAreaChars: 100,
  clarificationIdChars: 64,
} as const;

export interface RequirementStatement {
  value: string;
  source: RequirementSource;
  /**
   * Reference into the collected context (e.g. `app-spec.entities.bookings`,
   * `brief.businessDescription`, `project-context.routes`). Required for
   * inferred/baseline statements so every hypothesis stays traceable.
   */
  evidence?: string;
}

export interface RequirementClarification {
  /** Stable id referenced by answer endpoints (`q1`, `reschedule-approval`, ...). */
  id: string;
  question: string;
  whyItMatters: string;
  /** Blocking questions must be answered before a pipeline run may start. */
  blocking: boolean;
  /** Dimension the confirmed answer belongs to (defaults to expectedBehavior). */
  dimension?: RequirementDimension;
  status: RequirementClarificationStatus;
  answer?: string;
  answeredAt?: string;
}

export interface RequirementScope {
  area?: string;
  pages: RequirementStatement[];
  entities: RequirementStatement[];
  workflows: RequirementStatement[];
}

export interface StructuredRequirement {
  intent: RequirementStatement[];
  businessContext: RequirementStatement[];
  expectedBehavior: RequirementStatement[];
  scope: RequirementScope;
  constraints: RequirementStatement[];
  acceptanceCriteria: RequirementStatement[];
  clarifications: RequirementClarification[];
}

const SOURCE_SET = new Set<string>(REQUIREMENT_SOURCES);
const DIMENSION_SET = new Set<string>(REQUIREMENT_DIMENSIONS);
const CLARIFICATION_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function emptyStructuredRequirement(): StructuredRequirement {
  return {
    intent: [],
    businessContext: [],
    expectedBehavior: [],
    scope: { pages: [], entities: [], workflows: [] },
    constraints: [],
    acceptanceCriteria: [],
    clarifications: [],
  };
}

function parseStatement(raw: unknown, where: string): RequirementStatement {
  if (!isRecord(raw)) throw new Error(`${where} must be an object`);
  if (typeof raw.value !== "string" || raw.value.trim().length === 0) {
    throw new Error(`${where}.value must be a non-empty string`);
  }
  const value = raw.value.trim();
  if (value.length > REQUIREMENT_LIMITS.statementChars) {
    throw new Error(`${where}.value exceeds ${REQUIREMENT_LIMITS.statementChars} characters`);
  }
  if (typeof raw.source !== "string" || !SOURCE_SET.has(raw.source)) {
    throw new Error(`${where}.source must be one of ${REQUIREMENT_SOURCES.join(", ")}`);
  }
  const source = raw.source as RequirementSource;
  let evidence: string | undefined;
  if (raw.evidence !== undefined && raw.evidence !== null) {
    if (typeof raw.evidence !== "string") throw new Error(`${where}.evidence must be a string`);
    const trimmed = raw.evidence.trim();
    if (trimmed.length > REQUIREMENT_LIMITS.evidenceChars) {
      throw new Error(`${where}.evidence exceeds ${REQUIREMENT_LIMITS.evidenceChars} characters`);
    }
    if (trimmed.length > 0) evidence = trimmed;
  }
  // Invariant: a hypothesis must point at the context it came from.
  if ((source === "baseline" || source === "inferred") && evidence === undefined) {
    throw new Error(`${where}.evidence is required for source ${JSON.stringify(source)}`);
  }
  const out: RequirementStatement = { value, source };
  if (evidence !== undefined) out.evidence = evidence;
  return out;
}

function parseStatementList(raw: unknown, where: string, limit: number): RequirementStatement[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`${where} must be an array`);
  if (raw.length > limit) throw new Error(`${where} exceeds ${limit} items`);
  return raw.map((item, i) => parseStatement(item, `${where}[${i}]`));
}

function parseScope(raw: unknown): RequirementScope {
  const out: RequirementScope = { pages: [], entities: [], workflows: [] };
  if (raw === undefined || raw === null) return out;
  if (!isRecord(raw)) throw new Error("requirement.scope must be an object");
  if (raw.area !== undefined && raw.area !== null) {
    if (typeof raw.area !== "string") throw new Error("requirement.scope.area must be a string");
    const area = raw.area.trim();
    if (area.length > REQUIREMENT_LIMITS.scopeAreaChars) {
      throw new Error(`requirement.scope.area exceeds ${REQUIREMENT_LIMITS.scopeAreaChars} characters`);
    }
    if (area.length > 0) out.area = area;
  }
  out.pages = parseStatementList(raw.pages, "requirement.scope.pages", REQUIREMENT_LIMITS.scopeItems);
  out.entities = parseStatementList(raw.entities, "requirement.scope.entities", REQUIREMENT_LIMITS.scopeItems);
  out.workflows = parseStatementList(raw.workflows, "requirement.scope.workflows", REQUIREMENT_LIMITS.scopeItems);
  return out;
}

function parseClarification(raw: unknown, where: string): RequirementClarification {
  if (!isRecord(raw)) throw new Error(`${where} must be an object`);
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`${where}.id must be a non-empty string`);
  }
  const id = raw.id.trim();
  if (
    id.length > REQUIREMENT_LIMITS.clarificationIdChars ||
    !CLARIFICATION_ID_RE.test(id)
  ) {
    throw new Error(`${where}.id must match ${CLARIFICATION_ID_RE}`);
  }
  if (typeof raw.question !== "string" || raw.question.trim().length === 0) {
    throw new Error(`${where}.question must be a non-empty string`);
  }
  const question = raw.question.trim();
  if (question.length > REQUIREMENT_LIMITS.questionChars) {
    throw new Error(`${where}.question exceeds ${REQUIREMENT_LIMITS.questionChars} characters`);
  }
  if (typeof raw.whyItMatters !== "string" || raw.whyItMatters.trim().length === 0) {
    throw new Error(`${where}.whyItMatters must be a non-empty string`);
  }
  const whyItMatters = raw.whyItMatters.trim();
  if (whyItMatters.length > REQUIREMENT_LIMITS.whyChars) {
    throw new Error(`${where}.whyItMatters exceeds ${REQUIREMENT_LIMITS.whyChars} characters`);
  }
  if (typeof raw.blocking !== "boolean") throw new Error(`${where}.blocking must be a boolean`);
  let dimension: RequirementDimension | undefined;
  if (raw.dimension !== undefined && raw.dimension !== null) {
    if (typeof raw.dimension !== "string" || !DIMENSION_SET.has(raw.dimension)) {
      throw new Error(`${where}.dimension must be one of ${REQUIREMENT_DIMENSIONS.join(", ")}`);
    }
    dimension = raw.dimension as RequirementDimension;
  }
  if (
    typeof raw.status !== "string" ||
    !(REQUIREMENT_CLARIFICATION_STATUSES as readonly string[]).includes(raw.status)
  ) {
    throw new Error(`${where}.status must be one of ${REQUIREMENT_CLARIFICATION_STATUSES.join(", ")}`);
  }
  const status = raw.status as RequirementClarificationStatus;
  const out: RequirementClarification = {
    id,
    question,
    whyItMatters,
    blocking: raw.blocking,
    status,
  };
  if (dimension !== undefined) out.dimension = dimension;
  if (status === "answered") {
    if (typeof raw.answer !== "string" || raw.answer.trim().length === 0) {
      throw new Error(`${where}.answer must be a non-empty string when status is answered`);
    }
    const answer = raw.answer.trim();
    if (answer.length > REQUIREMENT_LIMITS.answerChars) {
      throw new Error(`${where}.answer exceeds ${REQUIREMENT_LIMITS.answerChars} characters`);
    }
    if (raw.answeredAt !== undefined && raw.answeredAt !== null && typeof raw.answeredAt !== "string") {
      throw new Error(`${where}.answeredAt must be a string`);
    }
    out.answer = answer;
    if (typeof raw.answeredAt === "string" && raw.answeredAt.trim().length > 0) {
      out.answeredAt = raw.answeredAt.trim();
    }
  }
  return out;
}

function parseClarifications(raw: unknown): RequirementClarification[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("requirement.clarifications must be an array");
  if (raw.length > REQUIREMENT_LIMITS.clarifications) {
    throw new Error(`requirement.clarifications exceeds ${REQUIREMENT_LIMITS.clarifications} items`);
  }
  const seen = new Set<string>();
  return raw.map((item, i) => {
    const parsed = parseClarification(item, `requirement.clarifications[${i}]`);
    if (seen.has(parsed.id)) {
      throw new Error(`requirement.clarifications duplicates id ${JSON.stringify(parsed.id)}`);
    }
    seen.add(parsed.id);
    return parsed;
  });
}

/**
 * Validate and canonicalize a structured requirement. Throws a clear Error on
 * the first problem; never silently repairs provenance.
 */
export function parseStructuredRequirement(raw: unknown): StructuredRequirement {
  if (!isRecord(raw)) throw new Error("requirement must be an object");
  const limit = REQUIREMENT_LIMITS.statementsPerDimension;
  return {
    intent: parseStatementList(raw.intent, "requirement.intent", limit),
    businessContext: parseStatementList(raw.businessContext, "requirement.businessContext", limit),
    expectedBehavior: parseStatementList(
      raw.expectedBehavior,
      "requirement.expectedBehavior",
      limit
    ),
    scope: parseScope(raw.scope),
    constraints: parseStatementList(raw.constraints, "requirement.constraints", limit),
    acceptanceCriteria: parseStatementList(
      raw.acceptanceCriteria,
      "requirement.acceptanceCriteria",
      limit
    ),
    clarifications: parseClarifications(raw.clarifications),
  };
}

/** Clarifications that block implementation until answered. */
export function openBlockingClarifications(
  requirement: StructuredRequirement
): RequirementClarification[] {
  return requirement.clarifications.filter((c) => c.blocking && c.status === "open");
}

export function hasOpenBlockingClarification(requirement: StructuredRequirement): boolean {
  return openBlockingClarifications(requirement).length > 0;
}

function statementsOf(
  requirement: StructuredRequirement,
  dimension: RequirementDimension
): RequirementStatement[] {
  return requirement[dimension];
}

function withDimensionStatements(
  requirement: StructuredRequirement,
  dimension: RequirementDimension,
  statements: RequirementStatement[]
): StructuredRequirement {
  return { ...requirement, [dimension]: statements };
}

/**
 * Record a customer answer to one clarification. The clarification becomes
 * `answered` and, when it names a dimension, the answer is appended as a
 * `confirmed` statement with evidence pointing at the clarification — so the
 * analyzer can distinguish a customer-confirmed fact from anything inferred.
 *
 * Returns a new object; throws when the clarification is unknown, already
 * answered, or the answer is empty.
 */
export function answerRequirementClarification(
  requirement: StructuredRequirement,
  clarificationId: string,
  answer: string,
  answeredAt: string
): StructuredRequirement {
  const trimmed = typeof answer === "string" ? answer.trim() : "";
  if (trimmed.length === 0) throw new Error("clarification answer must not be empty");
  if (trimmed.length > REQUIREMENT_LIMITS.answerChars) {
    throw new Error(
      `clarification answer exceeds ${REQUIREMENT_LIMITS.answerChars} characters`
    );
  }
  const index = requirement.clarifications.findIndex((c) => c.id === clarificationId);
  if (index === -1) {
    throw new Error(`unknown clarification ${JSON.stringify(clarificationId)}`);
  }
  const current = requirement.clarifications[index];
  if (current.status === "answered") {
    throw new Error(`clarification ${JSON.stringify(clarificationId)} is already answered`);
  }
  const answered: RequirementClarification = {
    ...current,
    status: "answered",
    answer: trimmed,
    answeredAt,
  };
  const clarifications = requirement.clarifications.slice();
  clarifications[index] = answered;
  let next: StructuredRequirement = { ...requirement, clarifications };
  const dimension = current.dimension ?? "expectedBehavior";
  const statement: RequirementStatement = {
    value: trimmed,
    source: "confirmed",
    evidence: `clarification:${current.id}`,
  };
  next = withDimensionStatements(next, dimension, [
    ...statementsOf(next, dimension),
    statement,
  ]);
  return next;
}
