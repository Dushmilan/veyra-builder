import {
  DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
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
import type {
  BaselineCapabilityCatalogue,
  UiCompositionRegistry,
} from "./catalogue";
import type { DomainModel } from "./domain-model";
import {
  APP_CONDITION_OPS,
  type AppCondition,
  type AppConditionOp,
  type JsonValue,
} from "../app-spec";

/**
 * Layer 3 — Domain-driven UI specification.
 *
 * Declarative navigation, dashboards, pages and role experiences derived from
 * the domain model and composed from the UI composition registry. The
 * compiler translates App Spec-expressible parts and reports explicit
 * custom-frontend / platform-extension / unresolved requirements for the rest;
 * unsupported semantics are never dropped silently.
 */

export const UI_SPEC_SCHEMA = "veyra-ui-spec-1" as const;
export const UI_SPEC_VERSION = "1.0.0" as const;

export const UI_EXPRESSIBILITY = [
  "app_spec",
  "custom_frontend",
  "platform_unsupported",
  "unresolved",
] as const;
export type UiExpressibility = (typeof UI_EXPRESSIBILITY)[number];

export const UI_SECTION_DATA_ACCESS = [
  "app_spec_runtime",
  "platform_api",
  "domain_service",
  "none",
] as const;
export type UiSectionDataAccess = (typeof UI_SECTION_DATA_ACCESS)[number];

export const UI_QUALITY_DIMENSIONS = [
  "domain_alignment",
  "information_architecture",
  "composition",
  "consistency",
  "usability",
  "accessibility",
] as const;
export type UiQualityDimension = (typeof UI_QUALITY_DIMENSIONS)[number];

export const UI_QUALITY_CONSTRAINTS = [
  { id: "no_duplicate_components", requirement: "No duplicated component implementations without explicit justification." },
  { id: "no_direct_db_access", requirement: "No direct database access from presentation components." },
  { id: "no_ui_permission_logic", requirement: "No arbitrary permission logic in UI components; only declared domain roles." },
  { id: "no_invented_fields", requirement: "No invented business fields outside declared domain entity fields." },
  { id: "no_purposeless_pages", requirement: "No UI pages without a defined domain purpose and context." },
  { id: "no_dangling_navigation", requirement: "No navigation entries pointing to nonexistent pages, dashboards, entities or capabilities." },
  { id: "no_design_system_bypass", requirement: "No generated components bypassing the composition registry without justification." },
] as const;

export interface UiNavigationItem {
  id: string;
  label: string;
  target: { type: "page" | "dashboard" | "entity"; id: string };
  capability?: string;
  icon?: string;
}

export interface UiCardSpec {
  type: "metric" | "list";
  entity: string;
  aggregate?: "count" | "sum" | "avg";
  field?: string;
  limit?: number;
  /** App Spec-compatible card filter condition (leaf or all/any/not tree). */
  filter?: AppCondition;
}

export interface UiSection {
  id: string;
  title?: string;
  component: string;
  source: string;
  capability?: string;
  entity?: string;
  fields?: string[];
  dataAccess?: UiSectionDataAccess;
  roles?: string[];
  card?: UiCardSpec;
}

export interface UiCustomComponent {
  id: string;
  registryEquivalent?: string;
  justification: string;
  designSystemBypass?: boolean;
}

export interface UiViewSpec {
  type: "table" | "list" | "board" | "calendar";
  columns?: string[];
  groupBy?: string;
  dateField?: string;
}

export interface UiPage {
  id: string;
  domainContext: string;
  purpose: string;
  roles: string[];
  capabilities: string[];
  archetype: string;
  entity?: string;
  expressibility: UiExpressibility;
  sections: UiSection[];
  customComponents?: UiCustomComponent[];
  view?: UiViewSpec;
  requirementRefs: string[];
}

export interface UiDashboard {
  id: string;
  name: string;
  purpose: string;
  roles: string[];
  capabilities: string[];
  expressibility: UiExpressibility;
  sections: UiSection[];
  customComponents?: UiCustomComponent[];
  requirementRefs: string[];
}

export interface UiRoleExperience {
  role: string;
  landingPage?: string;
  navigation: string[];
}

export interface UiSpec {
  owner: "pipeline";
  schema: typeof UI_SPEC_SCHEMA;
  uiSpecVersion: string;
  application: { name: string; purpose: string };
  navigation: UiNavigationItem[];
  dashboards: UiDashboard[];
  pages: UiPage[];
  roleExperiences: UiRoleExperience[];
  accessibility: { requirements: string[] };
}

export interface UiSpecValidationResult {
  ok: boolean;
  issues: DomainArchitectureIssue[];
  uiSpec: UiSpec | null;
}

const NAV_TARGET_TYPES = ["page", "dashboard", "entity"] as const;
const VIEW_TYPES = ["table", "list", "board", "calendar"] as const;
const CARD_TYPES = ["metric", "list"] as const;
const AGGREGATES = ["count", "sum", "avg"] as const;

const CARD_FILTER_OPS = new Set<string>(APP_CONDITION_OPS);
const CARD_FILTER_NO_VALUE_OPS = new Set<string>(["is_empty", "is_not_empty", "changed"]);
const CARD_FILTER_COMPARISON_OPS = new Set<string>(["eq", "neq", "gt", "gte", "lt", "lte"]);
const CARD_FILTER_ARRAY_OPS = new Set<string>(["in", "not_in"]);
const CARD_FILTER_LEAF_KEYS = ["field", "op", "value", "otherField"];
const CARD_FILTER_MAX_DEPTH = 16;

function validateCardCondition(
  raw: unknown,
  path: string,
  knownFields: Set<string> | null,
  issues: DomainArchitectureIssue[],
  depth = 0
): AppCondition | undefined {
  if (depth > CARD_FILTER_MAX_DEPTH) {
    issues.push({
      path,
      message: `${path}: condition nesting exceeds maximum depth of ${CARD_FILTER_MAX_DEPTH}`,
    });
    return undefined;
  }
  if (!isRecord(raw)) {
    issues.push({ path, message: `${path}: must be a condition object` });
    return undefined;
  }
  const hasAll = Object.prototype.hasOwnProperty.call(raw, "all");
  const hasAny = Object.prototype.hasOwnProperty.call(raw, "any");
  const hasNot = Object.prototype.hasOwnProperty.call(raw, "not");
  const combinators = Number(hasAll) + Number(hasAny) + Number(hasNot);
  if (combinators > 0) {
    if (combinators > 1) {
      issues.push({
        path,
        message: `${path}: condition must use exactly one of all, any or not`,
      });
      return undefined;
    }
    if (hasAll || hasAny) {
      const key = hasAll ? "all" : "any";
      checkAllowedKeys(raw, path, [key], issues);
      const arr = raw[key];
      if (!Array.isArray(arr) || arr.length === 0) {
        issues.push({
          path: `${path}.${key}`,
          message: `${path}.${key}: must be a non-empty array of conditions`,
        });
        return undefined;
      }
      const out: AppCondition[] = [];
      arr.forEach((item, idx) => {
        const cond = validateCardCondition(
          item,
          `${path}.${key}[${idx}]`,
          knownFields,
          issues,
          depth + 1
        );
        if (cond) out.push(cond);
      });
      return key === "all" ? { all: out } : { any: out };
    }
    checkAllowedKeys(raw, path, ["not"], issues);
    const nested = validateCardCondition(raw.not, `${path}.not`, knownFields, issues, depth + 1);
    return nested ? { not: nested } : undefined;
  }
  checkAllowedKeys(raw, path, CARD_FILTER_LEAF_KEYS, issues);
  const field = readString(raw.field, `${path}.field`, issues, { required: true, max: 80 });
  if (field && knownFields && !knownFields.has(field)) {
    issues.push({
      path: `${path}.field`,
      message: `${path}.field: unknown field ${JSON.stringify(field)} on the card entity`,
    });
  }
  const opRaw = readString(raw.op, `${path}.op`, issues, { required: true, max: 32 });
  let op: AppConditionOp | undefined;
  if (opRaw) {
    if (!CARD_FILTER_OPS.has(opRaw)) {
      issues.push({
        path: `${path}.op`,
        message: `${path}.op: unknown condition op ${JSON.stringify(opRaw)} (allowed: ${APP_CONDITION_OPS.join(", ")})`,
      });
    } else {
      op = opRaw as AppConditionOp;
    }
  }
  const hasValue = Object.prototype.hasOwnProperty.call(raw, "value") && raw.value !== undefined;
  let otherField: string | undefined;
  const hasOtherField =
    Object.prototype.hasOwnProperty.call(raw, "otherField") && raw.otherField !== undefined;
  if (hasOtherField) {
    otherField = readString(raw.otherField, `${path}.otherField`, issues, {
      required: true,
      max: 80,
    });
    if (otherField && knownFields && !knownFields.has(otherField)) {
      issues.push({
        path: `${path}.otherField`,
        message: `${path}.otherField: unknown field ${JSON.stringify(otherField)} on the card entity`,
      });
    }
  }
  if (op) {
    if (CARD_FILTER_NO_VALUE_OPS.has(op)) {
      if (hasValue) {
        issues.push({
          path: `${path}.value`,
          message: `${path}.value: value is not allowed for condition op "${op}"`,
        });
      }
      if (hasOtherField) {
        issues.push({
          path: `${path}.otherField`,
          message: `${path}.otherField: otherField is not allowed for condition op "${op}"`,
        });
      }
    } else if (CARD_FILTER_ARRAY_OPS.has(op)) {
      if (!hasValue) {
        issues.push({
          path: `${path}.value`,
          message: `${path}.value: value is required for condition op "${op}"`,
        });
      } else if (!Array.isArray(raw.value)) {
        issues.push({
          path: `${path}.value`,
          message: `${path}.value: must be an array for condition op "${op}"`,
        });
      }
      if (hasOtherField) {
        issues.push({
          path: `${path}.otherField`,
          message: `${path}.otherField: otherField is not allowed for condition op "${op}"`,
        });
      }
    } else if (CARD_FILTER_COMPARISON_OPS.has(op)) {
      if (!hasValue && !hasOtherField) {
        issues.push({
          path,
          message: `${path}: condition op "${op}" requires value or otherField`,
        });
      }
      if (hasValue && hasOtherField) {
        issues.push({
          path,
          message: `${path}: condition must provide either value or otherField, not both`,
        });
      }
    } else if (op === "contains") {
      if (!hasValue) {
        issues.push({
          path: `${path}.value`,
          message: `${path}.value: value is required for condition op "${op}"`,
        });
      }
      if (hasOtherField) {
        issues.push({
          path: `${path}.otherField`,
          message: `${path}.otherField: otherField is not allowed for condition op "${op}"`,
        });
      }
    }
  }
  if (!field || !op) return undefined;
  return {
    field,
    op,
    ...(hasValue ? { value: raw.value as JsonValue } : {}),
    ...(otherField ? { otherField } : {}),
  };
}

export function validateUiSpec(
  input: unknown,
  opts: {
    domain: DomainModel;
    registry: UiCompositionRegistry;
    catalogue?: BaselineCapabilityCatalogue;
  }
): UiSpecValidationResult {
  void opts.catalogue;
  const issues: DomainArchitectureIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [{ path: "uiSpec", message: "uiSpec: must be an object" }],
      uiSpec: null,
    };
  }
  validateArtifactEnvelope(
    input,
    { path: "uiSpec", schema: UI_SPEC_SCHEMA, owner: DOMAIN_ARCHITECTURE_OWNER_PIPELINE },
    issues
  );
  checkAllowedKeys(
    input,
    "uiSpec",
    [
      "owner",
      "schema",
      "uiSpecVersion",
      "sourceRevision",
      "integrity",
      "application",
      "navigation",
      "dashboards",
      "pages",
      "roleExperiences",
      "accessibility",
    ],
    issues
  );
  const uiSpecVersion = readString(input.uiSpecVersion, "uiSpec.uiSpecVersion", issues, {
    required: true,
    max: 40,
  });
  if (uiSpecVersion && uiSpecVersion !== UI_SPEC_VERSION) {
    issues.push({
      path: "uiSpec.uiSpecVersion",
      message: `uiSpec.uiSpecVersion: unsupported version ${JSON.stringify(uiSpecVersion)}`,
    });
  }
  if (!isRecord(input.application)) {
    issues.push({ path: "uiSpec.application", message: "uiSpec.application: must be an object" });
  } else {
    checkAllowedKeys(input.application, "uiSpec.application", ["name", "purpose"], issues);
  }
  const applicationRaw = isRecord(input.application) ? input.application : {};
  const application = {
    name: readString(applicationRaw.name, "uiSpec.application.name", issues, {
      required: true,
      max: 200,
    }),
    purpose: readString(applicationRaw.purpose, "uiSpec.application.purpose", issues, {
      required: true,
      max: 1000,
    }),
  };

  const domainContexts = new Set(opts.domain.contexts.map((c) => c.id));
  const domainCapabilities = new Set(opts.domain.capabilities.map((c) => c.id));
  const domainEntities = new Map(opts.domain.entities.map((e) => [e.id, e]));
  const domainRoles = new Set(opts.domain.roles.map((r) => r.id));
  const domainRequirements = new Set(opts.domain.requirements.map((r) => r.id));
  const domainFieldsByEntity = new Map<string, Set<string>>();
  for (const entity of opts.domain.entities) {
    domainFieldsByEntity.set(entity.id, new Set(entity.fields.map((f) => f.key)));
  }

  const registryComponents = new Map(opts.registry.components.map((c) => [c.id, c]));
  const registryArchetypes = new Map(opts.registry.pageArchetypes.map((a) => [a.id, a]));
  const registryAccessibility = new Set(opts.registry.accessibility.map((a) => a.id));

  // accessibility
  let accessibilityRequirements: string[] = [];
  if (!isRecord(input.accessibility)) {
    issues.push({
      path: "uiSpec.accessibility",
      message: "uiSpec.accessibility: must be an object with requirements",
    });
  } else {
    checkAllowedKeys(input.accessibility, "uiSpec.accessibility", ["requirements"], issues);
    accessibilityRequirements = readStringArray(
      input.accessibility.requirements,
      "uiSpec.accessibility.requirements",
      issues,
      { required: true, maxItems: 40, itemMax: 500 }
    );
    if (accessibilityRequirements.length === 0) {
      issues.push({
        path: "uiSpec.accessibility.requirements",
        message: "uiSpec.accessibility.requirements: at least one accessibility requirement is required",
      });
    }
  }

  // Global custom component definitions
  const customComponentDefs = new Map<
    string,
    { definition: string; justification: string; pageId: string }
  >();

  const validateCustomComponents = (
    raw: unknown,
    base: string,
    ownerId: string
  ): UiCustomComponent[] => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      issues.push({ path: base, message: `${base}: must be an array when present` });
      return [];
    }
    const out: UiCustomComponent[] = [];
    const ids: string[] = [];
    raw.forEach((entry, index) => {
      const path = `${base}[${index}]`;
      if (!isRecord(entry)) {
        issues.push({ path, message: `${path}: must be an object` });
        return;
      }
      checkAllowedKeys(
        entry,
        path,
        ["id", "registryEquivalent", "justification", "designSystemBypass"],
        issues
      );
      const id = readSlug(entry.id, `${path}.id`, issues);
      ids.push(id);
      const registryEquivalent =
        entry.registryEquivalent === undefined
          ? undefined
          : readString(entry.registryEquivalent, `${path}.registryEquivalent`, issues, {
              max: 80,
            });
      if (registryEquivalent && !registryComponents.has(registryEquivalent)) {
        issues.push({
          path: `${path}.registryEquivalent`,
          message: `${path}.registryEquivalent: unknown registry component ${JSON.stringify(registryEquivalent)}`,
        });
      }
      const justification = readString(entry.justification, `${path}.justification`, issues, {
        required: true,
        max: 1000,
      });
      if (entry.designSystemBypass !== undefined && typeof entry.designSystemBypass !== "boolean") {
        issues.push({
          path: `${path}.designSystemBypass`,
          message: `${path}.designSystemBypass: must be a boolean`,
        });
      }
      if (registryComponents.has(id)) {
        issues.push({
          path: `${path}.id`,
          message: `${path}.id: ${JSON.stringify(id)} is already a composition registry component; register custom components with a distinct id`,
        });
      }
      const def = {
        id,
        ...(registryEquivalent ? { registryEquivalent } : {}),
        justification,
        ...(entry.designSystemBypass === true ? { designSystemBypass: true } : {}),
      };
      const definition = JSON.stringify({ id, registryEquivalent: registryEquivalent ?? null, justification });
      const existing = customComponentDefs.get(id);
      if (existing && existing.definition !== definition) {
        issues.push({
          path: `${path}.justification`,
          message: `${path}: duplicate custom component ${JSON.stringify(id)} has a different justification/contract (${existing.pageId})`,
        });
      } else if (!existing) {
        customComponentDefs.set(id, { definition, justification, pageId: ownerId });
      }
      out.push(def);
    });
    duplicateIds(ids, base, issues);
    return out;
  };

  const validateSection = (
    raw: unknown,
    base: string,
    ctx: {
      ownerId: string;
      expressibility: UiExpressibility;
      customIds: Set<string>;
      pageEntity?: string;
    }
  ): UiSection | null => {
    if (!isRecord(raw)) {
      issues.push({ path: base, message: `${base}: must be an object` });
      return null;
    }
    checkAllowedKeys(
      raw,
      base,
      [
        "id",
        "title",
        "component",
        "source",
        "capability",
        "entity",
        "fields",
        "dataAccess",
        "roles",
        "card",
      ],
      issues
    );
    const id = readSlug(raw.id, `${base}.id`, issues);
    const component = readSlug(raw.component, `${base}.component`, issues);
    const registryComponent = registryComponents.get(component);
    if (component) {
      if (registryComponent) {
        if (ctx.expressibility === "app_spec" && registryComponent.renderer !== "app_spec") {
          issues.push({
            path: `${base}.component`,
            message: `${base}.component: ${JSON.stringify(component)} is a custom-frontend component; app_spec pages may only compose registry components with renderer "app_spec"`,
          });
        }
      } else if (!ctx.customIds.has(component)) {
        issues.push({
          path: `${base}.component`,
          message: `${base}.component: unknown composition component ${JSON.stringify(component)}; register custom components with justification`,
        });
      } else if (ctx.expressibility === "app_spec") {
        issues.push({
          path: `${base}.component`,
          message: `${base}.component: app_spec pages may only use composition registry components rendered by the App Spec runtime, not custom component ${JSON.stringify(component)}`,
        });
      }
    }
    const title =
      raw.title === undefined
        ? undefined
        : readString(raw.title, `${base}.title`, issues, { max: 200 });
    const source = readString(raw.source, `${base}.source`, issues, { required: true, max: 200 });
    const capability =
      raw.capability === undefined
        ? undefined
        : readString(raw.capability, `${base}.capability`, issues, { max: 80 });
    if (capability && !domainCapabilities.has(capability)) {
      issues.push({
        path: `${base}.capability`,
        message: `${base}.capability: unknown domain capability ${JSON.stringify(capability)}`,
      });
    }
    const entity =
      raw.entity === undefined
        ? undefined
        : readString(raw.entity, `${base}.entity`, issues, { max: 80 });
    if (entity && !domainEntities.has(entity)) {
      issues.push({
        path: `${base}.entity`,
        message: `${base}.entity: unknown domain entity ${JSON.stringify(entity)}`,
      });
    }
    const fields =
      raw.fields === undefined
        ? undefined
        : readStringArray(raw.fields, `${base}.fields`, issues, { maxItems: 60, itemMax: 80 });
    const targetEntity = entity ?? ctx.pageEntity;
    if (fields && fields.length > 0) {
      if (!targetEntity) {
        issues.push({
          path: `${base}.fields`,
          message: `${base}.fields: section fields require the page/section to reference a domain entity`,
        });
      } else {
        const known = domainFieldsByEntity.get(targetEntity) ?? new Set<string>();
        fields.forEach((fieldKey, idx) => {
          if (!known.has(fieldKey)) {
            issues.push({
              path: `${base}.fields[${idx}]`,
              message: `${base}.fields[${idx}]: unknown field ${JSON.stringify(fieldKey)} on entity ${JSON.stringify(targetEntity)} (invented business fields are not allowed)`,
            });
          }
        });
      }
    }
    let dataAccess: UiSectionDataAccess | undefined;
    if (raw.dataAccess !== undefined) {
      if (
        typeof raw.dataAccess !== "string" ||
        !(UI_SECTION_DATA_ACCESS as readonly string[]).includes(raw.dataAccess)
      ) {
        issues.push({
          path: `${base}.dataAccess`,
          message: `${base}.dataAccess: must be one of ${UI_SECTION_DATA_ACCESS.join("|")} (direct database access from presentation components is forbidden)`,
        });
      } else {
        dataAccess = raw.dataAccess as UiSectionDataAccess;
      }
    }
    const roles =
      raw.roles === undefined
        ? undefined
        : readStringArray(raw.roles, `${base}.roles`, issues, { maxItems: 20, itemMax: 80 });
    (roles ?? []).forEach((roleId, idx) => {
      if (!domainRoles.has(roleId)) {
        issues.push({
          path: `${base}.roles[${idx}]`,
          message: `${base}.roles[${idx}]: unknown domain role ${JSON.stringify(roleId)} (arbitrary UI permission logic is not allowed)`,
        });
      }
    });
    let card: UiCardSpec | undefined;
    if (raw.card !== undefined) {
      const cb = `${base}.card`;
      if (!isRecord(raw.card)) {
        issues.push({ path: cb, message: `${cb}: must be an object` });
      } else {
        checkAllowedKeys(
          raw.card,
          cb,
          ["type", "entity", "aggregate", "field", "limit", "filter"],
          issues
        );
        const cardType = readEnum(raw.card.type, CARD_TYPES, `${cb}.type`, issues) ?? "metric";
        const cardEntity = readString(raw.card.entity, `${cb}.entity`, issues, {
          required: true,
          max: 80,
        });
        if (cardEntity && !domainEntities.has(cardEntity)) {
          issues.push({
            path: `${cb}.entity`,
            message: `${cb}.entity: unknown domain entity ${JSON.stringify(cardEntity)}`,
          });
        }
        const aggregate =
          raw.card.aggregate === undefined
            ? undefined
            : readEnum(raw.card.aggregate, AGGREGATES, `${cb}.aggregate`, issues);
        const cardField =
          raw.card.field === undefined
            ? undefined
            : readString(raw.card.field, `${cb}.field`, issues, { max: 80 });
        if (cardField) {
          const known = domainFieldsByEntity.get(cardEntity) ?? new Set<string>();
          if (!known.has(cardField)) {
            issues.push({
              path: `${cb}.field`,
              message: `${cb}.field: unknown field ${JSON.stringify(cardField)} on entity ${JSON.stringify(cardEntity)}`,
            });
          }
        }
        if (cardType === "metric" && (aggregate === "sum" || aggregate === "avg") && !cardField) {
          issues.push({
            path: `${cb}.field`,
            message: `${cb}.field: aggregate ${aggregate} requires a field`,
          });
        }
        let limit: number | undefined;
        if (raw.card.limit !== undefined) {
          if (typeof raw.card.limit !== "number" || !Number.isInteger(raw.card.limit) || raw.card.limit <= 0) {
            issues.push({ path: `${cb}.limit`, message: `${cb}.limit: must be a positive integer` });
          } else {
            limit = raw.card.limit;
          }
        }
        const cardFilter =
          raw.card.filter === undefined
            ? undefined
            : validateCardCondition(
                raw.card.filter,
                `${cb}.filter`,
                domainEntities.has(cardEntity) ? domainFieldsByEntity.get(cardEntity) ?? null : null,
                issues
              );
        card = {
          type: cardType,
          entity: cardEntity,
          ...(aggregate ? { aggregate } : {}),
          ...(cardField ? { field: cardField } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cardFilter ? { filter: cardFilter } : {}),
        };
      }
    }
    return {
      id,
      ...(title ? { title } : {}),
      component,
      source,
      ...(capability ? { capability } : {}),
      ...(entity ? { entity } : {}),
      ...(fields ? { fields } : {}),
      ...(dataAccess ? { dataAccess } : {}),
      ...(roles ? { roles } : {}),
      ...(card ? { card } : {}),
    };
  };

  // pages
  const pages: UiPage[] = [];
  const pageIds = new Set<string>();
  if (!Array.isArray(input.pages) || input.pages.length === 0) {
    issues.push({ path: "uiSpec.pages", message: "uiSpec.pages: must be a non-empty array" });
  } else {
    const ids: string[] = [];
    input.pages.forEach((raw, index) => {
      const base = `uiSpec.pages[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      checkAllowedKeys(
        raw,
        base,
        [
          "id",
          "domainContext",
          "purpose",
          "roles",
          "capabilities",
          "archetype",
          "entity",
          "expressibility",
          "sections",
          "customComponents",
          "view",
          "requirementRefs",
        ],
        issues
      );
      const id = readSlug(raw.id, `${base}.id`, issues);
      ids.push(id);
      if (id) pageIds.add(id);
      const domainContext = readString(raw.domainContext, `${base}.domainContext`, issues, {
        required: true,
        max: 80,
      });
      if (domainContext && !domainContexts.has(domainContext)) {
        issues.push({
          path: `${base}.domainContext`,
          message: `${base}.domainContext: unknown domain context ${JSON.stringify(domainContext)}`,
        });
      }
      const purpose = readString(raw.purpose, `${base}.purpose`, issues, {
        required: true,
        max: 1000,
      });
      const roles = readStringArray(raw.roles, `${base}.roles`, issues, {
        required: true,
        maxItems: 20,
        itemMax: 80,
      });
      roles.forEach((roleId, idx) => {
        if (!domainRoles.has(roleId)) {
          issues.push({
            path: `${base}.roles[${idx}]`,
            message: `${base}.roles[${idx}]: unknown domain role ${JSON.stringify(roleId)}`,
          });
        }
      });
      const capabilities = readStringArray(raw.capabilities, `${base}.capabilities`, issues, {
        required: true,
        maxItems: 40,
        itemMax: 80,
      });
      capabilities.forEach((capId, idx) => {
        if (!domainCapabilities.has(capId)) {
          issues.push({
            path: `${base}.capabilities[${idx}]`,
            message: `${base}.capabilities[${idx}]: unknown domain capability ${JSON.stringify(capId)}`,
          });
        }
      });
      const archetype = readString(raw.archetype, `${base}.archetype`, issues, {
        required: true,
        max: 80,
      });
      const archetypeDef = registryArchetypes.get(archetype);
      if (archetype && !archetypeDef) {
        issues.push({
          path: `${base}.archetype`,
          message: `${base}.archetype: unknown page archetype ${JSON.stringify(archetype)}`,
        });
      }
      const expressibility =
        readEnum(raw.expressibility, UI_EXPRESSIBILITY, `${base}.expressibility`, issues) ??
        "unresolved";
      const entity =
        raw.entity === undefined
          ? undefined
          : readString(raw.entity, `${base}.entity`, issues, { max: 80 });
      if (entity && !domainEntities.has(entity)) {
        issues.push({
          path: `${base}.entity`,
          message: `${base}.entity: unknown domain entity ${JSON.stringify(entity)}`,
        });
      }
      if (expressibility === "app_spec" && !entity) {
        issues.push({
          path: `${base}.entity`,
          message: `${base}.entity: app_spec pages must reference the domain entity compiled into App Spec`,
        });
      }
      if (expressibility === "unresolved" && capabilities.length === 0) {
        // unresolved pages are allowed to omit capabilities until the decision lands
      } else if (capabilities.length === 0) {
        issues.push({
          path: `${base}.capabilities`,
          message: `${base}.capabilities: pages must serve at least one domain capability`,
        });
      }
      const customComponents = validateCustomComponents(
        raw.customComponents,
        `${base}.customComponents`,
        id
      );
      const customIds = new Set(customComponents.map((c) => c.id));
      const customByld = new Map(customComponents.map((c) => [c.id, c]));
      const sections: UiSection[] = [];
      if (!Array.isArray(raw.sections) || raw.sections.length === 0) {
        if (expressibility === "app_spec" || expressibility === "custom_frontend") {
          issues.push({ path: `${base}.sections`, message: `${base}.sections: must be a non-empty array` });
        }
      } else {
        raw.sections.forEach((sectionRaw, sIdx) => {
          const section = validateSection(sectionRaw, `${base}.sections[${sIdx}]`, {
            ownerId: id,
            expressibility,
            customIds,
            pageEntity: entity,
          });
          if (section) sections.push(section);
        });
        duplicateIds(sections.map((s) => s.id), `${base}.sections`, issues);
        if (archetypeDef) {
          for (const section of sections) {
            const customEquivalent = customByld.get(section.component)?.registryEquivalent;
            const allowed =
              archetypeDef.allowedSections.includes(section.component) ||
              (customEquivalent !== undefined &&
                archetypeDef.allowedSections.includes(customEquivalent));
            if (!allowed) {
              issues.push({
                path: `${base}.sections`,
                message: `${base}: section ${section.id} uses ${section.component}, which archetype ${archetype} does not allow`,
              });
            }
          }
        }
      }
      let view: UiViewSpec | undefined;
      if (raw.view !== undefined) {
        const vb = `${base}.view`;
        if (!isRecord(raw.view)) {
          issues.push({ path: vb, message: `${vb}: must be an object` });
        } else {
          checkAllowedKeys(raw.view, vb, ["type", "columns", "groupBy", "dateField"], issues);
          const type = readEnum(raw.view.type, VIEW_TYPES, `${vb}.type`, issues) ?? "table";
          const columns =
            raw.view.columns === undefined
              ? undefined
              : readStringArray(raw.view.columns, `${vb}.columns`, issues, {
                  maxItems: 40,
                  itemMax: 80,
                });
          const groupBy =
            raw.view.groupBy === undefined
              ? undefined
              : readString(raw.view.groupBy, `${vb}.groupBy`, issues, { max: 80 });
          const dateField =
            raw.view.dateField === undefined
              ? undefined
              : readString(raw.view.dateField, `${vb}.dateField`, issues, { max: 80 });
          if (!entity) {
            issues.push({ path: vb, message: `${vb}: view requires the page to reference a domain entity` });
          } else {
            const known = domainFieldsByEntity.get(entity) ?? new Set<string>();
            const knownEntity = domainEntities.get(entity);
            (columns ?? []).forEach((col, idx) => {
              if (!known.has(col)) {
                issues.push({
                  path: `${vb}.columns[${idx}]`,
                  message: `${vb}.columns[${idx}]: unknown field ${JSON.stringify(col)} on entity ${JSON.stringify(entity)}`,
                });
              }
            });
            if (groupBy && !known.has(groupBy)) {
              issues.push({
                path: `${vb}.groupBy`,
                message: `${vb}.groupBy: unknown field ${JSON.stringify(groupBy)} on entity ${JSON.stringify(entity)}`,
              });
            } else if (type === "board" && !groupBy) {
              issues.push({ path: `${vb}.groupBy`, message: `${vb}.groupBy: board views require groupBy` });
            } else if (groupBy && knownEntity) {
              const field = knownEntity.fields.find((f) => f.key === groupBy);
              if (!field || (field.type !== "select" && field.type !== "multi_select")) {
                issues.push({
                  path: `${vb}.groupBy`,
                  message: `${vb}.groupBy: groupBy field must be a select field`,
                });
              }
            }
            if (type === "calendar" && !dateField) {
              issues.push({ path: `${vb}.dateField`, message: `${vb}.dateField: calendar views require dateField` });
            }
            if (dateField && !known.has(dateField)) {
              issues.push({
                path: `${vb}.dateField`,
                message: `${vb}.dateField: unknown field ${JSON.stringify(dateField)} on entity ${JSON.stringify(entity)}`,
              });
            } else if (dateField && knownEntity) {
              const field = knownEntity.fields.find((f) => f.key === dateField);
              if (!field || (field.type !== "date" && field.type !== "datetime")) {
                issues.push({
                  path: `${vb}.dateField`,
                  message: `${vb}.dateField: calendar dateField must be a date or datetime field`,
                });
              }
            }
          }
          view = {
            type,
            ...(columns ? { columns } : {}),
            ...(groupBy ? { groupBy } : {}),
            ...(dateField ? { dateField } : {}),
          };
        }
      }
      const requirementRefs = readStringArray(
        raw.requirementRefs,
        `${base}.requirementRefs`,
        issues,
        { maxItems: 40, itemMax: 120 }
      );
      requirementRefs.forEach((ref, refIdx) => {
        if (!domainRequirements.has(ref)) {
          issues.push({
            path: `${base}.requirementRefs[${refIdx}]`,
            message: `${base}.requirementRefs[${refIdx}]: unknown requirement ${JSON.stringify(ref)}`,
          });
        }
      });
      if (expressibility !== "unresolved" && requirementRefs.length === 0) {
        issues.push({
          path: `${base}.requirementRefs`,
          message: `${base}.requirementRefs: pages must trace to at least one domain requirement`,
        });
      }
      pages.push({
        id,
        domainContext,
        purpose,
        roles,
        capabilities,
        archetype,
        ...(entity ? { entity } : {}),
        expressibility,
        sections,
        ...(customComponents.length > 0 ? { customComponents } : {}),
        ...(view ? { view } : {}),
        requirementRefs,
      });
    });
    duplicateIds(ids, "uiSpec.pages", issues);
  }

  // dashboards
  const dashboards: UiDashboard[] = [];
  const dashboardIds = new Set<string>();
  if (input.dashboards !== undefined) {
    if (!Array.isArray(input.dashboards)) {
      issues.push({ path: "uiSpec.dashboards", message: "uiSpec.dashboards: must be an array" });
    } else {
      const ids: string[] = [];
      input.dashboards.forEach((raw, index) => {
        const base = `uiSpec.dashboards[${index}]`;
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
            "purpose",
            "roles",
            "capabilities",
            "expressibility",
            "sections",
            "customComponents",
            "requirementRefs",
          ],
          issues
        );
        const id = readSlug(raw.id, `${base}.id`, issues);
        ids.push(id);
        if (id) dashboardIds.add(id);
        const roles = readStringArray(raw.roles, `${base}.roles`, issues, {
          required: true,
          maxItems: 20,
          itemMax: 80,
        });
        roles.forEach((roleId, idx) => {
          if (!domainRoles.has(roleId)) {
            issues.push({
              path: `${base}.roles[${idx}]`,
              message: `${base}.roles[${idx}]: unknown domain role ${JSON.stringify(roleId)}`,
            });
          }
        });
        const capabilities = readStringArray(raw.capabilities, `${base}.capabilities`, issues, {
          required: true,
          maxItems: 40,
          itemMax: 80,
        });
        capabilities.forEach((capId, idx) => {
          if (!domainCapabilities.has(capId)) {
            issues.push({
              path: `${base}.capabilities[${idx}]`,
              message: `${base}.capabilities[${idx}]: unknown domain capability ${JSON.stringify(capId)}`,
            });
          }
        });
        const expressibility =
          readEnum(raw.expressibility, UI_EXPRESSIBILITY, `${base}.expressibility`, issues) ??
          "unresolved";
        const customComponents = validateCustomComponents(
          raw.customComponents,
          `${base}.customComponents`,
          id
        );
        const customIds = new Set(customComponents.map((c) => c.id));
        const sections: UiSection[] = [];
        if (!Array.isArray(raw.sections) || raw.sections.length === 0) {
          if (expressibility === "app_spec" || expressibility === "custom_frontend") {
            issues.push({ path: `${base}.sections`, message: `${base}.sections: must be a non-empty array` });
          }
        } else {
          raw.sections.forEach((sectionRaw, sIdx) => {
            const section = validateSection(sectionRaw, `${base}.sections[${sIdx}]`, {
              ownerId: id,
              expressibility,
              customIds,
            });
            if (section) {
              if (expressibility === "app_spec" && !section.card) {
                issues.push({
                  path: `${base}.sections[${sIdx}].card`,
                  message: `${base}.sections[${sIdx}].card: app_spec dashboards require an App Spec card definition for every section`,
                });
              }
              sections.push(section);
            }
          });
          duplicateIds(sections.map((s) => s.id), `${base}.sections`, issues);
        }
        const requirementRefs = readStringArray(
          raw.requirementRefs,
          `${base}.requirementRefs`,
          issues,
          { maxItems: 40, itemMax: 120 }
        );
        requirementRefs.forEach((ref, refIdx) => {
          if (!domainRequirements.has(ref)) {
            issues.push({
              path: `${base}.requirementRefs[${refIdx}]`,
              message: `${base}.requirementRefs[${refIdx}]: unknown requirement ${JSON.stringify(ref)}`,
            });
          }
        });
        if (expressibility !== "unresolved" && requirementRefs.length === 0) {
          issues.push({
            path: `${base}.requirementRefs`,
            message: `${base}.requirementRefs: dashboards must trace to at least one domain requirement`,
          });
        }
        dashboards.push({
          id,
          name: readString(raw.name, `${base}.name`, issues, { required: true, max: 200 }),
          purpose: readString(raw.purpose, `${base}.purpose`, issues, { required: true, max: 1000 }),
          roles,
          capabilities,
          expressibility,
          sections,
          ...(customComponents.length > 0 ? { customComponents } : {}),
          requirementRefs,
        });
      });
      duplicateIds(ids, "uiSpec.dashboards", issues);
    }
  }

  // navigation
  const navigation: UiNavigationItem[] = [];
  const navIds = new Set<string>();
  if (!Array.isArray(input.navigation)) {
    issues.push({ path: "uiSpec.navigation", message: "uiSpec.navigation: must be an array" });
  } else {
    const ids: string[] = [];
    input.navigation.forEach((raw, index) => {
      const base = `uiSpec.navigation[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      checkAllowedKeys(raw, base, ["id", "label", "target", "capability", "icon"], issues);
      const id = readSlug(raw.id, `${base}.id`, issues);
      ids.push(id);
      if (id) navIds.add(id);
      const capability =
        raw.capability === undefined
          ? undefined
          : readString(raw.capability, `${base}.capability`, issues, { max: 80 });
      if (capability && !domainCapabilities.has(capability)) {
        issues.push({
          path: `${base}.capability`,
          message: `${base}.capability: unknown domain capability ${JSON.stringify(capability)}`,
        });
      }
      let target: UiNavigationItem["target"] = { type: "page", id: "" };
      if (!isRecord(raw.target)) {
        issues.push({ path: `${base}.target`, message: `${base}.target: must be an object` });
      } else {
        checkAllowedKeys(raw.target, `${base}.target`, ["type", "id"], issues);
        const type =
          readEnum(raw.target.type, NAV_TARGET_TYPES, `${base}.target.type`, issues) ?? "page";
        const targetId = readString(raw.target.id, `${base}.target.id`, issues, {
          required: true,
          max: 80,
        });
        if (type === "page" && targetId && !pageIds.has(targetId)) {
          issues.push({
            path: `${base}.target.id`,
            message: `${base}.target.id: navigation points to nonexistent page ${JSON.stringify(targetId)}`,
          });
        }
        if (type === "dashboard" && targetId && !dashboardIds.has(targetId)) {
          issues.push({
            path: `${base}.target.id`,
            message: `${base}.target.id: navigation points to nonexistent dashboard ${JSON.stringify(targetId)}`,
          });
        }
        if (type === "entity" && targetId && !domainEntities.has(targetId)) {
          issues.push({
            path: `${base}.target.id`,
            message: `${base}.target.id: navigation points to nonexistent entity ${JSON.stringify(targetId)}`,
          });
        }
        target = { type, id: targetId };
      }
      const icon =
        raw.icon === undefined
          ? undefined
          : readString(raw.icon, `${base}.icon`, issues, { max: 80 });
      navigation.push({
        id,
        label: readString(raw.label, `${base}.label`, issues, { required: true, max: 120 }),
        target,
        ...(capability ? { capability } : {}),
        ...(icon ? { icon } : {}),
      });
    });
    duplicateIds(ids, "uiSpec.navigation", issues);
  }

  // role experiences
  const roleExperiences: UiRoleExperience[] = [];
  if (!Array.isArray(input.roleExperiences) || input.roleExperiences.length === 0) {
    issues.push({
      path: "uiSpec.roleExperiences",
      message: "uiSpec.roleExperiences: must be a non-empty array",
    });
  } else {
    const roles: string[] = [];
    input.roleExperiences.forEach((raw, index) => {
      const base = `uiSpec.roleExperiences[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path: base, message: `${base}: must be an object` });
        return;
      }
      checkAllowedKeys(raw, base, ["role", "landingPage", "navigation"], issues);
      const role = readString(raw.role, `${base}.role`, issues, { required: true, max: 80 });
      roles.push(role);
      if (role && !domainRoles.has(role)) {
        issues.push({
          path: `${base}.role`,
          message: `${base}.role: unknown domain role ${JSON.stringify(role)}`,
        });
      }
      const landingPage =
        raw.landingPage === undefined
          ? undefined
          : readString(raw.landingPage, `${base}.landingPage`, issues, { max: 80 });
      if (landingPage && !pageIds.has(landingPage) && !dashboardIds.has(landingPage)) {
        issues.push({
          path: `${base}.landingPage`,
          message: `${base}.landingPage: unknown page or dashboard ${JSON.stringify(landingPage)}`,
        });
      }
      const navRefs = readStringArray(raw.navigation, `${base}.navigation`, issues, {
        maxItems: 40,
        itemMax: 80,
      });
      navRefs.forEach((navId, nIdx) => {
        if (!navIds.has(navId)) {
          issues.push({
            path: `${base}.navigation[${nIdx}]`,
            message: `${base}.navigation[${nIdx}]: unknown navigation item ${JSON.stringify(navId)}`,
          });
        }
      });
      roleExperiences.push({
        role,
        ...(landingPage ? { landingPage } : {}),
        navigation: navRefs,
      });
    });
    duplicateIds(roles, "uiSpec.roleExperiences", issues);
  }

  if (issues.length > 0) return { ok: false, issues, uiSpec: null };
  return {
    ok: true,
    issues: [],
    uiSpec: {
      owner: DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
      schema: UI_SPEC_SCHEMA,
      uiSpecVersion,
      application,
      navigation,
      dashboards,
      pages,
      roleExperiences,
      accessibility: { requirements: accessibilityRequirements },
    },
  };
}

export function uiSpecPrompt(): string {
  return [
    "Domain-driven UI specification rules:",
    "- Derive navigation, dashboards and pages from the business domain capabilities, workflows and roles, not from generic baseline pages.",
    "- Every page has a domainContext, purpose, roles, capabilities, a composition registry archetype and traceable requirementRefs.",
    "- Only reference composition registry components for app_spec pages (renderer must be app_spec). Register custom components with an explicit justification and declare them; never invent business fields or use direct database access.",
    "- Use explicit expressibility per page/dashboard: app_spec (compiled to App Spec v1), custom_frontend, platform_unsupported or unresolved.",
  ].join("\n");
}


