import { createHash } from "node:crypto";
import {
  assertValidBlueprint,
  type AppBlueprint,
  type SetupQuestion,
} from "./customization-brief";
import type { AppSpec } from "./app-spec";

/**
 * Deterministic App Spec contract + provenance/uncertainty model.
 *
 * The discovery model is allowed to be probabilistic. This module is the
 * deterministic boundary: it canonicalizes identifiers and layout, refuses
 * dangling structural references, and records the origin of every
 * consequential configuration value. Values that are inferred or unresolved
 * are explicitly marked blocking instead of silently becoming requirements.
 */

export const PROVENANCE_ORIGINS = [
  "customer_stated",
  "inferred",
  "baseline_derived",
  "platform_default",
  "operator_confirmed",
  "unresolved",
  "legacy_unverified",
] as const;

export type ProvenanceOrigin = (typeof PROVENANCE_ORIGINS)[number];

export const ASSUMPTION_CLASSES = [
  "currency",
  "timezone",
  "requiredness",
  "enum_values",
  "status_transitions",
  "dashboard_semantics",
  "missing_requested_behavior",
  "setup_data",
  "theme",
  "rule",
  "structural",
  "other",
] as const;

export type AssumptionClass = (typeof ASSUMPTION_CLASSES)[number];

export interface SpecDecision {
  path: string;
  origin: ProvenanceOrigin;
  evidence?: string;
  question?: string;
  blocking: boolean;
  assumptionClass: AssumptionClass;
  decisionId?: string;
  resolvedBy?: string;
  resolvedAt?: string;
}

export interface SpecProvenance {
  version: 1;
  decisions: SpecDecision[];
}

export interface ContractIssue {
  code: string;
  path: string;
  message: string;
}

