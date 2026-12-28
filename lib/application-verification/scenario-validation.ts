import type { DomainModel } from "../domain-architecture/domain-model";
import { canonicalJson, sha256Hex } from "../learning/util";
import {
  SCENARIO_KINDS,
  SCENARIO_SCHEMA,
  SCENARIO_SCHEMA_VERSION,
  type Scenario,
  type ScenarioActor,
  type ScenarioValidationIssue,
  type ScenarioValidationResult,
  type StateAssertion,
} from "./contracts";

export type ScenarioValidationMode = "structural" | "execution" | "gate";

export interface ScenarioValidationOptions {
  domain?: DomainModel | null;
  mode?: ScenarioValidationMode;
}

const SCENARIO_KEYS = new Set([
  "schema",
  "schemaVersion",
  "id",
  "version",
  "domain",
  "title",
  "objective",
  "kind",
  "executionMode",
  "severity",
  "actors",
  "preconditions",
  "initialData",
  "steps",
  "expectedState",
  "unchangedState",
  "expectedUi",
  "businessInvariants",
  "negativeConditions",
  "evidenceRequirements",
  "traceability",
  "provenance",
  "unresolvedExpectations",
]);

const STATE_ASSERTION_KINDS = new Set([
  "entity_exists",
  "entity_absent",
  "record_count",
  "field_equals",
  "relationship",
  "workflow_state",
  "state_transition",
  "unchanged",
]);

