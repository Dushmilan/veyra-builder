import {
  DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
  SNAKE_RE,
  checkAllowedKeys,
  duplicateIds,
  isRecord,
  readEnum,
  readSlug,
  readString,
  readStringArray,
  validateArtifactEnvelope,
  type DomainArchitectureIssue,
} from "./common";
import {
  APP_ROLES,
  APP_RULE_EVENTS,
  type AppCondition,
  type AppEffect,
  type AppGuard,
  type AppRole,
} from "../app-spec";

/**
 * Layer 2 — Business domain architecture.
 *
 * Minimum-sufficient representation of what the business is: requirements with
 * provenance, bounded contexts, capabilities, entities with explicit data
 * ownership, workflows, roles, rules and optional events. Incomplete discovery
 * must stay explicit as unresolved decisions rather than invented domain facts.
 * Nothing in this module consumes baseline capabilities or baseline features.
 */

export const DOMAIN_MODEL_SCHEMA = "veyra-domain-model-1" as const;
export const DOMAIN_MODEL_VERSION = "1.0.0" as const;

export const DOMAIN_FIELD_TYPES = [
  "text",
  "long_text",
  "number",
  "currency",
  "boolean",
  "date",
  "datetime",
  "select",
  "multi_select",
  "relation",
  "user",
] as const;
export type DomainFieldType = (typeof DOMAIN_FIELD_TYPES)[number];

export const DOMAIN_PROVENANCE_SOURCES = [
  "customer_stated",
  "brief",
  "inferred",
  "unresolved",
] as const;
export type DomainProvenanceSource = (typeof DOMAIN_PROVENANCE_SOURCES)[number];

export const DOMAIN_PRIORITIES = ["must", "should", "could"] as const;
export type DomainPriority = (typeof DOMAIN_PRIORITIES)[number];

export const DOMAIN_ELEMENT_KINDS = [
  "context",
  "capability",
  "entity",
  "workflow",
  "role",
  "rule",
  "event",
] as const;
export type DomainElementKind = (typeof DOMAIN_ELEMENT_KINDS)[number];

export interface DomainRequirement {
  id: string;
  statement: string;
  priority: DomainPriority;
}

export interface DomainProvenance {
  source: DomainProvenanceSource;
  requirementRefs: string[];
}

export interface DomainContext {
  id: string;
  name: string;
  description: string;
}

export interface DomainCapability {
  id: string;
  name: string;
  description: string;
  context: string;
  priority: DomainPriority;
  provenance: DomainProvenance;
}

export interface DomainField {
  key: string;
  label: string;
  type: DomainFieldType;
  required?: boolean;
  options?: string[];
  relationTo?: string;
  multiple?: boolean;
}

export interface DomainEntityOwnership {
  ownerContext: string;
  readableBy: string[];
  writableBy: string[];
  createdByWorkflows: string[];
  transitionedByWorkflows: string[];
  invariants: string[];
  exposedVia: string;
}

export interface DomainEntity {
  id: string;
  name: string;
  description: string;
  context: string;
  fields: DomainField[];
  ownership: DomainEntityOwnership;
  provenance: DomainProvenance;
}

export interface DomainWorkflowState {
  key: string;
  label: string;
  category: "not_started" | "active" | "done" | "cancelled";
}

export interface DomainWorkflowTransition {
  from: string;
  to: string;
  roles?: string[];
}

export interface DomainWorkflow {
  id: string;
  name: string;
  entity: string;
  context: string;
  initial: string;
  states: DomainWorkflowState[];
  transitions: DomainWorkflowTransition[];
  capabilities: string[];
  provenance: DomainProvenance;
}

export interface DomainRole {
  id: string;
  name: string;
  description: string;
  capabilities: string[];
  /** Explicit mapping to an App Spec v1 platform role when compiled rules/workflows need it. */
  platformRole?: AppRole;
  provenance: DomainProvenance;
}

export interface DomainAppSpecRule {
  event: (typeof APP_RULE_EVENTS)[number];
  guards?: AppGuard[];
  conditions?: AppCondition;
  effects?: AppEffect[];
}

export interface DomainRule {
  id: string;
  name: string;
  description: string;
  entity?: string;
  context?: string;
  capability?: string;
  invariant?: string;
  appSpecRule?: DomainAppSpecRule;
  provenance: DomainProvenance;
}

export interface DomainEvent {
  id: string;
  name: string;
  entity?: string;
  context?: string;
  trigger: string;
  provenance: DomainProvenance;
}

export interface UnresolvedDecision {
  id: string;
  question: string;
  context?: string;
  affects: string[];
  requirementRefs?: string[];
}

export interface DomainModel {
  owner: "pipeline";
  schema: typeof DOMAIN_MODEL_SCHEMA;
  domainModelVersion: string;
  business: {
    name: string;
    description: string;
    domain: string;
  };
  requirements: DomainRequirement[];
  contexts: DomainContext[];
  capabilities: DomainCapability[];
  entities: DomainEntity[];
  workflows: DomainWorkflow[];
  roles: DomainRole[];
  rules: DomainRule[];
  events?: DomainEvent[];
  unresolvedDecisions?: UnresolvedDecision[];
}

