/**
 * R-008 Phase 4 research-harness contracts (pure, deterministic).
 *
 * Implements the deterministic parts of docs/experiments/R-008-contracts.md:
 *   - decision-impact classification (rules R1-R5) and validation
 *   - blocking predicate for statements/recommendations
 *   - canonical approved-spec digest sealing/verification
 *
 * Research-harness code only. Not wired into the VEYRA app or worker pipeline.
 */
import { digestCanonicalJson } from "../../lib/decision-state-primitives";

export const R008_CONTRACTS_VERSION = "r008-contracts-1";
export const R008_CLASSIFICATION_VERSION = "r008-class-1";
export const R008_PROVENANCE_VERSION = "r008-prov-1";
export const R008_SPEC_SCHEMA_VERSION = "r008-spec-1";

export const TOUCH_FLAGS = [
  "capability_add",
  "capability_modify",
  "capability_removal",
  "capability_replace",
  "entity_model",
  "workflow",
  "rule",
  "navigation",
  "dashboard",
  "presentation",
  "money",
  "legal_compliance",
  "safety",
  "access_control",
  "destructive_data",
  "external_integration",
] as const;
export type TouchFlag = (typeof TOUCH_FLAGS)[number];

export const BASELINE_IMPACT_VALUES = [
  "new_capability",
  "modify_capability",
  "retain",
  "replace",
  "remove_capability",
  "presentation_only",
] as const;
export type BaselineImpact = (typeof BASELINE_IMPACT_VALUES)[number];

export const DECISION_CLASSES = [
  "low_impact_reversible",
  "consequential_clarifiable",
  "high_impact_irreversible",
] as const;
export type DecisionClass = (typeof DECISION_CLASSES)[number];

export const STATEMENT_KINDS = ["confirmed", "recommended", "inferred", "unresolved"] as const;
export type StatementKind = (typeof STATEMENT_KINDS)[number];

export const RECOMMENDATION_STATUSES = [
  "proposed",
  "confirmed",
  "modified",
  "rejected",
  "adopted_low_impact",
  "deferred_assumption",
  "superseded",
] as const;
export type RecommendationStatus = (typeof RECOMMENDATION_STATUSES)[number];

export const HIGH_IMPACT_TOUCH_FLAGS = new Set<string>([
  "money",
  "legal_compliance",
  "safety",
  "access_control",
  "destructive_data",
  "external_integration",
]);

export const CONSEQUENTIAL_TOUCH_FLAGS = new Set<string>([
  "capability_add",
  "entity_model",
  "workflow",
  "rule",
  "navigation",
  "dashboard",
]);

const RULE_TOUCH_FLAGS = new Set<string>([
  ...HIGH_IMPACT_TOUCH_FLAGS,
  ...CONSEQUENTIAL_TOUCH_FLAGS,
  "capability_modify",
  "presentation",
  "capability_removal",
  "capability_replace",
]);

export interface ClassificationInput {
  touches?: unknown;
  baselineImpact?: unknown;
  reversibleWithoutDataLoss?: unknown;
  conflictsWithConfirmed?: unknown;
  decisionClass?: unknown;
}

export interface ClassificationResult {
  decisionClass: DecisionClass;
  rule: "R1" | "R2" | "R3" | "R4" | "R5";
  rationale: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function classRank(cls: DecisionClass): number {
  return cls === "low_impact_reversible" ? 0 : cls === "consequential_clarifiable" ? 1 : 2;
}

function moreSevere(a: DecisionClass, b: DecisionClass): DecisionClass {
  return classRank(a) >= classRank(b) ? a : b;
}

export function isValidTouchList(value: unknown): value is TouchFlag[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && (TOUCH_FLAGS as readonly string[]).includes(item))
  );
}

export function isValidBaselineImpact(value: unknown): value is BaselineImpact {
  return typeof value === "string" && (BASELINE_IMPACT_VALUES as readonly string[]).includes(value);
}

export function isValidDecisionClass(value: unknown): value is DecisionClass {
  return typeof value === "string" && (DECISION_CLASSES as readonly string[]).includes(value);
}

/**
 * Recompute the decision class deterministically from touches + baselineImpact
 * using R1-R5 in contract order (first match wins).
 */
export function recomputeDecisionClass(input: ClassificationInput): ClassificationResult {
  if (!isValidTouchList(input.touches)) {
    return {
      decisionClass: "consequential_clarifiable",
      rule: "R5",
      rationale: "Missing or invalid touches; fail-safe ask.",
    };
  }
  const touches = new Set(input.touches);
  const baselineImpact = isValidBaselineImpact(input.baselineImpact)
    ? input.baselineImpact
    : undefined;

  if (
    touches.has("capability_removal") ||
    touches.has("capability_replace") ||
    baselineImpact === "remove_capability" ||
    baselineImpact === "replace"
  ) {
    return {
      decisionClass: "high_impact_irreversible",
      rule: "R1",
      rationale: "Removes or replaces a baseline capability or confirmed requirement.",
    };
  }

  for (const flag of touches) {
    if (HIGH_IMPACT_TOUCH_FLAGS.has(flag)) {
      return {
        decisionClass: "high_impact_irreversible",
        rule: "R2",
        rationale: `Touches high-impact flag ${flag}.`,
      };
    }
  }

  for (const flag of touches) {
    if (CONSEQUENTIAL_TOUCH_FLAGS.has(flag)) {
      return {
        decisionClass: "consequential_clarifiable",
        rule: "R3",
        rationale: `Touches consequential flag ${flag}.`,
      };
    }
  }

  const onlyPresentation = [...touches].every((flag) => flag === "presentation");
  if (onlyPresentation) {
    return {
      decisionClass: "low_impact_reversible",
      rule: "R4",
      rationale: "Presentation-only or empty touches; no stored data, field, permission, or money behavior change.",
    };
  }

  return {
    decisionClass: "consequential_clarifiable",
    rule: "R5",
    rationale: "Touches cannot be classified deterministically; fail-safe ask.",
  };
}