const TARGET_KEYS = ["role", "name", "label", "text", "navigation", "path"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function push(issues: ScenarioValidationIssue[], code: string, path: string, message: string): void {
  issues.push({ code, path, message });
}

function validateTarget(value: unknown, path: string, issues: ScenarioValidationIssue[]): void {
  if (!isRecord(value)) {
    push(issues, "INVALID_TARGET", path, "semantic target must be an object");
    return;
  }
  const keys = TARGET_KEYS.filter((key) => nonEmpty(value[key]));
  if (keys.length === 0) {
    push(issues, "EMPTY_TARGET", path, "semantic target needs role, name, label, text, navigation, or path");
  }
}

function validateStateAssertion(
  value: unknown,
  path: string,
  issues: ScenarioValidationIssue[]
): value is StateAssertion {
  if (!isRecord(value)) {
    push(issues, "INVALID_STATE_ASSERTION", path, "state assertion must be an object");
    return false;
  }
  const kind = value.kind;
  if (typeof kind !== "string" || !STATE_ASSERTION_KINDS.has(kind)) {
    push(issues, "INVALID_STATE_ASSERTION_KIND", path, "unknown state assertion kind");
    return false;
  }
  if (!nonEmpty(value.id)) push(issues, "MISSING_ASSERTION_ID", `${path}.id`, "assertion id is required");
  if (!nonEmpty(value.description)) {
    push(issues, "MISSING_ASSERTION_DESCRIPTION", `${path}.description`, "description is required");
  }
  if (!nonEmpty(value.entity)) push(issues, "MISSING_ASSERTION_ENTITY", `${path}.entity`, "entity is required");
  if (!isRecord(value.match)) {
    push(issues, "MISSING_ASSERTION_MATCH", `${path}.match`, "match selector must be an object");
  }
  switch (kind) {
    case "entity_exists":
      if (value.count !== undefined && (!Number.isInteger(value.count) || (value.count as number) < 1)) {
        push(issues, "INVALID_EXPECTED_COUNT", `${path}.count`, "count must be a positive integer");
      }
      break;
    case "record_count":
      if (!Number.isInteger(value.equals) || (value.equals as number) < 0) {
        push(issues, "INVALID_EXPECTED_COUNT", `${path}.equals`, "equals must be a non-negative integer");
      }
      break;
    case "field_equals":
      if (!nonEmpty(value.field)) push(issues, "MISSING_FIELD", `${path}.field`, "field is required");
      if (!("value" in value)) push(issues, "MISSING_EXPECTED_VALUE", `${path}.value`, "value is required");
      break;
    case "relationship":
      if (!nonEmpty(value.field)) push(issues, "MISSING_FIELD", `${path}.field`, "field is required");
      if (!nonEmpty(value.targetEntity)) {
        push(issues, "MISSING_TARGET_ENTITY", `${path}.targetEntity`, "targetEntity is required");
      }
      if (!isRecord(value.targetMatch)) {
        push(issues, "MISSING_TARGET_MATCH", `${path}.targetMatch`, "targetMatch must be an object");
      }
      break;
    case "workflow_state":
    case "state_transition":
      if (!nonEmpty(value.field)) push(issues, "MISSING_FIELD", `${path}.field`, "field is required");
      if (kind === "workflow_state" && typeof value.equals !== "string") {
        push(issues, "MISSING_EXPECTED_STATE", `${path}.equals`, "equals must be a string");
      }
      if (kind === "state_transition") {
        if (typeof value.from !== "string" || typeof value.to !== "string") {
          push(issues, "MISSING_TRANSITION_STATES", path, "from and to must be strings");
        }
      }
      break;
    case "unchanged":
      if (value.fields !== undefined && !isStringArray(value.fields)) {
        push(issues, "INVALID_FIELDS", `${path}.fields`, "fields must be a string array");
      }
      break;
  }
  return true;
}

function validateActor(value: unknown, path: string, issues: ScenarioValidationIssue[]): value is ScenarioActor {
  if (!isRecord(value)) {
    push(issues, "INVALID_ACTOR", path, "actor must be an object");
    return false;
  }
  if (!nonEmpty(value.id)) push(issues, "MISSING_ACTOR_ID", `${path}.id`, "actor id is required");
  if (!nonEmpty(value.role)) push(issues, "MISSING_ACTOR_ROLE", `${path}.role`, "actor role is required");
  if (!isStringArray(value.permissions)) {
    push(issues, "INVALID_ACTOR_PERMISSIONS", `${path}.permissions`, "permissions must be a string array");
  }
  return true;
}

function validateStep(value: unknown, path: string, actorIds: Set<string>, issues: ScenarioValidationIssue[]): string | null {
  if (!isRecord(value)) {
    push(issues, "INVALID_STEP", path, "step must be an object");
    return null;
  }
  const id = nonEmpty(value.id) ? value.id : null;
  if (!id) push(issues, "MISSING_STEP_ID", `${path}.id`, "step id is required");
  if (!nonEmpty(value.actor) || !actorIds.has(value.actor)) {
    push(issues, "UNKNOWN_STEP_ACTOR", `${path}.actor`, "step actor must reference a declared actor");
  }
  if (!nonEmpty(value.intent)) push(issues, "MISSING_STEP_INTENT", `${path}.intent`, "intent is required");
  if (value.expect !== undefined && value.expect !== "completed" && value.expect !== "rejected") {
    push(issues, "INVALID_STEP_EXPECTATION", `${path}.expect`, "expect must be completed or rejected");
  }
  if (!isRecord(value.action) || !nonEmpty(value.action.type)) {
    push(issues, "INVALID_STEP_ACTION", `${path}.action`, "action with type is required");
    return id;
  }
  const action = value.action;
  switch (action.type) {
    case "navigate":
    case "activate":
      validateTarget(action.target, `${path}.action.target`, issues);
      break;
    case "fill":
    case "select":
      validateTarget(action.target, `${path}.action.target`, issues);
      if (action.value === undefined) push(issues, "MISSING_ACTION_VALUE", `${path}.action.value`, "value is required");
      break;
    case "agent_task":
      if (!nonEmpty(action.task)) push(issues, "MISSING_AGENT_TASK", `${path}.action.task`, "task is required");
      break;
    case "attempt_operation":
      if (!nonEmpty(action.operation)) {
        push(issues, "MISSING_OPERATION", `${path}.action.operation`, "operation is required");
      }
      break;
    default:
      push(issues, "UNKNOWN_ACTION", `${path}.action.type`, `unsupported action type ${String(action.type)}`);
  }
  return id;
}

function domainRefs(
  domain: DomainModel,
  refs: unknown,
  path: string,
  issues: ScenarioValidationIssue[]
): void {
  if (!isRecord(refs)) {
    push(issues, "INVALID_DOMAIN_REFS", path, "domainRefs must be an object");
    return;
  }
  const groups: Array<[string, string[]]> = [
    ["capabilities", domain.capabilities.map((item) => item.id)],
    ["entities", domain.entities.map((item) => item.id)],
    ["workflows", domain.workflows.map((item) => item.id)],
    ["rules", domain.rules.map((item) => item.id)],
    ["roles", domain.roles.map((item) => item.id)],
  ];
  for (const [key, known] of groups) {
    const values = refs[key];
    if (values === undefined) continue;
    if (!isStringArray(values)) {
      push(issues, "INVALID_DOMAIN_REF_LIST", `${path}.${key}`, `${key} must be a string array`);
      continue;
    }
    const allowed = new Set(known);
    for (const value of values) {
      if (!allowed.has(value)) {
        push(issues, "UNKNOWN_DOMAIN_REF", `${path}.${key}`, `unknown domain reference ${JSON.stringify(value)}`);
      }
    }
  }
}

function validateStateList(
  value: unknown,
  path: string,
  issues: ScenarioValidationIssue[],
  opts: { requireUnchanged?: boolean } = {}
): string[] {
  if (!Array.isArray(value)) {
    push(issues, "INVALID_ASSERTION_LIST", path, "must be an array");
    return [];
  }
  const ids: string[] = [];
  value.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (!validateStateAssertion(item, itemPath, issues)) return;
    if (nonEmpty(item.id)) ids.push(item.id);
    if (opts.requireUnchanged && (item as { kind?: unknown }).kind !== "unchanged") {
      push(issues, "EXPECTED_UNCHANGED_ASSERTION", itemPath, "unchangedState entries must use kind=unchanged");
    }
  });
  return ids;
}