export interface DomainModelValidationResult {
  ok: boolean;
  issues: DomainArchitectureIssue[];
  domain: DomainModel | null;
}

export function domainElementRef(kind: DomainElementKind, id: string): string {
  return `${kind}:${id}`;
}

export function domainElementRefs(domain: DomainModel): Set<string> {
  const refs = new Set<string>();
  for (const c of domain.contexts) refs.add(domainElementRef("context", c.id));
  for (const c of domain.capabilities) refs.add(domainElementRef("capability", c.id));
  for (const e of domain.entities) refs.add(domainElementRef("entity", e.id));
  for (const w of domain.workflows) refs.add(domainElementRef("workflow", w.id));
  for (const r of domain.roles) refs.add(domainElementRef("role", r.id));
  for (const r of domain.rules) refs.add(domainElementRef("rule", r.id));
  for (const e of domain.events ?? []) refs.add(domainElementRef("event", e.id));
  return refs;
}

const WORKFLOW_CATEGORIES = ["not_started", "active", "done", "cancelled"] as const;

function readProvenance(
  raw: unknown,
  path: string,
  issues: DomainArchitectureIssue[],
  requirementIds: Set<string>
): DomainProvenance {
  if (!isRecord(raw)) {
    issues.push({ path, message: `${path}: must be an object with source and requirementRefs` });
    return { source: "unresolved", requirementRefs: [] };
  }
  checkAllowedKeys(raw, path, ["source", "requirementRefs"], issues);
  const source =
    readEnum(raw.source, DOMAIN_PROVENANCE_SOURCES, `${path}.source`, issues) ?? "unresolved";
  const requirementRefs = readStringArray(
    raw.requirementRefs,
    `${path}.requirementRefs`,
    issues,
    { maxItems: 40, itemMax: 120 }
  );
  requirementRefs.forEach((ref, idx) => {
    if (requirementIds.size > 0 && !requirementIds.has(ref)) {
      issues.push({
        path: `${path}.requirementRefs[${idx}]`,
        message: `${path}.requirementRefs[${idx}]: unknown requirement ${JSON.stringify(ref)}`,
      });
    }
  });
  if (source === "inferred" && requirementRefs.length === 0) {
    issues.push({
      path: `${path}.requirementRefs`,
      message: `${path}.requirementRefs: inferred domain facts require at least one requirement reference`,
    });
  }
  if (source === "customer_stated" && requirementRefs.length === 0) {
    issues.push({
      path: `${path}.requirementRefs`,
      message: `${path}.requirementRefs: customer_stated domain facts require at least one requirement reference`,
    });
  }
  return { source, requirementRefs };
}