export class AppSpecContractError extends Error {
  readonly issues: ContractIssue[];
  constructor(message: string, issues: ContractIssue[]) {
    super(message);
    this.name = "AppSpecContractError";
    this.issues = issues;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const NOW = () => new Date().toISOString();

/** Lower snake_case canonical key; deterministic and idempotent. */
export function canonicalKey(raw: string): string {
  let key = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
  if (key.length === 0) key = "item";
  if (!/^[a-z]/.test(key)) key = `x_${key}`;
  return key.slice(0, 64).replace(/_+$/g, "") || "item";
}

const SINGULAR_EXCEPTIONS = new Set([
  "news",
  "series",
  "species",
  "lens",
  "canvas",
  "analytics",
  "address",
  "business",
  "status",
  "process",
]);

/** Conservative singularizer for canonical entity keys. */
export function singularizeKey(key: string): string {
  const k = canonicalKey(key);
  if (SINGULAR_EXCEPTIONS.has(k)) return k;
  if (k.length <= 3) return k;
  if (k.endsWith("ies") && k.length > 4) return `${k.slice(0, -3)}y`;
  if (/(?:ches|shes|xes|zes|sses|ses)$/.test(k) && k.length > 4) {
    return k.slice(0, -2);
  }
  if (k.endsWith("ss") || k.endsWith("us") || k.endsWith("is")) return k;
  if (k.endsWith("s") && !k.endsWith("ss")) return k.slice(0, -1);
  return k;
}

export function canonicalEntityKey(raw: string): string {
  return singularizeKey(raw);
}

export function assumptionClassForPath(path: string): AssumptionClass {
  if (path === "spec.app.currency") return "currency";
  if (path === "spec.app.timezone") return "timezone";
  if (path === "spec.app.theme") return "theme";
  if (path.endsWith(".required")) return "requiredness";
  if (path.endsWith(".options")) return "enum_values";
  if (path.includes(".workflow")) return "status_transitions";
  if (path === "spec.dashboards" || path.startsWith("spec.dashboards.") || path.startsWith("spec.dashboards[")) {
    return "dashboard_semantics";
  }
  if (path === "spec.rules" || path.startsWith("spec.rules.") || path.startsWith("spec.rules[")) {
    return "rule";
  }
  if (path.startsWith("setupForm")) return "setup_data";
  return "structural";
}

/**
 * Enumerate every consequential path whose value can change semantics. The
 * model must account for each with provenance; missing entries become
 * blocking `unresolved` decisions.
 */
export function consequentialPaths(blueprint: AppBlueprint): string[] {
  const spec = blueprint.spec as AppSpec;
  const paths = new Set<string>();
  paths.add("spec.app.currency");
  paths.add("spec.app.timezone");
  if (spec.app.theme) paths.add("spec.app.theme");

  for (const entity of spec.entities) {
    const entityBase = `spec.entities.${entity.key}`;
    for (const field of entity.fields) {
      paths.add(`${entityBase}.fields.${field.key}.required`);
      if (field.type === "select" || field.type === "multi_select") {
        if (Array.isArray(field.options) && field.options.length > 0) {
          paths.add(`${entityBase}.fields.${field.key}.options`);
        }
      }
      if (field.type === "relation") {
        paths.add(`${entityBase}.fields.${field.key}.relation`);
      }
    }
    if (entity.workflow) {
      paths.add(`${entityBase}.workflow`);
      paths.add(`${entityBase}.workflow.initial`);
      paths.add(`${entityBase}.workflow.transitions`);
    }
    for (const view of entity.views) {
      if (Array.isArray(view.filters) && view.filters.length > 0) {
        paths.add(`${entityBase}.views.${view.key}.filters`);
      }
    }
  }

  for (const rule of spec.rules) {
    paths.add(`spec.rules.${rule.key}`);
  }
  for (const dashboard of spec.dashboards) {
    paths.add(`spec.dashboards.${dashboard.key}`);
    for (const card of dashboard.cards) {
      paths.add(`spec.dashboards.${dashboard.key}.cards.${card.key}`);
    }
  }
  for (const section of blueprint.setupForm.sections) {
    for (const question of section.questions) {
      if (question.type === "table") {
        paths.add(`setupForm.questions.${question.key}`);
      }
    }
  }
  return [...paths].sort();
}

export function originIsBlocking(origin: ProvenanceOrigin): boolean {
  return origin === "inferred" || origin === "unresolved";
}

/**
 * Validate a raw provenance array (or `{ decisions }`) from the model. Throws
 * on malformed input; returned decisions are normalized and sorted.
 */
export function validateSpecProvenanceInput(input: unknown): SpecDecision[] {
  const rawList = Array.isArray(input)
    ? input
    : isRecord(input) && Array.isArray(input.decisions)
      ? input.decisions
      : null;
  if (!rawList) {
    throw new Error("provenance must be an array of decisions or { decisions: [...] }");
  }
  const issues: ContractIssue[] = [];
  const seen = new Set<string>();
  const out: SpecDecision[] = [];
  rawList.forEach((raw, index) => {
    const where = `provenance[${index}]`;
    if (!isRecord(raw)) {
      issues.push({ code: "PROVENANCE_SHAPE", path: where, message: "must be an object" });
      return;
    }
    const path = raw.path;
    if (!nonEmptyString(path)) {
      issues.push({ code: "PROVENANCE_PATH", path: where, message: "path must be a non-empty string" });
      return;
    }
    if (seen.has(path)) {
      issues.push({ code: "PROVENANCE_DUPLICATE_PATH", path, message: "duplicate provenance path" });
      return;
    }
    seen.add(path);
    const origin = raw.origin;
    if (typeof origin !== "string" || !(PROVENANCE_ORIGINS as readonly string[]).includes(origin)) {
      issues.push({
        code: "PROVENANCE_ORIGIN",
        path,
        message: `origin must be one of ${PROVENANCE_ORIGINS.join(", ")}`,
      });
      return;
    }
    const typedOrigin = origin as ProvenanceOrigin;
    const evidence = typeof raw.evidence === "string" && raw.evidence.trim() ? raw.evidence.trim() : undefined;
    if (typedOrigin === "customer_stated" && !evidence) {
      issues.push({
        code: "PROVENANCE_EVIDENCE_REQUIRED",
        path,
        message: "customer_stated decisions require brief evidence",
      });
      return;
    }
    const question =
      typeof raw.question === "string" && raw.question.trim() ? raw.question.trim() : undefined;
    if (typedOrigin === "unresolved" && !question) {
      issues.push({
        code: "PROVENANCE_QUESTION_REQUIRED",
        path,
        message: "unresolved decisions require an operator question",
      });
      return;
    }
    const rawClass = raw.assumptionClass;
    const assumptionClass =
      typeof rawClass === "string" && (ASSUMPTION_CLASSES as readonly string[]).includes(rawClass)
        ? (rawClass as AssumptionClass)
        : assumptionClassForPath(path);
    const decision: SpecDecision = {
      path,
      origin: typedOrigin,
      blocking: originIsBlocking(typedOrigin),
      assumptionClass,
      ...(evidence ? { evidence } : {}),
      ...(question ? { question } : {}),
    };
    if (nonEmptyString(raw.decisionId)) decision.decisionId = raw.decisionId.trim();
    if (nonEmptyString(raw.resolvedBy)) decision.resolvedBy = raw.resolvedBy.trim();
    if (nonEmptyString(raw.resolvedAt)) decision.resolvedAt = raw.resolvedAt.trim();
    out.push(decision);
  });
  if (issues.length > 0) {
    throw new AppSpecContractError(
      `invalid spec provenance: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      issues
    );
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Complete provenance for a blueprint: every consequential path missing from
 * the model's decisions is downgraded to a blocking `unresolved` decision.
 */
/** Platform defaults are only acceptable for non-semantic visual defaults. */
export const PLATFORM_DEFAULT_ALLOWED_PATHS = new Set<string>(["spec.app.theme"]);

export function normalizeProvenance(
  blueprint: AppBlueprint,
  input: unknown
): SpecProvenance {
  const supplied = validateSpecProvenanceInput(input);
  const byPath = new Map(supplied.map((d) => [d.path, d]));
  const decisions: SpecDecision[] = [];
  for (const path of consequentialPaths(blueprint)) {
    let existing = byPath.get(path);
    if (existing) {
      byPath.delete(path);
      if (existing.origin === "platform_default" && !PLATFORM_DEFAULT_ALLOWED_PATHS.has(path)) {
        existing = {
          ...existing,
          origin: "unresolved",
          blocking: true,
          question:
            existing.question ??
            `The brief does not settle ${path}; platform defaults are not allowed for semantic values. Confirm the value.`,
        };
      }
      decisions.push(existing);
    } else {
      const assumptionClass = assumptionClassForPath(path);
      decisions.push({
        path,
        origin: "unresolved",
        blocking: true,
        assumptionClass,
        question: `The brief does not settle ${path}. Confirm the value or remove this element before generation.`,
      });
    }
  }
  // Keep model-supplied decisions for paths outside the standard set (for
  // example an inferred rule sub-property) but never drop or rewrite them.
  for (const extra of byPath.values()) decisions.push(extra);
  decisions.sort((a, b) => a.path.localeCompare(b.path));
  return { version: 1, decisions };
}

export function blockingDecisions(provenance: SpecProvenance | null | undefined): SpecDecision[] {
  if (!provenance) return [];
  return provenance.decisions.filter(
    (decision) => decision.blocking || originIsBlocking(decision.origin)
  );
}

/** Provenance for legacy blueprint outputs that predate the contract. */
export function legacyProvenance(blueprint: AppBlueprint): SpecProvenance {
  const decisions: SpecDecision[] = consequentialPaths(blueprint).map((path) => ({
    path,
    origin: "legacy_unverified",
    blocking: false,
    assumptionClass: assumptionClassForPath(path),
    evidence: "legacy discovery output without provenance",
  }));
  return { version: 1, decisions };
}

export function emptyProvenance(): SpecProvenance {
  return { version: 1, decisions: [] };
}

function canonicalCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sortByKey<T extends { key: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.key.localeCompare(b.key));
}

function mapFieldRef(fields: Map<string, string>, ref: unknown): unknown {
  return typeof ref === "string" ? (fields.get(ref) ?? ref) : ref;
}

export interface CompiledBlueprint {
  blueprint: AppBlueprint;
  provenancePathMap: Record<string, string>;
}

/** Apply a longest-prefix path mapping produced by the contract compiler. */
export function remapProvenancePath(
  path: string,
  pathMap: Record<string, string>
): string {
  let bestOld = "";
  let bestNew = "";
  for (const [oldPrefix, newPrefix] of Object.entries(pathMap)) {
    if (
      (path === oldPrefix || path.startsWith(`${oldPrefix}.`)) &&
      oldPrefix.length > bestOld.length
    ) {
      bestOld = oldPrefix;
      bestNew = newPrefix;
    }
  }
  if (!bestOld) return path;
  return bestNew + path.slice(bestOld.length);
}

/**
 * Deterministic compiler for a v2 discovery blueprint.
 *
 * - canonical singular snake_case entity keys; remapped everywhere
 * - canonical snake_case field keys; sorted entities/fields/views/rules/cards
 * - canonical setup-form structure: table question key `load_<entity>`, one
 *   column per spec field with type/label/options derived from the spec,
 *   deterministic section/question ordering
 *
 * Throws `AppSpecContractError` on missing requiredness booleans, duplicate
 * canonical keys, or unknown setup-form entity/field references.
 */
export function compileDiscoveredBlueprintDetailed(raw: unknown): CompiledBlueprint {
  const provenancePathMap: Record<string, string> = {};
  if (!isRecord(raw)) {
    throw new AppSpecContractError("invalid blueprint: expected an object", [
      { code: "BLUEPRINT_SHAPE", path: "blueprint", message: "expected an object" },
    ]);
  }
  const rawSpec = isRecord(raw.spec) ? (canonicalCopy(raw.spec) as Record<string, unknown>) : null;
  const rawSetup = isRecord(raw.setupForm)
    ? (canonicalCopy(raw.setupForm) as Record<string, unknown>)
    : null;
  if (!rawSpec) {
    throw new AppSpecContractError("invalid blueprint: spec must be an object", [
      { code: "BLUEPRINT_SPEC", path: "spec", message: "must be an object" },
    ]);
  }
  if (!Array.isArray(rawSpec.entities) || !rawSetup || !Array.isArray(rawSetup.sections)) {
    throw new AppSpecContractError("invalid blueprint: spec.entities and setupForm.sections are required", [
      { code: "BLUEPRINT_SHAPE", path: "spec.entities", message: "entities and setupForm.sections are required" },
    ]);
  }

  const issues: ContractIssue[] = [];
  const entityKeyMap = new Map<string, string>();
  const seenEntityKeys = new Map<string, string>();
  for (const rawEntity of rawSpec.entities) {
    if (!isRecord(rawEntity) || typeof rawEntity.key !== "string") continue;
    const canonical = canonicalEntityKey(rawEntity.key);
    const duplicate = seenEntityKeys.get(canonical);
    if (duplicate && duplicate !== rawEntity.key) {
      issues.push({
        code: "DUPLICATE_ENTITY_KEY",
        path: `spec.entities.${rawEntity.key}`,
        message: `canonical entity key ${canonical} collides with ${duplicate}`,
      });
    }
    seenEntityKeys.set(canonical, rawEntity.key);
    entityKeyMap.set(rawEntity.key, canonical);
  }
  if (issues.length > 0) {
    throw new AppSpecContractError(
      `invalid blueprint contract: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      issues
    );
  }

  const fieldMaps = new Map<string, Map<string, string>>();
  const fieldByCanonical = new Map<string, Map<string, Record<string, unknown>>>();
  const viewMaps = new Map<string, Map<string, string>>();
  const entities = rawSpec.entities.map((rawEntity) => {
    const entity = rawEntity as Record<string, unknown>;
    const oldKey = String(entity.key);
    const key = entityKeyMap.get(oldKey)!;
    if (oldKey !== key) {
      provenancePathMap[`spec.entities.${oldKey}`] = `spec.entities.${key}`;
    }
    const fieldMap = new Map<string, string>();
    const canonicalFields = new Map<string, Record<string, unknown>>();
    const fieldsRaw = Array.isArray(entity.fields) ? entity.fields : [];
    for (const rawField of fieldsRaw) {
      if (!isRecord(rawField) || typeof rawField.key !== "string") continue;
      const canonicalField = canonicalKey(rawField.key);
      if (fieldMap.has(rawField.key) && fieldMap.get(rawField.key) !== canonicalField) {
        issues.push({
          code: "DUPLICATE_FIELD_KEY",
          path: `spec.entities.${key}.fields.${rawField.key}`,
          message: "duplicate field key",
        });
      }
      if (rawField.key !== canonicalField) {
        provenancePathMap[
          `spec.entities.${oldKey}.fields.${rawField.key}`
        ] = `spec.entities.${key}.fields.${canonicalField}`;
      }
      fieldMap.set(rawField.key, canonicalField);
      if (rawField.required === undefined) {
        issues.push({
          code: "MISSING_REQUIREDNESS",
          path: `spec.entities.${key}.fields.${canonicalField}.required`,
          message: "field.required must be explicitly true or false",
        });
      } else if (typeof rawField.required !== "boolean") {
        issues.push({
          code: "INVALID_REQUIREDNESS",
          path: `spec.entities.${key}.fields.${canonicalField}.required`,
          message: "field.required must be a boolean",
        });
      }
      const mapped: Record<string, unknown> = { ...rawField, key: canonicalField };
      if (typeof mapped.required === "boolean") mapped.required = mapped.required;
      if (isRecord(mapped.relation) && typeof mapped.relation.entity === "string") {
        mapped.relation = {
          ...mapped.relation,
          entity: entityKeyMap.get(mapped.relation.entity) ?? canonicalEntityKey(mapped.relation.entity),
        };
      }
      if (canonicalFields.has(canonicalField)) {
        issues.push({
          code: "DUPLICATE_FIELD_KEY",
          path: `spec.entities.${key}.fields.${canonicalField}`,
          message: "canonical field key collision",
        });
        continue;
      }
      canonicalFields.set(canonicalField, mapped);
    }
    // Normalize requiredness: missing is a contract error; explicit false stays.
    const orderedFields = [...canonicalFields.values()]
      .map((field): Record<string, unknown> => ({
        ...field,
        required: typeof field.required === "boolean" ? field.required : false,
      }))
      .sort((a, b) => String(a.key).localeCompare(String(b.key)));

    const rawViews = Array.isArray(entity.views) ? entity.views : [];
    const viewKeyMap = new Map<string, string>();
    const seenViewKeys = new Set<string>();
    const views = rawViews.map((rawView) => {
      const view = { ...(rawView as Record<string, unknown>) };
      const oldViewKey = typeof view.key === "string" ? view.key : undefined;
      const type = typeof view.type === "string" ? view.type : "table";
      const nameSlug = canonicalKey(typeof view.name === "string" ? view.name : (oldViewKey ?? "view"));
      let canonicalViewKey = canonicalKey(`${type}_${nameSlug}`);
      let suffix = 2;
      while (seenViewKeys.has(canonicalViewKey)) {
        canonicalViewKey = canonicalKey(`${type}_${nameSlug}_${suffix}`);
        suffix += 1;
      }
      seenViewKeys.add(canonicalViewKey);
      if (oldViewKey) {
        viewKeyMap.set(oldViewKey, canonicalViewKey);
        provenancePathMap[
          `spec.entities.${oldKey}.views.${oldViewKey}`
        ] = `spec.entities.${key}.views.${canonicalViewKey}`;
      }
      view.key = canonicalViewKey;
      if (Array.isArray(view.columns)) {
        view.columns = view.columns.map((c) => mapFieldRef(fieldMap, c));
      }
      if (typeof view.groupBy === "string") view.groupBy = mapFieldRef(fieldMap, view.groupBy);
      if (typeof view.dateField === "string") view.dateField = mapFieldRef(fieldMap, view.dateField);
      if (Array.isArray(view.filters)) {
        view.filters = view.filters.map((filter) => {
          if (!isRecord(filter)) return filter;
          return { ...filter, field: mapFieldRef(fieldMap, filter.field) };
        });
      }
      if (Array.isArray(view.sort)) {
        view.sort = view.sort.map((s) => {
          if (!isRecord(s)) return s;
          return { ...s, field: mapFieldRef(fieldMap, s.field) };
        });
      }
      return view;
    });
    views.sort((a, b) => String(a.key).localeCompare(String(b.key)));

    if (isRecord(entity.workflow)) {
      const workflow = { ...entity.workflow };
      workflow.field = "status";
      if (Array.isArray(workflow.states)) {
        workflow.states = workflow.states
          .map((state) => {
            if (!isRecord(state)) return state;
            return {
              ...state,
              key: typeof state.key === "string" ? canonicalKey(state.key) : state.key,
            };
          })
          .sort((a, b) =>
            String(isRecord(a) ? a.key : "").localeCompare(String(isRecord(b) ? b.key : ""))
          );
      }
      if (Array.isArray(workflow.transitions)) {
        workflow.transitions = [...workflow.transitions].sort((a, b) => {
          const af = isRecord(a) ? String(a.from ?? "") : "";
          const bf = isRecord(b) ? String(b.from ?? "") : "";
          const at = isRecord(a) ? String(a.to ?? "") : "";
          const bt = isRecord(b) ? String(b.to ?? "") : "";
          return af.localeCompare(bf) || at.localeCompare(bt);
        });
      }
      entity.workflow = workflow;
    }

    fieldMaps.set(key, fieldMap);
    fieldByCanonical.set(key, canonicalFields);
    viewMaps.set(key, viewKeyMap);

    return {
      ...entity,
      key,
      titleField: mapFieldRef(fieldMap, entity.titleField),
      fields: orderedFields,
      views,
    };
  });
  entities.sort((a, b) => String(a.key).localeCompare(String(b.key)));

  // Remap references in rules, dashboards, navigation.
  const remapEntity = (value: unknown): unknown =>
    typeof value === "string"
      ? (entityKeyMap.get(value) ?? (seenEntityKeys.has(canonicalEntityKey(value)) ? canonicalEntityKey(value) : value))
      : value;

  // Rule field refs use their trigger entity's field map.
  const rules = Array.isArray(rawSpec.rules)
    ? rawSpec.rules.map((rawRule) => {
        const rule = canonicalCopy(rawRule as Record<string, unknown>);
        if (isRecord(rule.trigger) && typeof rule.trigger.entity === "string") {
          rule.trigger = { ...rule.trigger, entity: remapEntity(rule.trigger.entity) };
        }
        const triggerEntity =
          isRecord(rule.trigger) && typeof rule.trigger.entity === "string"
            ? String(rule.trigger.entity)
            : undefined;
        const fieldMap = triggerEntity ? fieldMaps.get(triggerEntity) : undefined;
        if (fieldMap) {
          const remapFieldList = (list: unknown) =>
            Array.isArray(list) ? list.map((f) => mapFieldRef(fieldMap, f)) : list;
          if (Array.isArray(rule.guards)) {
            rule.guards = rule.guards.map((guard) => {
              if (!isRecord(guard)) return guard;
              const g = { ...guard };
              if (Array.isArray(g.fields)) g.fields = remapFieldList(g.fields);
              if (typeof g.field === "string") g.field = mapFieldRef(fieldMap, g.field);
              if (typeof g.startField === "string") g.startField = mapFieldRef(fieldMap, g.startField);
              if (typeof g.endField === "string") g.endField = mapFieldRef(fieldMap, g.endField);
              if (Array.isArray(g.resourceFields)) g.resourceFields = remapFieldList(g.resourceFields);
              if (Array.isArray(g.scopeFields)) g.scopeFields = remapFieldList(g.scopeFields);
              return g;
            });
          }
          if (Array.isArray(rule.effects)) {
            rule.effects = rule.effects.map((effect) => {
              if (!isRecord(effect)) return effect;
              const eff = { ...effect };
              if (typeof eff.entity === "string") eff.entity = remapEntity(eff.entity);
              if (typeof eff.field === "string") eff.field = mapFieldRef(fieldMap, eff.field);
              if (typeof eff.deltaFromField === "string") {
                eff.deltaFromField = mapFieldRef(fieldMap, eff.deltaFromField);
              }
              if (isRecord(eff.data)) {
                const data: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(eff.data)) {
                  data[String(mapFieldRef(fieldMap, k))] = v;
                }
                eff.data = data;
              }
              return eff;
            });
          }
        }
        return rule;
      })
    : [];

  const dashboards = Array.isArray(rawSpec.dashboards)
    ? rawSpec.dashboards.map((rawDash) => {
        const dash = canonicalCopy(rawDash as Record<string, unknown>);
        if (Array.isArray(dash.cards)) {
          dash.cards = dash.cards
            .map((card) => {
              if (!isRecord(card)) return card;
              const c = { ...card };
              if (typeof c.entity === "string") c.entity = remapEntity(c.entity);
              const fieldMap = typeof c.entity === "string" ? fieldMaps.get(c.entity) : undefined;
              if (fieldMap && typeof c.field === "string") c.field = mapFieldRef(fieldMap, c.field);
              if (typeof c.entity === "string" && typeof c.view === "string") {
                const viewMap = viewMaps.get(c.entity);
                if (viewMap) c.view = viewMap.get(c.view) ?? c.view;
              }
              return c;
            })
            .sort((a, b) =>
              String(isRecord(a) ? a.key : "").localeCompare(String(isRecord(b) ? b.key : ""))
            );
        }
        return dash;
      })
    : [];
  dashboards.sort((a, b) => String(a.key).localeCompare(String(b.key)));

  const navigation = Array.isArray(rawSpec.navigation)
    ? rawSpec.navigation
        .map((item) => {
          if (!isRecord(item)) return item;
          return { ...item, entity: remapEntity(item.entity) };
        })
        .sort((a, b) =>
          String(isRecord(a) ? a.entity : "").localeCompare(String(isRecord(b) ? b.entity : ""))
        )
    : [];

  rawSpec.rules = rules;
  rawSpec.dashboards = dashboards;
  rawSpec.navigation = navigation;
  rawSpec.entities = entities;

  // Canonical setup form derived from the compiled spec (model keys ignored).
  const entityByKey = new Map(entities.map((e) => [String(e.key), e]));
  const scalarQuestions: Array<Record<string, unknown>> = [];
  const tableByEntity = new Map<string, Record<string, unknown>>();
  const rawSections = (rawSetup.sections as unknown[]).flatMap((section) =>
    isRecord(section) && Array.isArray(section.questions) ? section.questions : []
  );
  for (const rawQuestion of rawSections) {
    if (!isRecord(rawQuestion)) continue;
    if (rawQuestion.type === "table") {
      if (typeof rawQuestion.entity !== "string") {
        issues.push({
          code: "SETUP_UNKNOWN_ENTITY",
          path: "setupForm",
          message: "table question is missing an entity",
        });
        continue;
      }
      const entityKey = String(remapEntity(rawQuestion.entity));
      const entity = entityByKey.get(entityKey) as
        | (Record<string, unknown> & { fields?: Array<Record<string, unknown>> })
        | undefined;
      if (!entity) {
        issues.push({
          code: "SETUP_UNKNOWN_ENTITY",
          path: `setupForm.questions.${String(rawQuestion.key ?? entityKey)}`,
          message: `table question targets unknown entity ${entityKey}`,
        });
        continue;
      }
      if (tableByEntity.has(entityKey)) continue;
      const fieldByKey = new Map(
        (entity.fields ?? []).map((field) => [String(field.key), field])
      );
      const rawColumns = Array.isArray(rawQuestion.columns) ? rawQuestion.columns : [];
      const columnFields = new Set<string>();
      for (const rawColumn of rawColumns) {
        if (!isRecord(rawColumn) || typeof rawColumn.field !== "string") continue;
        const field = fieldByKey.get(rawColumn.field);
        if (!field) {
          issues.push({
            code: "SETUP_UNKNOWN_FIELD",
            path: `setupForm.questions.load_${entityKey}`,
            message: `column references unknown field ${rawColumn.field} on ${entityKey}`,
          });
        } else {
          columnFields.add(rawColumn.field);
        }
      }
      const columns = [...columnFields]
        .sort()
        .map((fieldKey) => {
          const field = fieldByKey.get(fieldKey)!;
          return {
            key: fieldKey,
            label: String(field.label ?? fieldKey),
            field: fieldKey,
            type: field.type,
            required: Boolean(field.required),
            ...(Array.isArray(field.options) ? { options: field.options } : {}),
          };
        });
      const tableKey = `load_${entityKey}`;
      if (typeof rawQuestion.key === "string" && rawQuestion.key !== tableKey) {
        provenancePathMap[`setupForm.questions.${rawQuestion.key}`] =
          `setupForm.questions.${tableKey}`;
      }
      tableByEntity.set(entityKey, {
        key: tableKey,
        label: `Starting ${String(entity.pluralName ?? entity.name ?? entityKey)}`,
        type: "table",
        entity: entityKey,
        required: false,
        columns,
      });
    } else {
      const q = { ...rawQuestion };
      const bind = isRecord(q.bind) ? { ...q.bind } : undefined;
      if (bind && typeof bind.entity === "string") {
        bind.entity = remapEntity(bind.entity);
        const fieldMap = fieldMaps.get(String(bind.entity));
        if (fieldMap && typeof bind.field === "string") {
          bind.field = mapFieldRef(fieldMap, bind.field);
        }
        if (!entityByKey.has(String(bind.entity))) {
          issues.push({
            code: "SETUP_UNKNOWN_ENTITY",
            path: `setupForm.questions.${String(q.key ?? "question")}`,
            message: `scalar question bind targets unknown entity ${String(bind.entity)}`,
          });
        }
        q.bind = bind;
      }
      const oldQuestionKey = typeof q.key === "string" ? q.key : "question";
      const canonicalQuestionKey =
        bind && typeof bind.entity === "string" && typeof bind.field === "string"
          ? canonicalKey(`${bind.entity}_${bind.field}`)
          : canonicalKey(oldQuestionKey);
      if (oldQuestionKey !== canonicalQuestionKey) {
        provenancePathMap[`setupForm.questions.${oldQuestionKey}`] =
          `setupForm.questions.${canonicalQuestionKey}`;
      }
      q.key = canonicalQuestionKey;
      scalarQuestions.push(q);
    }
  }
  if (issues.length > 0) {
    throw new AppSpecContractError(
      `invalid blueprint contract: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      issues
    );
  }

  const sections: Array<Record<string, unknown>> = [];
  if (scalarQuestions.length > 0) {
    scalarQuestions.sort((a, b) => String(a.key).localeCompare(String(b.key)));
    sections.push({
      key: "configuration",
      title: "Configuration",
      description: "Set up app configuration.",
      questions: scalarQuestions,
    });
  }
  if (tableByEntity.size > 0) {
    const tableQuestions = [...tableByEntity.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, question]) => question);
    sections.push({
      key: "starting_data",
      title: "Starting data",
      description: "Load existing records before you start.",
      questions: tableQuestions,
    });
  }

  rawSpec.entities = entities;
  let blueprint: AppBlueprint;
  try {
    blueprint = assertValidBlueprint({ spec: rawSpec, setupForm: { sections } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AppSpecContractError(message, [
      { code: "APP_SPEC_INVALID", path: "blueprint", message },
    ]);
  }
  return { blueprint, provenancePathMap };
}

export function compileDiscoveredBlueprint(raw: unknown): AppBlueprint {
  return compileDiscoveredBlueprintDetailed(raw).blueprint;
}

/** Structural invariants expected of every compiled blueprint. */
export function validateAppSpecContract(blueprint: AppBlueprint): ContractIssue[] {
  const issues: ContractIssue[] = [];
  const spec = blueprint.spec as AppSpec;
  const entityKeys = new Set(spec.entities.map((e) => e.key));
  for (const entity of spec.entities) {
    if (entity.key !== canonicalEntityKey(entity.key)) {
      issues.push({
        code: "ENTITY_KEY_NOT_CANONICAL",
        path: `spec.entities.${entity.key}`,
        message: `entity key ${entity.key} is not canonical singular snake_case`,
      });
    }
    const fieldKeys = new Set(entity.fields.map((f) => f.key));
    for (const field of entity.fields) {
      if (typeof field.required !== "boolean") {
        issues.push({
          code: "MISSING_REQUIREDNESS",
          path: `spec.entities.${entity.key}.fields.${field.key}.required`,
          message: "field.required must be explicitly true or false",
        });
      }
      if (field.relation && !entityKeys.has(field.relation.entity)) {
        issues.push({
          code: "UNKNOWN_RELATION_ENTITY",
          path: `spec.entities.${entity.key}.fields.${field.key}.relation`,
          message: `relation targets unknown entity ${field.relation.entity}`,
        });
      }
    }
    if (!fieldKeys.has(entity.titleField)) {
      issues.push({
        code: "UNKNOWN_TITLE_FIELD",
        path: `spec.entities.${entity.key}.titleField`,
        message: `titleField ${entity.titleField} does not exist`,
      });
    }
  }
  const seenQuestionKeys = new Set<string>();
  for (const section of blueprint.setupForm.sections) {
    for (const question of section.questions as SetupQuestion[]) {
      if (seenQuestionKeys.has(question.key)) {
        issues.push({
          code: "DUPLICATE_QUESTION_KEY",
          path: `setupForm.questions.${question.key}`,
          message: "duplicate setup question key",
        });
      }
      seenQuestionKeys.add(question.key);
      if (question.type === "table") {
        const entity = spec.entities.find((e) => e.key === question.entity);
        if (!entity) {
          issues.push({
            code: "SETUP_UNKNOWN_ENTITY",
            path: `setupForm.questions.${question.key}`,
            message: `targets unknown entity ${question.entity}`,
          });
          continue;
        }
        const fields = new Set(entity.fields.map((f) => f.key));
        for (const col of question.columns) {
          if (!fields.has(col.field)) {
            issues.push({
              code: "SETUP_UNKNOWN_FIELD",
              path: `setupForm.questions.${question.key}.columns.${col.key}`,
              message: `column references unknown field ${col.field}`,
            });
          }
        }
      } else if (question.bind) {
        const entity = spec.entities.find((e) => e.key === question.bind!.entity);
        if (!entity || !entity.fields.some((f) => f.key === question.bind!.field)) {
          issues.push({
            code: "SETUP_UNKNOWN_BIND",
            path: `setupForm.questions.${question.key}.bind`,
            message: `bind targets unknown ${question.bind.entity}.${question.bind.field}`,
          });
        }
      }
    }
  }
  return issues;
}

function stableStringify(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined && typeof value[k] !== "function")
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(",")}}`;
  }
  return "null";
}

/** Stable hash of the normalized semantic specification. */
export function semanticFingerprint(blueprint: AppBlueprint): string {
  return createHash("sha256").update(stableStringify(blueprint), "utf8").digest("hex");
}

/**
 * Deterministic readiness evaluation: blocking decisions must be resolved
 * before generation; no `inferred`/`unresolved` decision may silently pass.
 */
export function hasBlockingDecisions(provenance: SpecProvenance | null | undefined): boolean {
  return blockingDecisions(provenance).length > 0;
}

export function decisionForPath(
  provenance: SpecProvenance | null | undefined,
  path: string
): SpecDecision | undefined {
  return provenance?.decisions.find((d) => d.path === path);
}

/** Apply an operator answer to one unresolved/inferred decision. */
export function resolveProvenanceDecision(
  provenance: SpecProvenance,
  path: string,
  value: { origin?: ProvenanceOrigin; evidence?: string; resolvedBy: string; resolvedAt?: string }
): SpecProvenance {
  const index = provenance.decisions.findIndex((d) => d.path === path);
  if (index < 0) throw new Error(`unknown spec decision path ${JSON.stringify(path)}`);
  const current = provenance.decisions[index]!;
  if (!current.blocking && !originIsBlocking(current.origin)) {
    throw new Error(`spec decision ${path} is not blocking`);
  }
  if (!nonEmptyString(value.resolvedBy)) throw new Error("resolveProvenanceDecision requires resolvedBy");
  const nextOrigin = value.origin ?? "operator_confirmed";
  if (nextOrigin !== "operator_confirmed" && nextOrigin !== "customer_stated") {
    throw new Error("operator resolution requires operator_confirmed or customer_stated origin");
  }
  if (nextOrigin === "customer_stated" && !value.evidence?.trim()) {
    throw new Error("customer_stated resolution requires evidence");
  }
  const decisions = provenance.decisions.slice();
  decisions[index] = {
    ...current,
    origin: nextOrigin,
    blocking: false,
    ...(value.evidence?.trim() ? { evidence: value.evidence.trim() } : {}),
    resolvedBy: value.resolvedBy,
    resolvedAt: value.resolvedAt ?? NOW(),
  };
  return { version: 1, decisions };
}