/**
 * Validate a scenario before any candidate execution. In execution mode an
 * unreviewed or unresolved scenario is rejected, never turned into an
 * application failure.
 */
export function validateScenario(
  input: unknown,
  options: ScenarioValidationOptions = {}
): ScenarioValidationResult {
  const issues: ScenarioValidationIssue[] = [];
  const mode = options.mode ?? "execution";
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [{ code: "INVALID_SCENARIO", path: "$", message: "scenario must be an object" }],
      scenario: null,
      digest: null,
    };
  }

  for (const key of Object.keys(input)) {
    if (!SCENARIO_KEYS.has(key)) {
      push(issues, "UNKNOWN_SCENARIO_FIELD", `$.${key}`, "unknown scenario field");
    }
  }

  if (input.schema !== SCENARIO_SCHEMA) {
    push(issues, "UNSUPPORTED_SCENARIO_SCHEMA", "$.schema", `expected ${SCENARIO_SCHEMA}`);
  }
  if (input.schemaVersion !== SCENARIO_SCHEMA_VERSION) {
    push(issues, "UNSUPPORTED_SCENARIO_VERSION", "$.schemaVersion", `expected ${SCENARIO_SCHEMA_VERSION}`);
  }
  if (!nonEmpty(input.id) || !/^[a-z0-9][a-z0-9._-]*$/i.test(input.id)) {
    push(issues, "INVALID_SCENARIO_ID", "$.id", "id must be a stable identifier");
  }
  if (!nonEmpty(input.version)) push(issues, "MISSING_SCENARIO_VERSION", "$.version", "scenario version is required");
  if (!nonEmpty(input.domain)) push(issues, "MISSING_DOMAIN", "$.domain", "domain is required");
  if (!nonEmpty(input.title)) push(issues, "MISSING_TITLE", "$.title", "title is required");
  if (!nonEmpty(input.objective)) push(issues, "MISSING_OBJECTIVE", "$.objective", "objective is required");
  if (!SCENARIO_KINDS.includes(input.kind as (typeof SCENARIO_KINDS)[number])) {
    push(issues, "INVALID_SCENARIO_KIND", "$.kind", "unknown scenario kind");
  }
  if (input.executionMode !== "deterministic" && input.executionMode !== "agent") {
    push(issues, "INVALID_EXECUTION_MODE", "$.executionMode", "executionMode must be deterministic or agent");
  }
  if (!["critical", "high", "medium", "low"].includes(String(input.severity))) {
    push(issues, "INVALID_SEVERITY", "$.severity", "severity is invalid");
  }

  const actors = Array.isArray(input.actors) ? input.actors : [];
  if (!Array.isArray(input.actors) || actors.length === 0) {
    push(issues, "MISSING_ACTORS", "$.actors", "at least one actor is required");
  }
  const actorIds = new Set<string>();
  actors.forEach((actor, index) => {
    if (!validateActor(actor, `$.actors[${index}]`, issues)) return;
    if (actorIds.has(actor.id)) push(issues, "DUPLICATE_ACTOR", `$.actors[${index}].id`, "duplicate actor id");
    actorIds.add(actor.id);
  });

  if (!Array.isArray(input.preconditions)) {
    push(issues, "INVALID_PRECONDITIONS", "$.preconditions", "preconditions must be an array");
  } else {
    input.preconditions.forEach((pre, index) => {
      const path = `$.preconditions[${index}]`;
      if (!isRecord(pre)) return push(issues, "INVALID_PRECONDITION", path, "precondition must be an object");
      if (!nonEmpty(pre.id)) push(issues, "MISSING_PRECONDITION_ID", `${path}.id`, "id is required");
      if (!nonEmpty(pre.description)) {
        push(issues, "MISSING_PRECONDITION_DESCRIPTION", `${path}.description`, "description is required");
      }
      if (!["dataset", "state", "capability", "session"].includes(String(pre.kind))) {
        push(issues, "INVALID_PRECONDITION_KIND", `${path}.kind`, "unknown precondition kind");
      }
    });
  }

  if (!Array.isArray(input.initialData)) {
    push(issues, "INVALID_INITIAL_DATA", "$.initialData", "initialData must be an array");
  } else {
    input.initialData.forEach((item, index) => {
      const path = `$.initialData[${index}]`;
      if (!isRecord(item)) return push(issues, "INVALID_INITIAL_DATA_ITEM", path, "must be an object");
      if (!nonEmpty(item.id)) push(issues, "MISSING_DATASET_ID", `${path}.id`, "id is required");
      if (!nonEmpty(item.datasetRef)) push(issues, "MISSING_DATASET_REF", `${path}.datasetRef`, "datasetRef is required");
      if (!nonEmpty(item.description)) {
        push(issues, "MISSING_DATASET_DESCRIPTION", `${path}.description`, "description is required");
      }
    });
  }

  const stepIds = new Set<string>();
  const stepById = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    push(issues, "MISSING_STEPS", "$.steps", "at least one step is required");
  } else {
    input.steps.forEach((step, index) => {
      const id = validateStep(step, `$.steps[${index}]`, actorIds, issues);
      if (id) {
        if (stepIds.has(id)) push(issues, "DUPLICATE_STEP_ID", `$.steps[${index}].id`, "duplicate step id");
        stepIds.add(id);
        if (isRecord(step)) stepById.set(id, step);
      }
    });
  }

  const expectedIds = validateStateList(input.expectedState, "$.expectedState", issues);
  const unchangedIds = input.unchangedState === undefined
    ? []
    : validateStateList(input.unchangedState, "$.unchangedState", issues, { requireUnchanged: true });
  const allStateIds = [...expectedIds, ...unchangedIds];
  if (new Set(allStateIds).size !== allStateIds.length) {
    push(issues, "DUPLICATE_ASSERTION_ID", "$.expectedState", "state assertion ids must be unique");
  }

  const expectedUi = Array.isArray(input.expectedUi) ? input.expectedUi : [];
  const invariants = Array.isArray(input.businessInvariants) ? input.businessInvariants : [];
  if (input.expectedUi !== undefined && !Array.isArray(input.expectedUi)) {
    push(issues, "INVALID_UI_ASSERTIONS", "$.expectedUi", "expectedUi must be an array");
  }
  if (input.businessInvariants !== undefined && !Array.isArray(input.businessInvariants)) {
    push(issues, "INVALID_INVARIANTS", "$.businessInvariants", "businessInvariants must be an array");
  }
  if (expectedIds.length === 0 && expectedUi.length === 0 && invariants.length === 0 && unchangedIds.length === 0) {
    push(issues, "MISSING_EXPECTED_OUTCOMES", "$.expectedState", "at least one expected outcome is required");
  }

  expectedUi.forEach((ui, index) => {
    const path = `$.expectedUi[${index}]`;
    if (!isRecord(ui)) return push(issues, "INVALID_UI_ASSERTION", path, "must be an object");
    if (!nonEmpty(ui.id)) push(issues, "MISSING_ASSERTION_ID", `${path}.id`, "id is required");
    if (!nonEmpty(ui.description)) push(issues, "MISSING_ASSERTION_DESCRIPTION", `${path}.description`, "description is required");
    if (ui.stepId !== undefined && (!nonEmpty(ui.stepId) || !stepIds.has(ui.stepId))) {
      push(issues, "UNKNOWN_UI_ASSERTION_STEP", `${path}.stepId`, "UI assertion step does not exist");
    }
    if (ui.kind === "visible_text" || ui.kind === "hidden_text") {
      if (!nonEmpty(ui.text)) push(issues, "MISSING_UI_TEXT", `${path}.text`, "text is required");
    } else if (ui.kind === "url_contains") {
      if (!nonEmpty(ui.value)) push(issues, "MISSING_URL_VALUE", `${path}.value`, "value is required");
    } else if (ui.kind === "element_visible" || ui.kind === "element_hidden") {
      validateTarget(ui.target, `${path}.target`, issues);
    } else {
      push(issues, "INVALID_UI_ASSERTION_KIND", `${path}.kind`, "unsupported UI assertion");
    }
  });

  const invariantIds = new Set<string>();
  invariants.forEach((invariant, index) => {
    const path = `$.businessInvariants[${index}]`;
    if (!isRecord(invariant)) return push(issues, "INVALID_INVARIANT", path, "must be an object");
    if (!nonEmpty(invariant.id)) push(issues, "MISSING_INVARIANT_ID", `${path}.id`, "id is required");
    else if (invariantIds.has(invariant.id)) push(issues, "DUPLICATE_INVARIANT_ID", `${path}.id`, "duplicate id");
    else invariantIds.add(invariant.id);
    if (!nonEmpty(invariant.description)) {
      push(issues, "MISSING_INVARIANT_DESCRIPTION", `${path}.description`, "description is required");
    }
    validateStateAssertion(invariant.assertion, `${path}.assertion`, issues);
    if (invariant.requirementRefs !== undefined && !isStringArray(invariant.requirementRefs)) {
      push(issues, "INVALID_REQUIREMENT_REFS", `${path}.requirementRefs`, "must be a string array");
    }
  });

  const negativeIds = new Set<string>();
  if (input.negativeConditions !== undefined && !Array.isArray(input.negativeConditions)) {
    push(issues, "INVALID_NEGATIVE_CONDITIONS", "$.negativeConditions", "must be an array");
  } else {
    (input.negativeConditions ?? []).forEach((condition, index) => {
      const path = `$.negativeConditions[${index}]`;
      if (!isRecord(condition)) return push(issues, "INVALID_NEGATIVE_CONDITION", path, "must be an object");
      if (!nonEmpty(condition.id)) push(issues, "MISSING_NEGATIVE_CONDITION_ID", `${path}.id`, "id is required");
      else if (negativeIds.has(condition.id)) push(issues, "DUPLICATE_NEGATIVE_CONDITION_ID", `${path}.id`, "duplicate id");
      else negativeIds.add(condition.id);
      if (!nonEmpty(condition.description)) {
        push(issues, "MISSING_NEGATIVE_CONDITION_DESCRIPTION", `${path}.description`, "description is required");
      }
      if (!nonEmpty(condition.stepId) || !stepIds.has(condition.stepId)) {
        push(issues, "UNKNOWN_NEGATIVE_STEP", `${path}.stepId`, "negative condition must reference a step");
      } else {
        const step = stepById.get(condition.stepId);
        if (!step || step.expect !== "rejected") {
          push(issues, "NEGATIVE_STEP_NOT_REJECTED", `${path}.stepId`, "referenced step must declare expect=rejected");
        }
      }
      if (!nonEmpty(condition.expectedEnforcement)) {
        push(issues, "MISSING_ENFORCEMENT_EXPECTATION", `${path}.expectedEnforcement`, "enforcement is required");
      }
    });
  }

  if (!Array.isArray(input.evidenceRequirements)) {
    push(issues, "INVALID_EVIDENCE_REQUIREMENTS", "$.evidenceRequirements", "must be an array");
  } else {
    input.evidenceRequirements.forEach((req, index) => {
      const path = `$.evidenceRequirements[${index}]`;
      if (!isRecord(req)) return push(issues, "INVALID_EVIDENCE_REQUIREMENT", path, "must be an object");
      if (!nonEmpty(req.kind)) push(issues, "MISSING_EVIDENCE_KIND", `${path}.kind`, "kind is required");
      if (typeof req.required !== "boolean") {
        push(issues, "INVALID_EVIDENCE_REQUIRED", `${path}.required`, "required must be boolean");
      }
    });
  }

  const traceability = input.traceability;
  if (!isRecord(traceability)) {
    push(issues, "MISSING_TRACEABILITY", "$.traceability", "traceability is required");
  } else {
    if (!isStringArray(traceability.requirementRefs) || traceability.requirementRefs.length === 0) {
      push(issues, "MISSING_REQUIREMENT_REFS", "$.traceability.requirementRefs", "requirement references are required");
    }
    if (!isRecord(traceability.domainRefs)) {
      push(issues, "MISSING_DOMAIN_REFS", "$.traceability.domainRefs", "domainRefs is required");
    }
  }

  const provenance = input.provenance;
  if (!isRecord(provenance)) {
    push(issues, "MISSING_PROVENANCE", "$.provenance", "provenance is required");
  } else {
    if (!nonEmpty(provenance.author)) push(issues, "MISSING_AUTHOR", "$.provenance.author", "author is required");
    if (!isStringArray(provenance.sourceRefs) || provenance.sourceRefs.length === 0) {
      push(issues, "MISSING_SOURCE_REFS", "$.provenance.sourceRefs", "source references are required");
    }
    if (!["draft", "candidate", "reviewed", "approved"].includes(String(provenance.reviewStatus))) {
      push(issues, "INVALID_REVIEW_STATUS", "$.provenance.reviewStatus", "review status is invalid");
    }
    if (!["authoritative", "provisional"].includes(String(provenance.authority))) {
      push(issues, "INVALID_AUTHORITY", "$.provenance.authority", "authority is invalid");
    }
    if (provenance.reviewStatus === "approved") {
      if (!nonEmpty(provenance.reviewer)) {
        push(issues, "MISSING_REVIEWER", "$.provenance.reviewer", "approved scenarios require a reviewer");
      }
      if (!nonEmpty(provenance.approvalDigest)) {
        push(issues, "MISSING_APPROVAL_DIGEST", "$.provenance.approvalDigest", "approved scenarios require an approval digest");
      }
    }
  }

  if (input.unresolvedExpectations !== undefined && !Array.isArray(input.unresolvedExpectations)) {
    push(issues, "INVALID_UNRESOLVED_EXPECTATIONS", "$.unresolvedExpectations", "must be an array");
  }
  const unresolved = Array.isArray(input.unresolvedExpectations) ? input.unresolvedExpectations : [];
  if (mode !== "structural" && unresolved.length > 0) {
    push(
      issues,
      "UNRESOLVED_EXPECTATION",
      "$.unresolvedExpectations",
      "scenario has unresolved business expectations and cannot be executed"
    );
  }

  if (mode !== "structural" && isRecord(provenance)) {
    const status = provenance.reviewStatus;
    if (status !== "reviewed" && status !== "approved") {
      push(issues, "SCENARIO_NOT_REVIEWED", "$.provenance.reviewStatus", "scenario must be reviewed before execution");
    }
  }
  if (mode === "gate" && isRecord(provenance)) {
    if (provenance.reviewStatus !== "approved" || provenance.authority !== "authoritative") {
      push(
        issues,
        "SCENARIO_NOT_AUTHORITATIVE",
        "$.provenance",
        "gate execution requires an approved, authoritative scenario"
      );
    }
  }

  if (options.domain && isRecord(traceability)) {
    const requirementIds = new Set(options.domain.requirements.map((item) => item.id));
    if (Array.isArray(traceability.requirementRefs)) {
      for (const ref of traceability.requirementRefs) {
        if (typeof ref !== "string" || !requirementIds.has(ref)) {
          push(issues, "UNKNOWN_REQUIREMENT_REF", "$.traceability.requirementRefs", `unknown requirement ${JSON.stringify(ref)}`);
        }
      }
    }
    domainRefs(options.domain, traceability.domainRefs, "$.traceability.domainRefs", issues);
    const roleIds = new Set(options.domain.roles.map((role) => role.id));
    for (const actor of actors) {
      if (isRecord(actor) && nonEmpty(actor.role) && !roleIds.has(actor.role)) {
        push(issues, "UNKNOWN_ACTOR_ROLE", `$.actors`, `actor role ${JSON.stringify(actor.role)} is not in the domain model`);
      }
    }
    const knownEntities = new Set(options.domain.entities.map((entity) => entity.id));
    const checkEntity = (entity: unknown, path: string): void => {
      if (typeof entity === "string" && entity.length > 0 && !knownEntities.has(entity)) {
        push(issues, "UNKNOWN_STATE_ENTITY", path, `unknown domain entity ${JSON.stringify(entity)}`);
      }
    };
    if (Array.isArray(input.expectedState)) {
      input.expectedState.forEach((assertion, index) => {
        if (!isRecord(assertion)) return;
        checkEntity(assertion.entity, `$.expectedState[${index}].entity`);
        if (nonEmpty(assertion.targetEntity)) {
          checkEntity(assertion.targetEntity, `$.expectedState[${index}].targetEntity`);
        }
      });
    }
    if (Array.isArray(input.unchangedState)) {
      input.unchangedState.forEach((assertion, index) => {
        if (isRecord(assertion)) checkEntity(assertion.entity, `$.unchangedState[${index}].entity`);
      });
    }
    invariants.forEach((invariant, index) => {
      if (isRecord(invariant) && isRecord(invariant.assertion)) {
        checkEntity(invariant.assertion.entity, `$.businessInvariants[${index}].assertion.entity`);
        if (nonEmpty(invariant.assertion.targetEntity)) {
          checkEntity(invariant.assertion.targetEntity, `$.businessInvariants[${index}].assertion.targetEntity`);
        }
      }
    });
  }

  const ok = issues.length === 0;
  const scenario = ok ? (input as unknown as Scenario) : null;
  return {
    ok,
    issues,
    scenario,
    digest: ok ? sha256Hex(canonicalJson(input)) : null,
  };
}

export function scenarioDigest(scenario: Scenario): string {
  return sha256Hex(canonicalJson(scenario));
}