export interface ClassificationValidation {
  ok: boolean;
  errors: string[];
  effectiveClass: DecisionClass;
  recomputed: ClassificationResult;
  emittedClass: DecisionClass | null;
}

/**
 * Validate an emitted recommendation classification against the deterministic
 * rules. Mismatches are rejected and treated as consequential at minimum;
 * low-impact items must carry the required reversibility assertions.
 */
export function validateRecommendationClassification(
  input: ClassificationInput
): ClassificationValidation {
  const errors: string[] = [];
  const recomputed = recomputeDecisionClass(input);
  const emittedClass = isValidDecisionClass(input.decisionClass)
    ? input.decisionClass
    : null;

  if (!isValidTouchList(input.touches)) {
    errors.push("INVALID_TOUCHES: touches must be an array of valid R-008 touch flags");
  }
  if (!isValidBaselineImpact(input.baselineImpact)) {
    errors.push("INVALID_BASELINE_IMPACT: baselineImpact must be a contract value");
  }
  if (!emittedClass) {
    errors.push("MISSING_OR_INVALID_DECISION_CLASS: decisionClass must be a contract value");
  } else if (emittedClass !== recomputed.decisionClass) {
    errors.push(
      `R008_CLASS_MISMATCH: emitted ${emittedClass} but deterministic rule ${recomputed.rule} yields ${recomputed.decisionClass}`
    );
  }

  let effectiveClass: DecisionClass =
    emittedClass === null
      ? moreSevere(recomputed.decisionClass, "consequential_clarifiable")
      : moreSevere(emittedClass, recomputed.decisionClass);

  const declaredLow =
    emittedClass === "low_impact_reversible" || recomputed.decisionClass === "low_impact_reversible";
  if (declaredLow) {
    const assertionsOk =
      input.reversibleWithoutDataLoss === true && input.conflictsWithConfirmed === false;
    if (!assertionsOk) {
      errors.push(
        "LOW_IMPACT_ASSERTION_REQUIRED: low-impact items require reversibleWithoutDataLoss=true and conflictsWithConfirmed=false"
      );
      effectiveClass = moreSevere(effectiveClass, "consequential_clarifiable");
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    effectiveClass,
    recomputed,
    emittedClass,
  };
}

export interface StatementLike {
  id?: string;
  statementKind?: unknown;
  decisionClass?: unknown;
  status?: unknown;
  /** True when an inferred item was explicitly accepted as a non-blocking assumption under 1.4. */
  acceptedAsNonBlockingAssumption?: unknown;
  /** True when the item belongs to a conflict group that has a blocking member. */
  conflictGroupHasBlockingMember?: unknown;
}

/**
 * Blocking predicate from R-008 contracts section 1.3. The caller is
 * responsible for populating conflictGroupHasBlockingMember from the
 * research artifact's conflict groups.
 */
export function isBlockingStatement(record: StatementLike): boolean {
  if (record.conflictGroupHasBlockingMember === true) return true;
  if (record.statementKind === "unresolved") return true;
  if (record.statementKind === "inferred" && record.acceptedAsNonBlockingAssumption !== true) {
    return true;
  }
  if (record.statementKind === "recommended" || record.statementKind === undefined) {
    const cls =
      record.decisionClass === "high_impact_irreversible" ||
      record.decisionClass === "consequential_clarifiable"
        ? record.decisionClass
        : null;
    const status =
      record.status === undefined || record.status === "proposed" ? "proposed" : String(record.status);
    if (cls !== null && status === "proposed") return true;
  }
  return false;
}

export function blockingStatements(records: StatementLike[]): StatementLike[] {
  return records.filter((record) => isBlockingStatement(record));
}

function cloneJsonObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(`${label} must be a plain JSON object`);
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

/**
 * Canonical approved-spec digest per R-008 contracts section 3.2: R-005-style
 * canonical digest over the specification body, excluding `specDigest` and
 * `approvalRecord.approvedSpecDigest`. The approval record then signs the
 * digest by reference and both carry the same `sha256:<64 hex>` value.
 */
export function computeApprovedSpecDigest(spec: Record<string, unknown>): string {
  const body = cloneJsonObject(spec, "approved spec");
  delete body.specDigest;
  if (isPlainObject(body.approvalRecord)) {
    delete body.approvalRecord.approvedSpecDigest;
  }
  return digestCanonicalJson(body);
}

export function sealApprovedSpec(
  spec: Record<string, unknown>
): Record<string, unknown> & { specDigest: string } {
  const digest = computeApprovedSpecDigest(spec);
  const sealed = cloneJsonObject(spec, "approved spec");
  sealed.specDigest = digest;
  if (isPlainObject(sealed.approvalRecord)) {
    sealed.approvalRecord = { ...sealed.approvalRecord, approvedSpecDigest: digest };
  }
  return sealed as Record<string, unknown> & { specDigest: string };
}

export function verifyApprovedSpecDigest(spec: Record<string, unknown>): boolean {
  if (typeof spec.specDigest !== "string" || !spec.specDigest.startsWith("sha256:")) return false;
  if (
    isPlainObject(spec.approvalRecord) &&
    spec.approvalRecord.approvedSpecDigest !== undefined &&
    spec.approvalRecord.approvedSpecDigest !== spec.specDigest
  ) {
    return false;
  }
  try {
    return computeApprovedSpecDigest(spec) === spec.specDigest;
  } catch {
    return false;
  }
}