export function validateDomainModel(input: unknown): DomainModelValidationResult {
  const issues: DomainArchitectureIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [{ path: "domain", message: "domain: must be an object" }],
      domain: null,
    };
  }
  validateArtifactEnvelope(
    input,
    { path: "domain", schema: DOMAIN_MODEL_SCHEMA, owner: DOMAIN_ARCHITECTURE_OWNER_PIPELINE },
    issues
  );
  checkAllowedKeys(
    input,
    "domain",
    [
      "owner",
      "schema",
      "domainModelVersion",
      "sourceRevision",
      "integrity",
      "business",
      "requirements",
      "contexts",
      "capabilities",
      "entities",
      "workflows",
      "roles",
      "rules",
      "events",
      "unresolvedDecisions",
    ],
    issues
  );
  const domainModelVersion = readString(input.domainModelVersion, "domain.domainModelVersion", issues, {
    required: true,
    max: 40,
  });
  if (domainModelVersion && domainModelVersion !== DOMAIN_MODEL_VERSION) {
    issues.push({
      path: "domain.domainModelVersion",
      message: `domain.domainModelVersion: unsupported version ${JSON.stringify(domainModelVersion)}`,
    });
  }
  if (!isRecord(input.business)) {
    issues.push({ path: "domain.business", message: "domain.business: must be an object" });
  } else {
    checkAllowedKeys(input.business, "domain.business", ["name", "description", "domain"], issues);
  }
  const business = isRecord(input.business) ? input.business : {};
  const businessName = readString(business.name, "domain.business.name", issues, {
    required: true,
    max: 200,
  });
  const businessDescription = readString(business.description, "domain.business.description", issues, {
    required: true,
    max: 4000,
  });
  const businessDomain = readString(business.domain, "domain.business.domain", issues, {
    required: true,
    max: 200,
  });

  // requirements
  const requirements: DomainRequirement[] = [];
  const requirementIds = new Set<string>();
  if (!Array.isArray(input.requirements) || input.requirements.length === 0) {
    issues.push({
      path: "domain.requirements",
      message: "domain.requirements: must be a non-empty array of requirement statements",
    });
  } else {
    const reqIds: string[] = [];
    input.requirements.forEach((raw, index) => {
      const base = `domain.requirements[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      checkAllowedKeys(raw, base, ["id", "statement", "priority"], issues);
      const id = readSlug(raw.id, `${base}.id`, issues);
      reqIds.push(id);
      if (id) requirementIds.add(id);
      requirements.push({
        id,
        statement: readString(raw.statement, `${base}.statement`, issues, {
          required: true,
          max: 1000,
        }),
        priority: readEnum(raw.priority, DOMAIN_PRIORITIES, `${base}.priority`, issues) ?? "must",
      });
    });
    duplicateIds(reqIds, "domain.requirements", issues);
  }

  // contexts
  const contexts: DomainContext[] = [];
  const contextIds = new Set<string>();
  if (Array.isArray(input.contexts)) {
    const ids: string[] = [];
    input.contexts.forEach((raw, index) => {
      const base = `domain.contexts[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      checkAllowedKeys(raw, base, ["id", "name", "description"], issues);
      const id = readSlug(raw.id, `${base}.id`, issues);
      ids.push(id);
      if (id) contextIds.add(id);
      contexts.push({
        id,
        name: readString(raw.name, `${base}.name`, issues, { required: true, max: 200 }),
        description: readString(raw.description, `${base}.description`, issues, {
          required: true,
          max: 1000,
        }),
      });
    });
    duplicateIds(ids, "domain.contexts", issues);
  }
  if (contexts.length === 0) {
    issues.push({
      path: "domain.contexts",
      message: "domain.contexts: at least one bounded context is required (a single context is valid)",
    });
  }
  const requireContext = (value: string, path: string): void => {
    if (value && !contextIds.has(value)) {
      issues.push({
        path,
        message: `${path}: unknown context ${JSON.stringify(value)}`,
      });
    }
  };

  // capabilities
  const capabilities: DomainCapability[] = [];
  const capabilityIds = new Set<string>();
  if (!Array.isArray(input.capabilities) || input.capabilities.length === 0) {
    issues.push({
      path: "domain.capabilities",
      message: "domain.capabilities: must be a non-empty array of business capabilities",
    });
  } else {
    const ids: string[] = [];
    input.capabilities.forEach((raw, index) => {
      const base = `domain.capabilities[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      checkAllowedKeys(
        raw,
        base,
        ["id", "name", "description", "context", "priority", "provenance"],
        issues
      );
      const id = readSlug(raw.id, `${base}.id`, issues);
      ids.push(id);
      if (id) capabilityIds.add(id);
      const context = readString(raw.context, `${base}.context`, issues, { required: true, max: 80 });
      requireContext(context, `${base}.context`);
      capabilities.push({
        id,
        name: readString(raw.name, `${base}.name`, issues, { required: true, max: 200 }),
        description: readString(raw.description, `${base}.description`, issues, {
          required: true,
          max: 1000,
        }),
        context,
        priority: readEnum(raw.priority, DOMAIN_PRIORITIES, `${base}.priority`, issues) ?? "must",
        provenance: readProvenance(raw.provenance, `${base}.provenance`, issues, requirementIds),
      });
    });
    duplicateIds(ids, "domain.capabilities", issues);
  }

  // entities
  const entities: DomainEntity[] = [];
  const entityIds = new Set<string>();
  const entityFieldKeys = new Map<string, Set<string>>();
  if (!Array.isArray(input.entities) || input.entities.length === 0) {
    issues.push({
      path: "domain.entities",
      message: "domain.entities: must be a non-empty array of business entities",
    });
  } else {
    const ids: string[] = [];
    const rawEntities: Array<{ raw: Record<string, unknown>; base: string; id: string }> = [];
    input.entities.forEach((raw, index) => {
      const base = `domain.entities[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      const id = readSlug(raw.id, `${base}.id`, issues);
      ids.push(id);
      if (id) entityIds.add(id);
      rawEntities.push({ raw, base, id });
    });
    duplicateIds(ids, "domain.entities", issues);
    rawEntities.forEach(({ raw, base, id }) => {
      checkAllowedKeys(
        raw,
        base,
        ["id", "name", "description", "context", "fields", "ownership", "provenance"],
        issues
      );
      const context = readString(raw.context, `${base}.context`, issues, { required: true, max: 80 });
      requireContext(context, `${base}.context`);
      const fields: DomainField[] = [];
      const fieldKeys: string[] = [];
      if (!Array.isArray(raw.fields) || raw.fields.length === 0) {
        issues.push({ path: `${base}.fields`, message: `${base}.fields: must be a non-empty array` });
      } else {
        raw.fields.forEach((fieldRaw, fieldIdx) => {
          const fieldBase = `${base}.fields[${fieldIdx}]`;
          if (!isRecord(fieldRaw)) {
            issues.push({ path: fieldBase, message: `${fieldBase}: must be an object` });
            return;
          }
          checkAllowedKeys(
            fieldRaw,
            fieldBase,
            ["key", "label", "type", "required", "options", "relationTo", "multiple"],
            issues
          );
          const key = readSlug(fieldRaw.key, `${fieldBase}.key`, issues, {
            pattern: SNAKE_RE,
            patternLabel: "a snake_case key matching /^[a-z][a-z0-9_]{0,63}$/",
          });
          fieldKeys.push(key);
          const type = readEnum(fieldRaw.type, DOMAIN_FIELD_TYPES, `${fieldBase}.type`, issues) ?? "text";
          const options =
            fieldRaw.options === undefined
              ? undefined
              : readStringArray(fieldRaw.options, `${fieldBase}.options`, issues, {
                  maxItems: 40,
                  itemMax: 120,
                });
          if ((type === "select" || type === "multi_select") && (!options || options.length === 0)) {
            issues.push({
              path: `${fieldBase}.options`,
              message: `${fieldBase}.options: select/multi_select fields require a non-empty options array`,
            });
          }
          const relationTo =
            fieldRaw.relationTo === undefined
              ? undefined
              : readString(fieldRaw.relationTo, `${fieldBase}.relationTo`, issues, { max: 80 });
          if (type === "relation" && !relationTo) {
            issues.push({
              path: `${fieldBase}.relationTo`,
              message: `${fieldBase}.relationTo: relation fields must name a domain entity id`,
            });
          }
          if (relationTo && !entityIds.has(relationTo)) {
            issues.push({
              path: `${fieldBase}.relationTo`,
              message: `${fieldBase}.relationTo: unknown entity ${JSON.stringify(relationTo)}`,
            });
          }
          if (fieldRaw.required !== undefined && typeof fieldRaw.required !== "boolean") {
            issues.push({ path: `${fieldBase}.required`, message: `${fieldBase}.required: must be a boolean` });
          }
          if (fieldRaw.multiple !== undefined && typeof fieldRaw.multiple !== "boolean") {
            issues.push({ path: `${fieldBase}.multiple`, message: `${fieldBase}.multiple: must be a boolean` });
          }
          fields.push({
            key,
            label: readString(fieldRaw.label, `${fieldBase}.label`, issues, {
              required: true,
              max: 160,
            }),
            type,
            ...(fieldRaw.required === true ? { required: true } : {}),
            ...(options ? { options } : {}),
            ...(relationTo ? { relationTo } : {}),
            ...(fieldRaw.multiple === true ? { multiple: true } : {}),
          });
        });
      }
      const fieldKeySet = new Set<string>();
      fieldKeys.forEach((key, idx) => {
        if (!key) return;
        if (fieldKeySet.has(key)) {
          issues.push({
            path: `${base}.fields[${idx}].key`,
            message: `${base}.fields[${idx}].key: duplicate field key ${JSON.stringify(key)}`,
          });
        }
        fieldKeySet.add(key);
      });
      if (id) entityFieldKeys.set(id, fieldKeySet);

      // ownership
      const ownershipRaw = isRecord(raw.ownership) ? raw.ownership : {};
      if (!isRecord(raw.ownership)) {
        issues.push({ path: `${base}.ownership`, message: `${base}.ownership: must be an object` });
      } else {
        checkAllowedKeys(
          raw.ownership,
          `${base}.ownership`,
          [
            "ownerContext",
            "readableBy",
            "writableBy",
            "createdByWorkflows",
            "transitionedByWorkflows",
            "invariants",
            "exposedVia",
          ],
          issues
        );
      }
      const ownerContext = readString(
        ownershipRaw.ownerContext,
        `${base}.ownership.ownerContext`,
        issues,
        { required: true, max: 80 }
      );
      requireContext(ownerContext, `${base}.ownership.ownerContext`);
      const readableBy = readStringArray(
        ownershipRaw.readableBy,
        `${base}.ownership.readableBy`,
        issues,
        { required: true, maxItems: 40, itemMax: 80 }
      );
      const writableBy = readStringArray(
        ownershipRaw.writableBy,
        `${base}.ownership.writableBy`,
        issues,
        { required: true, maxItems: 40, itemMax: 80 }
      );
      readableBy.forEach((ctxId, idx) =>
        requireContext(ctxId, `${base}.ownership.readableBy[${idx}]`)
      );
      writableBy.forEach((ctxId, idx) =>
        requireContext(ctxId, `${base}.ownership.writableBy[${idx}]`)
      );
      if (ownerContext && writableBy.length > 0 && !writableBy.includes(ownerContext)) {
        issues.push({
          path: `${base}.ownership.writableBy`,
          message: `${base}.ownership.writableBy: owning context ${JSON.stringify(ownerContext)} must be able to write its own entity`,
        });
      }
      const createdByWorkflows = readStringArray(
        ownershipRaw.createdByWorkflows,
        `${base}.ownership.createdByWorkflows`,
        issues,
        { maxItems: 40, itemMax: 80 }
      );
      const transitionedByWorkflows = readStringArray(
        ownershipRaw.transitionedByWorkflows,
        `${base}.ownership.transitionedByWorkflows`,
        issues,
        { maxItems: 40, itemMax: 80 }
      );
      const invariants = readStringArray(
        ownershipRaw.invariants,
        `${base}.ownership.invariants`,
        issues,
        { maxItems: 40, itemMax: 500 }
      );
      const exposedVia = readString(
        ownershipRaw.exposedVia,
        `${base}.ownership.exposedVia`,
        issues,
        { required: true, max: 300 }
      );
      entities.push({
        id,
        name: readString(raw.name, `${base}.name`, issues, { required: true, max: 200 }),
        description: readString(raw.description, `${base}.description`, issues, {
          required: true,
          max: 1000,
        }),
        context,
        fields,
        ownership: {
          ownerContext,
          readableBy,
          writableBy,
          createdByWorkflows,
          transitionedByWorkflows,
          invariants,
          exposedVia,
        },
        provenance: readProvenance(raw.provenance, `${base}.provenance`, issues, requirementIds),
      });
    });
  }

  // workflows
  const workflows: DomainWorkflow[] = [];
  const workflowById = new Map<string, DomainWorkflow>();
  if (Array.isArray(input.workflows)) {
    const ids: string[] = [];
    input.workflows.forEach((raw, index) => {
      const base = `domain.workflows[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      checkAllowedKeys(
        raw,
        base,
        ["id", "name", "entity", "context", "initial", "states", "transitions", "capabilities", "provenance"],
        issues
      );
      const id = readSlug(raw.id, `${base}.id`, issues);
      ids.push(id);
      const entity = readString(raw.entity, `${base}.entity`, issues, { required: true, max: 80 });
      if (entity && !entityIds.has(entity)) {
        issues.push({
          path: `${base}.entity`,
          message: `${base}.entity: unknown entity ${JSON.stringify(entity)}`,
        });
      }
      const context = readString(raw.context, `${base}.context`, issues, { required: true, max: 80 });
      requireContext(context, `${base}.context`);
      const states: DomainWorkflowState[] = [];
      const stateKeys = new Set<string>();
      if (!Array.isArray(raw.states) || raw.states.length === 0) {
        issues.push({ path: `${base}.states`, message: `${base}.states: must be a non-empty array` });
      } else {
        raw.states.forEach((stateRaw, stateIdx) => {
          const stateBase = `${base}.states[${stateIdx}]`;
          if (!isRecord(stateRaw)) {
            issues.push({ path: stateBase, message: `${stateBase}: must be an object` });
            return;
          }
          checkAllowedKeys(stateRaw, stateBase, ["key", "label", "category"], issues);
          const key = readSlug(stateRaw.key, `${stateBase}.key`, issues);
          if (key) stateKeys.add(key);
          states.push({
            key,
            label: readString(stateRaw.label, `${stateBase}.label`, issues, {
              required: true,
              max: 120,
            }),
            category: readEnum(stateRaw.category, WORKFLOW_CATEGORIES, `${stateBase}.category`, issues) ?? "active",
          });
        });
        duplicateIds(states.map((s) => s.key), `${base}.states`, issues);
      }
      const initial = readString(raw.initial, `${base}.initial`, issues, { required: true, max: 80 });
      if (initial && stateKeys.size > 0 && !stateKeys.has(initial)) {
        issues.push({
          path: `${base}.initial`,
          message: `${base}.initial: must be one of the workflow states`,
        });
      }
      const transitions: DomainWorkflowTransition[] = [];
      if (Array.isArray(raw.transitions)) {
        raw.transitions.forEach((tRaw, tIdx) => {
          const tBase = `${base}.transitions[${tIdx}]`;
          if (!isRecord(tRaw)) {
            issues.push({ path: tBase, message: `${tBase}: must be an object` });
            return;
          }
          checkAllowedKeys(tRaw, tBase, ["from", "to", "roles"], issues);
          const from = readString(tRaw.from, `${tBase}.from`, issues, { required: true, max: 80 });
          const to = readString(tRaw.to, `${tBase}.to`, issues, { required: true, max: 80 });
          if (from && from !== "*" && stateKeys.size > 0 && !stateKeys.has(from)) {
            issues.push({ path: `${tBase}.from`, message: `${tBase}.from: unknown state ${JSON.stringify(from)}` });
          }
          if (to && stateKeys.size > 0 && !stateKeys.has(to)) {
            issues.push({ path: `${tBase}.to`, message: `${tBase}.to: unknown state ${JSON.stringify(to)}` });
          }
          const roles =
            tRaw.roles === undefined
              ? undefined
              : readStringArray(tRaw.roles, `${tBase}.roles`, issues, { maxItems: 20, itemMax: 80 });
          transitions.push({ from, to, ...(roles && roles.length > 0 ? { roles } : {}) });
        });
      } else {
        issues.push({ path: `${base}.transitions`, message: `${base}.transitions: must be an array` });
      }
      const capabilityRefs = readStringArray(
        raw.capabilities,
        `${base}.capabilities`,
        issues,
        { maxItems: 40, itemMax: 80 }
      );
      capabilityRefs.forEach((capRef, idx) => {
        if (capabilityIds.size > 0 && !capabilityIds.has(capRef)) {
          issues.push({
            path: `${base}.capabilities[${idx}]`,
            message: `${base}.capabilities[${idx}]: unknown capability ${JSON.stringify(capRef)}`,
          });
        }
      });
      const workflow: DomainWorkflow = {
        id,
        name: readString(raw.name, `${base}.name`, issues, { required: true, max: 200 }),
        entity,
        context,
        initial,
        states,
        transitions,
        capabilities: capabilityRefs,
        provenance: readProvenance(raw.provenance, `${base}.provenance`, issues, requirementIds),
      };
      workflows.push(workflow);
      if (id) workflowById.set(id, workflow);
    });
    duplicateIds(ids, "domain.workflows", issues);
  }

  // roles
  const roles: DomainRole[] = [];
  const roleIds = new Set<string>();
  if (!Array.isArray(input.roles) || input.roles.length === 0) {
    issues.push({ path: "domain.roles", message: "domain.roles: must be a non-empty array" });
  } else {
    const ids: string[] = [];
    input.roles.forEach((raw, index) => {
      const base = `domain.roles[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      checkAllowedKeys(
        raw,
        base,
        ["id", "name", "description", "capabilities", "platformRole", "provenance"],
        issues
      );
      const id = readSlug(raw.id, `${base}.id`, issues);
      ids.push(id);
      if (id) roleIds.add(id);
      const capRefs = readStringArray(raw.capabilities, `${base}.capabilities`, issues, {
        maxItems: 40,
        itemMax: 80,
      });
      capRefs.forEach((capRef, idx) => {
        if (capabilityIds.size > 0 && !capabilityIds.has(capRef)) {
          issues.push({
            path: `${base}.capabilities[${idx}]`,
            message: `${base}.capabilities[${idx}]: unknown capability ${JSON.stringify(capRef)}`,
          });
        }
      });
      const platformRole =
        raw.platformRole === undefined
          ? undefined
          : readEnum(raw.platformRole, APP_ROLES, `${base}.platformRole`, issues);
      roles.push({
        id,
        name: readString(raw.name, `${base}.name`, issues, { required: true, max: 200 }),
        description: readString(raw.description, `${base}.description`, issues, {
          required: true,
          max: 1000,
        }),
        capabilities: capRefs,
        ...(platformRole ? { platformRole } : {}),
        provenance: readProvenance(raw.provenance, `${base}.provenance`, issues, requirementIds),
      });
    });
    duplicateIds(ids, "domain.roles", issues);
  }

  // rules
  const rules: DomainRule[] = [];
  if (Array.isArray(input.rules)) {
    const ids: string[] = [];
    input.rules.forEach((raw, index) => {
      const base = `domain.rules[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      checkAllowedKeys(
        raw,
        base,
        [
          "id",
          "name",
          "description",
          "entity",
          "context",
          "capability",
          "invariant",
          "appSpecRule",
          "provenance",
        ],
        issues
      );
      const id = readSlug(raw.id, `${base}.id`, issues);
      ids.push(id);
      const entity =
        raw.entity === undefined
          ? undefined
          : readString(raw.entity, `${base}.entity`, issues, { max: 80 });
      if (entity && !entityIds.has(entity)) {
        issues.push({
          path: `${base}.entity`,
          message: `${base}.entity: unknown entity ${JSON.stringify(entity)}`,
        });
      }
      const context =
        raw.context === undefined
          ? undefined
          : readString(raw.context, `${base}.context`, issues, { max: 80 });
      if (context) requireContext(context, `${base}.context`);
      const capability =
        raw.capability === undefined
          ? undefined
          : readString(raw.capability, `${base}.capability`, issues, { max: 80 });
      if (capability && !capabilityIds.has(capability)) {
        issues.push({
          path: `${base}.capability`,
          message: `${base}.capability: unknown capability ${JSON.stringify(capability)}`,
        });
      }
      const invariant =
        raw.invariant === undefined
          ? undefined
          : readString(raw.invariant, `${base}.invariant`, issues, { max: 500 });
      let appSpecRule: DomainAppSpecRule | undefined;
      if (raw.appSpecRule !== undefined) {
        if (!isRecord(raw.appSpecRule)) {
          issues.push({
            path: `${base}.appSpecRule`,
            message: `${base}.appSpecRule: must be an object`,
          });
        } else {
          if (!entity) {
            issues.push({
              path: `${base}.entity`,
              message: `${base}.entity: required when appSpecRule is provided`,
            });
          }
          const event = readEnum(
            raw.appSpecRule.event,
            APP_RULE_EVENTS,
            `${base}.appSpecRule.event`,
            issues
          );
          if (event) {
            appSpecRule = {
              event,
              ...(raw.appSpecRule.guards !== undefined
                ? { guards: raw.appSpecRule.guards as AppGuard[] }
                : {}),
              ...(raw.appSpecRule.conditions !== undefined
                ? { conditions: raw.appSpecRule.conditions as AppCondition }
                : {}),
              ...(raw.appSpecRule.effects !== undefined
                ? { effects: raw.appSpecRule.effects as AppEffect[] }
                : {}),
            };
          }
        }
      }
      rules.push({
        id,
        name: readString(raw.name, `${base}.name`, issues, { required: true, max: 200 }),
        description: readString(raw.description, `${base}.description`, issues, {
          required: true,
          max: 1000,
        }),
        ...(entity ? { entity } : {}),
        ...(context ? { context } : {}),
        ...(capability ? { capability } : {}),
        ...(invariant ? { invariant } : {}),
        ...(appSpecRule ? { appSpecRule } : {}),
        provenance: readProvenance(raw.provenance, `${base}.provenance`, issues, requirementIds),
      });
    });
    duplicateIds(ids, "domain.rules", issues);
  }

  // events (optional)
  const events: DomainEvent[] = [];
  if (input.events !== undefined) {
    if (!Array.isArray(input.events)) {
      issues.push({ path: "domain.events", message: "domain.events: must be an array when present" });
    } else {
      const ids: string[] = [];
      input.events.forEach((raw, index) => {
        const base = `domain.events[${index}]`;
        if (!isRecord(raw)) {
          issues.push({ path: base, message: `${base}: must be an object` });
          return;
        }
        checkAllowedKeys(raw, base, ["id", "name", "entity", "context", "trigger", "provenance"], issues);
        const id = readSlug(raw.id, `${base}.id`, issues);
        ids.push(id);
        const entity =
          raw.entity === undefined
            ? undefined
            : readString(raw.entity, `${base}.entity`, issues, { max: 80 });
        if (entity && !entityIds.has(entity)) {
          issues.push({
            path: `${base}.entity`,
            message: `${base}.entity: unknown entity ${JSON.stringify(entity)}`,
          });
        }
        const context =
          raw.context === undefined
            ? undefined
            : readString(raw.context, `${base}.context`, issues, { max: 80 });
        if (context) requireContext(context, `${base}.context`);
        events.push({
          id,
          name: readString(raw.name, `${base}.name`, issues, { required: true, max: 200 }),
          ...(entity ? { entity } : {}),
          ...(context ? { context } : {}),
          trigger: readString(raw.trigger, `${base}.trigger`, issues, { required: true, max: 300 }),
          provenance: readProvenance(raw.provenance, `${base}.provenance`, issues, requirementIds),
        });
      });
      duplicateIds(ids, "domain.events", issues);
    }
  }

  // workflow role + entity ownership cross-references
  for (const wf of workflows) {
    for (const t of wf.transitions) {
      for (const roleId of t.roles ?? []) {
        if (roleIds.size > 0 && !roleIds.has(roleId)) {
          issues.push({
            path: `domain.workflows`,
            message: `workflow ${wf.id}: transition references unknown role ${JSON.stringify(roleId)}`,
          });
        }
      }
    }
  }
  for (const entity of entities) {
    const base = `domain.entities[${entities.indexOf(entity)}]`;
    for (const [idx, wfId] of entity.ownership.createdByWorkflows.entries()) {
      const wf = workflowById.get(wfId);
      if (!wf) {
        issues.push({
          path: `${base}.ownership.createdByWorkflows[${idx}]`,
          message: `${base}.ownership.createdByWorkflows[${idx}]: unknown workflow ${JSON.stringify(wfId)}`,
        });
      } else if (wf.entity !== entity.id) {
        issues.push({
          path: `${base}.ownership.createdByWorkflows[${idx}]`,
          message: `${base}.ownership.createdByWorkflows[${idx}]: workflow ${wf.id} governs entity ${wf.entity}, not ${entity.id}`,
        });
      }
    }
    for (const [idx, wfId] of entity.ownership.transitionedByWorkflows.entries()) {
      const wf = workflowById.get(wfId);
      if (!wf) {
        issues.push({
          path: `${base}.ownership.transitionedByWorkflows[${idx}]`,
          message: `${base}.ownership.transitionedByWorkflows[${idx}]: unknown workflow ${JSON.stringify(wfId)}`,
        });
      } else if (wf.entity !== entity.id) {
        issues.push({
          path: `${base}.ownership.transitionedByWorkflows[${idx}]`,
          message: `${base}.ownership.transitionedByWorkflows[${idx}]: workflow ${wf.id} governs entity ${wf.entity}, not ${entity.id}`,
        });
      }
    }
  }

  // unresolved decisions
  const unresolvedDecisions: UnresolvedDecision[] = [];
  const knownElementRefs = new Set<string>();
  contexts.forEach((c) => knownElementRefs.add(domainElementRef("context", c.id)));
  capabilities.forEach((c) => knownElementRefs.add(domainElementRef("capability", c.id)));
  entities.forEach((e) => knownElementRefs.add(domainElementRef("entity", e.id)));
  workflows.forEach((w) => knownElementRefs.add(domainElementRef("workflow", w.id)));
  roles.forEach((r) => knownElementRefs.add(domainElementRef("role", r.id)));
  rules.forEach((r) => knownElementRefs.add(domainElementRef("rule", r.id)));
  events.forEach((e) => knownElementRefs.add(domainElementRef("event", e.id)));
  const unresolvedAffects = new Set<string>();
  if (input.unresolvedDecisions !== undefined) {
    if (!Array.isArray(input.unresolvedDecisions)) {
      issues.push({
        path: "domain.unresolvedDecisions",
        message: "domain.unresolvedDecisions: must be an array when present",
      });
    } else {
      const ids: string[] = [];
      input.unresolvedDecisions.forEach((raw, index) => {
        const base = `domain.unresolvedDecisions[${index}]`;
        if (!isRecord(raw)) {
          issues.push({ path: base, message: `${base}: must be an object` });
          return;
        }
        checkAllowedKeys(raw, base, ["id", "question", "context", "affects", "requirementRefs"], issues);
        const id = readSlug(raw.id, `${base}.id`, issues);
        ids.push(id);
        const context =
          raw.context === undefined
            ? undefined
            : readString(raw.context, `${base}.context`, issues, { max: 80 });
        if (context) requireContext(context, `${base}.context`);
        const affects = readStringArray(raw.affects, `${base}.affects`, issues, {
          required: true,
          maxItems: 40,
          itemMax: 140,
        });
        affects.forEach((aff, idx) => {
          if (!knownElementRefs.has(aff)) {
            issues.push({
              path: `${base}.affects[${idx}]`,
              message: `${base}.affects[${idx}]: must reference a qualified domain element (for example entity:<id>), got ${JSON.stringify(aff)}`,
            });
          } else {
            unresolvedAffects.add(aff);
          }
        });
        const reqRefs =
          raw.requirementRefs === undefined
            ? undefined
            : readStringArray(raw.requirementRefs, `${base}.requirementRefs`, issues, {
                maxItems: 40,
                itemMax: 120,
              });
        (reqRefs ?? []).forEach((ref, idx) => {
          if (!requirementIds.has(ref)) {
            issues.push({
              path: `${base}.requirementRefs[${idx}]`,
              message: `${base}.requirementRefs[${idx}]: unknown requirement ${JSON.stringify(ref)}`,
            });
          }
        });
        unresolvedDecisions.push({
          id,
          question: readString(raw.question, `${base}.question`, issues, {
            required: true,
            max: 1000,
          }),
          ...(context ? { context } : {}),
          affects,
          ...(reqRefs ? { requirementRefs: reqRefs } : {}),
        });
      });
      duplicateIds(ids, "domain.unresolvedDecisions", issues);
    }
  }

  // every element marked provenance.source === "unresolved" must be covered
  const unresolvedElements: string[] = [];
  const checkUnresolved = (kind: DomainElementKind, id: string, prov: DomainProvenance): void => {
    if (prov.source !== "unresolved") return;
    const ref = domainElementRef(kind, id);
    unresolvedElements.push(ref);
    if (!unresolvedAffects.has(ref)) {
      issues.push({
        path: `domain.${kind}s`,
        message: `${kind} ${id}: provenance is "unresolved" and must be affected by an explicit unresolvedDecisions entry`,
      });
    }
  };
  capabilities.forEach((c) => checkUnresolved("capability", c.id, c.provenance));
  entities.forEach((e) => checkUnresolved("entity", e.id, e.provenance));
  workflows.forEach((w) => checkUnresolved("workflow", w.id, w.provenance));
  roles.forEach((r) => checkUnresolved("role", r.id, r.provenance));
  rules.forEach((r) => checkUnresolved("rule", r.id, r.provenance));
  events.forEach((e) => checkUnresolved("event", e.id, e.provenance));

  if (issues.length > 0) return { ok: false, issues, domain: null };
  return {
    ok: true,
    issues: [],
    domain: {
      owner: DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
      schema: DOMAIN_MODEL_SCHEMA,
      domainModelVersion,
      business: { name: businessName, description: businessDescription, domain: businessDomain },
      requirements,
      contexts,
      capabilities,
      entities,
      workflows,
      roles,
      rules,
      ...(events.length > 0 ? { events } : {}),
      ...(unresolvedDecisions.length > 0 ? { unresolvedDecisions } : {}),
    },
  };
}

export function domainEntity(
  domain: DomainModel,
  id: string
): DomainEntity | null {
  return domain.entities.find((entity) => entity.id === id) ?? null;
}
