import type {
  AppCondition,
  AppConditionLeaf,
  AppEffect,
  AppEntity,
  AppField,
  AppGuard,
  AppRule,
  AppSpec,
} from "./app-spec";
import type { AppBlueprint, SetupData } from "./customization-brief";

/**
 * Pure seed-row evaluation/validation for App Spec v1.
 *
 * The generated App Spec runtime evaluates create rules/guards when a record
 * is created through the API, but the internal seed-apply endpoint bypasses
 * them (`ApplyInternal` syncs relations/claims without firing rules). This
 * module mirrors the runtime create path in TypeScript so Builder can:
 *
 * - materialize create-rule-derived fields (e.g. `reorder_needed`) in seed
 *   rows before posting them to the candidate;
 * - fail closed with actionable diagnostics when seed rows violate the spec
 *   or omit/miscompute rule-derived fields; and
 * - render/compare canonical `app-spec/seed.json` rows from the same brief
 *   seed rows used for apply.
 *
 * It stays declarative: no vertical packs, no I/O, no dependencies.
 */

export interface SeedRowInput {
  entity: string;
  key?: string;
  id?: string;
  data: Record<string, unknown>;
}

export type SeedDiagnosticCode =
  | "SETUP_QUESTION_KEY_MISMATCH"
  | "SETUP_DATA_EMPTY_ROWS"
  | "SEED_FILE_INVALID_JSON"
  | "SEED_FILE_NOT_ARRAY"
  | "SEED_FILE_ROW_SHAPE"
  | "SEED_ROW_NOT_DERIVED"
  | "SEED_ROW_MISSING"
  | "SEED_FIELD_MISSING"
  | "SEED_FIELD_MISMATCH"
  | "SEED_FIELD_UNEXPECTED"
  | "SEED_DERIVED_MISMATCH";

export interface SeedDiagnosticDetails {
  expectedQuestionKeys?: string[];
  actualSetupDataKeys?: string[];
  entity?: string;
  id?: string;
  field?: string;
  expected?: unknown;
  actual?: unknown;
  index?: number;
}

export interface SeedValidationIssue {
  path: string;
  message: string;
  code?: SeedDiagnosticCode;
  details?: SeedDiagnosticDetails;
}

export interface SeedFileRow {
  entity: string;
  id: string;
  data: Record<string, unknown>;
}

export interface SeedRowsEvaluation<T extends SeedRowInput> {
  rows: T[];
  issues: SeedValidationIssue[];
}

interface DerivedField {
  value: unknown;
  rules: string[];
}

interface RowEvaluation {
  data: Record<string, unknown>;
  issues: SeedValidationIssue[];
  derived: Map<string, DerivedField>;
}

interface RuleContext {
  spec: AppSpec;
  entity: AppEntity;
  data: Record<string, unknown>;
  changed: Set<string>;
  rowId?: string;
  peerRows?: Record<string, unknown>[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) out[key] = cloneValue(value[key]);
    return out as T;
  }
  return value;
}

function stableJson(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? "undefined" : json;
  } catch {
    return String(value);
  }
}

/** Runtime IsEmptyValue: false/0 are values; null/undefined/blank/[] are empty. */
export function seedIsEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/** Runtime ToNumber: only finite JSON numbers (no string/bool coercion). */
function toNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Runtime ValuesEqual with numeric normalization and array/object equality. */
export function seedValuesEqual(a: unknown, b: unknown): boolean {
  const left = a === undefined ? null : a;
  const right = b === undefined ? null : b;
  if (left === null || right === null) return left === null && right === null;
  const an = toNumber(left);
  if (an !== null) {
    const bn = toNumber(right);
    return bn !== null && an === bn;
  }
  if (typeof left === "string") return typeof right === "string" && left === right;
  if (typeof left === "boolean") return typeof right === "boolean" && left === right;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => seedValuesEqual(item, right[index]));
  }
  if (isRecord(left)) {
    if (!isRecord(right)) return false;
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key, index) => key === rightKeys[index] && seedValuesEqual(left[key], right[key])
    );
  }
  return stableJson(left) === stableJson(right);
}

function compareValues(a: unknown, b: unknown): number | null {
  const an = toNumber(a);
  if (an !== null) {
    const bn = toNumber(b);
    if (bn === null) return null;
    return an < bn ? -1 : an > bn ? 1 : 0;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return null;
}

function isDateString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return false;
  return date.toISOString().slice(0, 10) === value;
}

function isDateTimeString(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ValueNormalizeOptions {
  /** Brief seed rows may hold relation display names until apply resolves them. */
  allowUnresolvedRelations?: boolean;
}

function normalizeFieldValue(
  field: AppField,
  value: unknown,
  opts: ValueNormalizeOptions = {}
): { ok: true; value: unknown } | { ok: false; message: string } {
  const fail = (detail: string) => ({
    ok: false as const,
    message: `field ${field.key} ${detail}`,
  });
  if (value === null || value === undefined) return { ok: true, value: null };
  switch (field.type) {
    case "text":
    case "long_text": {
      if (typeof value !== "string") return fail("must be a string");
      const length = [...value].length;
      if (field.constraints?.minLength !== undefined && length < field.constraints.minLength) {
        return fail(`must be at least ${field.constraints.minLength} characters`);
      }
      if (field.constraints?.maxLength !== undefined && length > field.constraints.maxLength) {
        return fail(`must be at most ${field.constraints.maxLength} characters`);
      }
      if (field.constraints?.pattern) {
        let matches = false;
        try {
          matches = new RegExp(field.constraints.pattern).test(value);
        } catch {
          matches = false;
        }
        if (!matches) return fail(`must match pattern ${field.constraints.pattern}`);
      }
      return { ok: true, value };
    }
    case "number":
    case "currency": {
      const n = toNumber(value);
      if (n === null) return fail("must be a number");
      if (field.constraints?.min !== undefined && n < field.constraints.min) {
        return fail(`must be at least ${field.constraints.min}`);
      }
      if (field.constraints?.max !== undefined && n > field.constraints.max) {
        return fail(`must be at most ${field.constraints.max}`);
      }
      return { ok: true, value: n };
    }
    case "boolean":
      if (typeof value !== "boolean") return fail("must be a boolean");
      return { ok: true, value };
    case "date":
      if (typeof value !== "string" || !isDateString(value)) {
        return fail("must be a date string YYYY-MM-DD");
      }
      return { ok: true, value };
    case "datetime":
      if (typeof value !== "string" || !isDateTimeString(value)) {
        return fail("must be an RFC3339 datetime string");
      }
      return { ok: true, value };
    case "select":
      if (typeof value !== "string") return fail("must be a string");
      if (!(field.options ?? []).includes(value)) {
        return fail("must be one of the configured options");
      }
      return { ok: true, value };
    case "multi_select": {
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        return fail("must be an array of strings");
      }
      const seen = new Set<string>();
      for (const item of value as string[]) {
        if (!(field.options ?? []).includes(item)) {
          return fail("contains a value not in the configured options");
        }
        if (seen.has(item)) return fail("contains duplicate values");
        seen.add(item);
      }
      return { ok: true, value: [...value] };
    }
    case "relation": {
      const multiple = field.relation?.multiple === true;
      if (opts.allowUnresolvedRelations) {
        if (multiple) {
          if (!Array.isArray(value)) return fail("must be an array of UUIDs");
          const out: string[] = [];
          for (const item of value) {
            if (typeof item !== "string" || item.trim().length === 0) {
              return fail("contains an invalid UUID or reference name");
            }
            out.push(item);
          }
          return { ok: true, value: out };
        }
        if (typeof value !== "string" || value.trim().length === 0) {
          return fail("must be a valid UUID or reference name");
        }
        return { ok: true, value };
      }
      if (multiple) {
        if (!Array.isArray(value)) return fail("must be an array of UUIDs");
        const seen = new Set<string>();
        const out: string[] = [];
        for (const item of value) {
          if (typeof item !== "string" || !UUID_RE.test(item)) {
            return fail("contains an invalid UUID");
          }
          const normalized = item.toLowerCase();
          if (seen.has(normalized)) return fail("contains duplicate relation targets");
          seen.add(normalized);
          out.push(normalized);
        }
        return { ok: true, value: out };
      }
      if (typeof value !== "string" || !UUID_RE.test(value)) {
        return fail("must be a valid UUID");
      }
      return { ok: true, value: value.toLowerCase() };
    }
    case "user":
      if (typeof value !== "string" || !UUID_RE.test(value)) {
        return fail("must be a valid UUID");
      }
      return { ok: true, value: value.toLowerCase() };
    default:
      return fail("has an unsupported type");
  }
}

function normalizeCreateData(
  entity: AppEntity,
  rawData: Record<string, unknown>,
  opts: { applyDefaults: boolean } & ValueNormalizeOptions
): { data: Record<string, unknown>; issues: SeedValidationIssue[] } {
  const data: Record<string, unknown> = {};
  const issues: SeedValidationIssue[] = [];
  const fields = new Map(entity.fields.map((field) => [field.key, field]));
  for (const key of Object.keys(rawData).sort()) {
    const field = fields.get(key);
    if (!field) {
      issues.push({ path: `data.${key}`, message: "unknown field" });
      continue;
    }
    const raw = rawData[key];
    if (raw === null || raw === undefined) continue;
    const normalized = normalizeFieldValue(field, raw, opts);
    if (!normalized.ok) {
      issues.push({ path: `data.${key}`, message: normalized.message });
      continue;
    }
    data[key] = normalized.value;
  }
  if (opts.applyDefaults) {
    for (const field of entity.fields) {
      if (field.key in data) continue;
      if (field.default === undefined || field.default === null) continue;
      const normalized = normalizeFieldValue(field, field.default, opts);
      if (!normalized.ok) {
        issues.push({
          path: `data.${field.key}`,
          message: `${normalized.message} (field default is invalid)`,
        });
        continue;
      }
      data[field.key] = normalized.value;
    }
  }
  for (const field of entity.fields) {
    if (!(field.key in data) || seedIsEmptyValue(data[field.key])) {
      if (field.required) {
        issues.push({ path: `data.${field.key}`, message: `field ${field.key} is required` });
      }
    }
  }
  issues.sort((a, b) =>
    a.path === b.path ? a.message.localeCompare(b.message) : a.path.localeCompare(b.path)
  );
  return { data, issues };
}

function resolveFieldValue(ctx: RuleContext, field: string): unknown {
  if (ctx.entity.workflow && (field === "status" || field === ctx.entity.workflow.field)) {
    return ctx.entity.workflow.initial;
  }
  return ctx.data[field];
}

function toAnySlice(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function evalCondition(condition: AppCondition | undefined, ctx: RuleContext, depth = 0): boolean {
  if (!condition) return true;
  if (depth > 64) return false;
  const c = condition as unknown as Record<string, unknown>;
  if (Array.isArray(c.all)) {
    return (c.all as AppCondition[]).every((item) => evalCondition(item, ctx, depth + 1));
  }
  if (Array.isArray(c.any)) {
    return (c.any as AppCondition[]).some((item) => evalCondition(item, ctx, depth + 1));
  }
  if (isRecord(c.not)) {
    return !evalCondition(c.not as unknown as AppCondition, ctx, depth + 1);
  }
  const leaf = condition as AppConditionLeaf;
  const field = leaf.field;
  if (leaf.op === "changed") return ctx.changed.has(field);
  const lhs = resolveFieldValue(ctx, field);
  if (leaf.op === "is_empty") return seedIsEmptyValue(lhs);
  if (leaf.op === "is_not_empty") return !seedIsEmptyValue(lhs);
  const rhs =
    leaf.otherField !== undefined ? resolveFieldValue(ctx, leaf.otherField) : leaf.value;
  switch (leaf.op) {
    case "eq":
      return seedValuesEqual(lhs, rhs);
    case "neq":
      return !seedValuesEqual(lhs, rhs);
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const cmp = compareValues(lhs, rhs);
      if (cmp === null) return false;
      if (leaf.op === "gt") return cmp > 0;
      if (leaf.op === "gte") return cmp >= 0;
      if (leaf.op === "lt") return cmp < 0;
      return cmp <= 0;
    }
    case "in":
    case "not_in": {
      const items = toAnySlice(rhs) ?? [];
      const found = items.some((item) => seedValuesEqual(lhs, item));
      return leaf.op === "in" ? found : !found;
    }
    case "contains": {
      if (typeof lhs === "string") {
        return typeof rhs === "string" && lhs.includes(rhs);
      }
      const items = toAnySlice(lhs) ?? [];
      return items.some((item) => seedValuesEqual(item, rhs));
    }
    default:
      return false;
  }
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const text = value.trim();
  if (
    !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(text)
  ) {
    return null;
  }
  const normalized = text.includes("T") || text.includes(" ")
    ? text.includes("Z") || /[+-]\d{2}:\d{2}$/.test(text)
      ? text
      : `${text.replace(" ", "T")}Z`
    : `${text}T00:00:00Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function evalGuard(guard: AppGuard, rule: AppRule, ctx: RuleContext): SeedValidationIssue | null {
  switch (guard.type) {
    case "unique":
      // Runtime Evaluate skips unique guards here; claims are synced from
      // final state separately (and seed apply does not reject on conflicts).
      return null;
    case "requiredWhen": {
      const when = guard.when === undefined ? true : evalCondition(guard.when, ctx);
      if (!when) return null;
      for (const field of guard.fields) {
        if (seedIsEmptyValue(resolveFieldValue(ctx, field))) {
          return {
            path: `data.${field}`,
            message:
              guard.message ??
              `field ${field} is required (rule ${rule.key})`,
          };
        }
      }
      return null;
    }
    case "relationRequired": {
      if (seedIsEmptyValue(resolveFieldValue(ctx, guard.field))) {
        return {
          path: `data.${guard.field}`,
          message:
            guard.message ??
            `field ${guard.field} is required (rule ${rule.key})`,
        };
      }
      return null;
    }
    case "condition": {
      if (evalCondition(guard.when, ctx)) {
        return {
          path: "",
          message: guard.message ?? `condition guard rejected (rule ${rule.key})`,
        };
      }
      return null;
    }
    case "noTimeOverlap": {
      const start = resolveFieldValue(ctx, guard.startField);
      const end = resolveFieldValue(ctx, guard.endField);
      if (seedIsEmptyValue(start) || seedIsEmptyValue(end)) return null;
      const startMs = parseTimestamp(start);
      const endMs = parseTimestamp(end);
      if (startMs === null || endMs === null) {
        return {
          path: `data.${guard.startField}`,
          message: guard.message ?? "invalid time range",
        };
      }
      for (const peer of ctx.peerRows ?? []) {
        const match = (guard.resourceFields ?? []).every((resource) =>
          seedValuesEqual(ctx.data[resource], peer[resource])
        );
        if (!match) continue;
        const peerStart = parseTimestamp(peer[guard.startField]);
        const peerEnd = parseTimestamp(peer[guard.endField]);
        if (peerStart === null || peerEnd === null) continue;
        if (startMs < peerEnd && peerStart < endMs) {
          return {
            path: `data.${guard.startField}`,
            message: guard.message ?? "time range overlaps an existing record",
          };
        }
      }
      return null;
    }
    default:
      return null;
  }
}

function resolveEffectValue(ctx: RuleContext, value: unknown): unknown {
  if (isRecord(value) && Object.keys(value).length === 1 && typeof value.fromField === "string") {
    return resolveFieldValue(ctx, value.fromField);
  }
  return value;
}

function evaluateRow(
  spec: AppSpec,
  entity: AppEntity,
  rawData: Record<string, unknown>,
  opts: { rowId?: string; peerRows?: Record<string, unknown>[] } & ValueNormalizeOptions = {}
): RowEvaluation {
  const base = normalizeCreateData(entity, rawData, {
    applyDefaults: true,
    allowUnresolvedRelations: opts.allowUnresolvedRelations,
  });
  const issues: SeedValidationIssue[] = [...base.issues];
  let data = base.data;
  const changed = new Set<string>(Object.keys(data));
  if (entity.workflow) changed.add("status");
  const derived = new Map<string, DerivedField>();
  const ctx: RuleContext = {
    spec,
    entity,
    data,
    changed,
    rowId: opts.rowId,
    peerRows: opts.peerRows,
  };
  const fields = new Map(entity.fields.map((field) => [field.key, field]));

  for (const rule of spec.rules ?? []) {
    if (rule.trigger.entity !== entity.key || rule.trigger.event !== "create") continue;
    if (rule.conditions !== undefined && !evalCondition(rule.conditions, ctx)) continue;

    let rejected = false;
    for (const guard of rule.guards ?? []) {
      const issue = evalGuard(guard, rule, ctx);
      if (issue) {
        issues.push(issue);
        rejected = true;
        break;
      }
    }
    if (rejected) break;

    for (const effect of rule.effects ?? []) {
      const issue = applyEffect(effect, rule, ctx, fields, derived, opts);
      if (issue) {
        issues.push(issue);
        rejected = true;
        break;
      }
    }
    if (rejected) break;
  }

  const final = normalizeCreateData(entity, data, {
    applyDefaults: false,
    allowUnresolvedRelations: opts.allowUnresolvedRelations,
  });
  if (final.issues.length > 0) issues.push(...final.issues);
  data = final.data;
  issues.sort((a, b) =>
    a.path === b.path ? a.message.localeCompare(b.message) : a.path.localeCompare(b.path)
  );
  return { data, issues, derived };
}

function applyEffect(
  effect: AppEffect,
  rule: AppRule,
  ctx: RuleContext,
  fields: Map<string, AppField>,
  derived: Map<string, DerivedField>,
  opts: ValueNormalizeOptions = {}
): SeedValidationIssue | null {
  const reject = (field: string, message: string): SeedValidationIssue => ({
    path: field ? `data.${field}` : "",
    message: `rule ${rule.key} rejected${field ? ` field ${field}` : ""}: ${message}`,
  });
  const recordDerived = (field: string, value: unknown): void => {
    const existing = derived.get(field);
    if (existing) {
      if (!existing.rules.includes(rule.key)) existing.rules.push(rule.key);
      existing.value = value;
    } else {
      derived.set(field, { value, rules: [rule.key] });
    }
  };
  switch (effect.type) {
    case "setField": {
      const target = fields.get(effect.field);
      if (!target) return reject(effect.field, "effect references an unknown field");
      const value =
        effect.fromField !== undefined
          ? resolveFieldValue(ctx, effect.fromField)
          : resolveEffectValue(ctx, effect.value);
      if (value === null || value === undefined) {
        delete ctx.data[effect.field];
      } else {
        const normalized = normalizeFieldValue(target, value, opts);
        if (!normalized.ok) return reject(effect.field, normalized.message);
        ctx.data[effect.field] = normalized.value;
      }
      ctx.changed.add(effect.field);
      recordDerived(effect.field, ctx.data[effect.field]);
      return null;
    }
    case "addToField": {
      const target = fields.get(effect.field);
      if (!target) return reject(effect.field, "effect references an unknown field");
      let delta = 0;
      if (effect.deltaFromField !== undefined) {
        const n = toNumber(resolveFieldValue(ctx, effect.deltaFromField));
        if (n === null) return reject(effect.field, "delta source is not numeric");
        delta = n;
      } else if (effect.delta !== undefined) {
        delta = effect.delta;
      }
      const currentRaw = ctx.data[effect.field];
      const current = currentRaw === undefined || currentRaw === null ? 0 : toNumber(currentRaw);
      if (current === null) return reject(effect.field, "current field is not numeric");
      const normalized = normalizeFieldValue(target, current + delta, opts);
      if (!normalized.ok) return reject(effect.field, normalized.message);
      ctx.data[effect.field] = normalized.value;
      ctx.changed.add(effect.field);
      recordDerived(effect.field, normalized.value);
      return null;
    }
    case "reject":
      return {
        path: "",
        message: `rule ${rule.key} rejected: ${effect.message || "rule rejected"}`,
      };
    case "createRecord":
    case "updateRelated":
      return reject(
        "field" in effect && typeof effect.field === "string" ? effect.field : "",
        `effect type "${effect.type}" is not supported during seed evaluation`
      );
    default:
      return reject("", "unknown effect type");
  }
}

function rowLabel(row: SeedRowInput, index: number): string {
  return `${row.entity}/${row.key ?? row.id ?? index}`;
}

function prefixRowIssue(row: SeedRowInput, index: number, issue: SeedValidationIssue): SeedValidationIssue {
  return {
    path: issue.path ? `seed[${index}].${issue.path}` : `seed[${index}]`,
    message: `${rowLabel(row, index)}: ${issue.message}`,
  };
}

/**
 * Evaluate spec create rules/defaults for seed rows, returning effective rows
 * (the same values a runtime create path would persist) plus fail-closed
 * diagnostics for invalid rows or rule rejections.
 */
export function evaluateSeedRowsForCreate<T extends SeedRowInput>(
  spec: AppSpec,
  rows: T[],
  opts: ValueNormalizeOptions = {}
): SeedRowsEvaluation<T> {
  const entities = new Map(spec.entities.map((entity) => [entity.key, entity]));
  const issues: SeedValidationIssue[] = [];
  const out: T[] = [];
  const peersByEntity = new Map<string, Record<string, unknown>[]>();
  rows.forEach((row) => {
    if (!entities.has(row.entity)) return;
    const list = peersByEntity.get(row.entity) ?? [];
    const base = normalizeCreateData(entities.get(row.entity)!, row.data, {
      applyDefaults: true,
      allowUnresolvedRelations: opts.allowUnresolvedRelations,
    });
    list.push(base.data);
    peersByEntity.set(row.entity, list);
  });

  rows.forEach((row, index) => {
    const entity = entities.get(row.entity);
    if (!entity) {
      issues.push({
        path: `seed[${index}].entity`,
        message: `${rowLabel(row, index)}: unknown entity "${row.entity}"`,
      });
      out.push({ ...row, data: cloneValue(row.data) });
      return;
    }
    const peers = (peersByEntity.get(row.entity) ?? []).filter((_, peerIndex) => {
      // Exclude the current row's normalized peer slot by identity of order.
      const sameEntityBefore = rows
        .slice(0, index)
        .filter((candidate) => candidate.entity === row.entity).length;
      return peerIndex !== sameEntityBefore;
    });
    const evaluated = evaluateRow(spec, entity, row.data, {
      rowId: row.id,
      peerRows: peers,
      allowUnresolvedRelations: opts.allowUnresolvedRelations,
    });
    for (const issue of evaluated.issues) issues.push(prefixRowIssue(row, index, issue));
    out.push({ ...row, data: evaluated.data });
  });
  return { rows: out, issues };
}

/**
 * Validate seed rows against the spec and its create-rule derived invariants.
 * Unlike `evaluateSeedRowsForCreate`, this does not repair raw rows first: it
 * reports missing/wrong rule-derived fields with actionable diagnostics so
 * drift in seeded data or `app-spec/seed.json` fails closed.
 */
export function validateSeedRowsAgainstSpec(
  spec: AppSpec,
  rows: SeedRowInput[],
  opts: { checkDerived?: boolean } & ValueNormalizeOptions = {}
): SeedValidationIssue[] {
  const evaluated = evaluateSeedRowsForCreate(spec, rows, {
    allowUnresolvedRelations: opts.allowUnresolvedRelations,
  });
  const issues: SeedValidationIssue[] = [...evaluated.issues];
  if (opts.checkDerived !== false) {
    issues.push(
      ...validateSeedRowsDerivedInvariants(spec, rows, {
        allowUnresolvedRelations: opts.allowUnresolvedRelations,
      })
    );
  }
  return dedupeIssues(issues);
}

/**
 * Diagnose setup-data answers that cannot map onto the compiled setup form.
 * The common failure is stale/renamed question keys causing buildSeedRows to
 * derive zero rows while setupData looks populated. Codes and details are
 * machine-readable so gates and correction prompts can explain the exact
 * expected vs actual keys.
 */
export function diagnoseSetupDataMapping(
  blueprint: AppBlueprint,
  setupData: SetupData
): SeedValidationIssue[] {
  const questionKeys: string[] = [];
  const tableKeys: string[] = [];
  for (const section of blueprint.setupForm.sections) {
    for (const question of section.questions) {
      questionKeys.push(question.key);
      if (question.type === "table") tableKeys.push(question.key);
    }
  }
  const actualKeys = Object.keys(setupData).sort();
  if (questionKeys.length === 0) return [];
  const unknownKeys = actualKeys.filter((key) => !questionKeys.includes(key));
  if (unknownKeys.length === 0) return [];
  const expectedQuestionKeys = questionKeys.slice().sort();
  const hasTableAnswer = tableKeys.some((key) => setupData[key] !== undefined);
  const details: SeedDiagnosticDetails = {
    expectedQuestionKeys,
    actualSetupDataKeys: actualKeys,
  };
  const tableHint =
    tableKeys.length > 0 && !hasTableAnswer
      ? ` No setupData entry matches the table question key(s) [${tableKeys.join(", ")}], so seed derivation produces zero rows.`
      : "";
  return [
    {
      code: "SETUP_QUESTION_KEY_MISMATCH",
      path: "setupData",
      message:
        `setupData key(s) [${unknownKeys.join(", ")}] do not match setupForm question key(s) [${questionKeys.join(", ")}].` +
        tableHint,
      details,
    },
  ];
}

/** Map setup diagnostics to the human gate-failure lines plus structured data. */
export function formatSeedDiagnostics(
  diagnostics: Array<SeedValidationIssue & { code?: SeedDiagnosticCode }>
): string[] {
  return diagnostics.map((issue) => {
    const details = issue.details
      ? ` ${JSON.stringify({ code: issue.code ?? "SEED_DIAGNOSTIC", ...issue.details })}`
      : "";
    return `${issue.code ? `[${issue.code}] ` : ""}${issue.path}: ${issue.message}${details}`;
  });
}

/**
 * Specifically check that raw seed rows already carry the values create-rule
 * effects would derive at runtime. Reports missing/wrong derived fields with
 * actionable rule diagnostics; does not mutate or repair rows.
 */
export function validateSeedRowsDerivedInvariants(
  spec: AppSpec,
  rows: SeedRowInput[],
  opts: ValueNormalizeOptions = {}
): SeedValidationIssue[] {
  const entities = new Map(spec.entities.map((entity) => [entity.key, entity]));
  const issues: SeedValidationIssue[] = [];
  rows.forEach((row, index) => {
    const entity = entities.get(row.entity);
    if (!entity) return;
    const base = normalizeCreateData(entity, row.data, {
      applyDefaults: true,
      allowUnresolvedRelations: opts.allowUnresolvedRelations,
    });
    const strict = evaluateRow(spec, entity, row.data, {
      rowId: row.id,
      allowUnresolvedRelations: opts.allowUnresolvedRelations,
    });
    // Surface only rule/derived problems here; schema issues are reported by
    // `evaluateSeedRowsForCreate`/`validateSeedRowsAgainstSpec`.
    for (const field of strict.derived.keys()) {
      const expected = strict.derived.get(field)!;
      const rawHas = Object.prototype.hasOwnProperty.call(row.data, field);
      const rawValue = row.data[field];
      const expectedValue = strict.data[field];
      if (seedValuesEqual(rawValue, expectedValue)) continue;
      const rules = expected.rules.join(", ");
      const detail =
        rawValue === undefined
          ? "is missing"
          : `is ${stableJson(rawValue)}`;
      issues.push({
        path: `seed[${index}].data.${field}`,
        message:
          `${rowLabel(row, index)}: derived field ${field} ${detail}; ` +
          `create rule${expected.rules.length === 1 ? "" : "s"} ${rules} ` +
          `requires ${stableJson(expectedValue)}` +
          `${rawHas && rawValue === null ? " (null)" : ""}` +
          ` (${stableJson(base.data)})`,
      });
    }
  });
  return dedupeIssues(issues);
}

function dedupeIssues(issues: SeedValidationIssue[]): SeedValidationIssue[] {
  const seen = new Set<string>();
  const out: SeedValidationIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.path}\u0000${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  return out;
}

/**
 * Project raw brief seed rows onto an effective App Spec: drop rows for
 * removed entities and fields not declared in the spec. Never mutates input.
 */
export function projectSeedRowsForSpec(
  rawRows: unknown,
  spec: AppSpec
): Array<{ entity: string; key: string; data: Record<string, unknown> }> {
  if (!Array.isArray(rawRows)) return [];
  const fieldsByEntity = new Map<string, Set<string>>();
  for (const entity of spec.entities) {
    fieldsByEntity.set(entity.key, new Set(entity.fields.map((field) => field.key)));
  }
  const out: Array<{ entity: string; key: string; data: Record<string, unknown> }> = [];
  for (const raw of rawRows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as { entity?: unknown; key?: unknown; data?: unknown };
    if (typeof row.entity !== "string" || typeof row.key !== "string" || row.key.length === 0) continue;
    const allowedFields = fieldsByEntity.get(row.entity);
    if (!allowedFields) continue;
    if (!row.data || typeof row.data !== "object" || Array.isArray(row.data)) continue;
    const data: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(row.data as Record<string, unknown>)) {
      if (allowedFields.has(field)) data[field] = value;
    }
    if (Object.keys(data).length === 0) continue;
    out.push({ entity: row.entity, key: row.key, data });
  }
  return out;
}

function parseSeedFileRows(actual: unknown): {
  rows: Array<{ entity: string; id: string; data: Record<string, unknown>; index: number }>;
  issues: SeedValidationIssue[];
} {
  const issues: SeedValidationIssue[] = [];
  if (!Array.isArray(actual)) {
    return {
      rows: [],
      issues: [{ path: "app-spec/seed.json", message: "must be a JSON array of seed rows" }],
    };
  }
  const rows: Array<{ entity: string; id: string; data: Record<string, unknown>; index: number }> = [];
  actual.forEach((raw, index) => {
    if (!isRecord(raw)) {
      issues.push({ path: `app-spec/seed.json[${index}]`, message: "must be an object" });
      return;
    }
    if (typeof raw.entity !== "string" || raw.entity.trim().length === 0) {
      issues.push({ path: `app-spec/seed.json[${index}].entity`, message: "must be a non-empty entity key" });
      return;
    }
    if (typeof raw.id !== "string" || !UUID_RE.test(raw.id)) {
      issues.push({ path: `app-spec/seed.json[${index}].id`, message: "must be a UUID string" });
      return;
    }
    if (!isRecord(raw.data)) {
      issues.push({ path: `app-spec/seed.json[${index}].data`, message: "must be an object" });
      return;
    }
    rows.push({ entity: raw.entity, id: raw.id, data: raw.data, index });
  });
  return { rows, issues };
}

/**
 * Compare committed `app-spec/seed.json` rows with canonical rows derived from
 * the brief seed rows + effective spec. Reports missing/extra rows and every
 * field mismatch (including missing/miscomputed derived fields).
 */
export function compareSeedFileRows(
  spec: AppSpec,
  expected: SeedFileRow[],
  actual: unknown
): SeedValidationIssue[] {
  const parsed = parseSeedFileRows(actual);
  const issues = [...parsed.issues];
  const entities = new Map(spec.entities.map((entity) => [entity.key, entity]));
  const titleOf = (entityKey: string, data: Record<string, unknown>): string | null => {
    const titleField = entities.get(entityKey)?.titleField;
    if (!titleField) return null;
    const value = data[titleField];
    return typeof value === "string" && value.trim().length > 0 ? value : null;
  };

  const remaining = [...expected];
  for (const actualRow of parsed.rows) {
    let expectedIndex = remaining.findIndex(
      (row) => row.entity === actualRow.entity && row.id === actualRow.id
    );
    if (expectedIndex < 0) {
      const title = titleOf(actualRow.entity, actualRow.data);
      expectedIndex = remaining.findIndex(
        (row) =>
          row.entity === actualRow.entity &&
          title !== null &&
          titleOf(row.entity, row.data) === title
      );
    }
    if (expectedIndex < 0) {
      expectedIndex = remaining.findIndex((row) => row.entity === actualRow.entity);
    }
    if (expectedIndex < 0) {
      issues.push({
        code: "SEED_ROW_NOT_DERIVED",
        path: `app-spec/seed.json[${actualRow.index}]`,
        message: `unexpected seed row ${actualRow.entity}/${actualRow.id} (not derived from the brief seed rows/effective spec)`,
        details: { entity: actualRow.entity, id: actualRow.id, index: actualRow.index },
      });
      continue;
    }
    const expectedRow = remaining.splice(expectedIndex, 1)[0]!;
    const expectedData = expectedRow.data;
    const actualData = actualRow.data;
    const label = `${actualRow.entity}/${titleOf(actualRow.entity, expectedData) ?? expectedRow.id}`;
    for (const field of Object.keys(expectedData).sort()) {
      if (!Object.prototype.hasOwnProperty.call(actualData, field)) {
        issues.push({
          code: "SEED_FIELD_MISSING",
          path: `app-spec/seed.json[${actualRow.index}].data.${field}`,
          message: `${label}: field ${field} is missing; expected ${stableJson(expectedData[field])} from brief seed rows/create rules`,
          details: {
            entity: actualRow.entity,
            id: actualRow.id,
            field,
            expected: expectedData[field],
            index: actualRow.index,
          },
        });
      } else if (!seedValuesEqual(actualData[field], expectedData[field])) {
        issues.push({
          code: "SEED_FIELD_MISMATCH",
          path: `app-spec/seed.json[${actualRow.index}].data.${field}`,
          message: `${label}: field ${field} is ${stableJson(actualData[field])}; expected ${stableJson(expectedData[field])} from brief seed rows/create rules`,
          details: {
            entity: actualRow.entity,
            id: actualRow.id,
            field,
            expected: expectedData[field],
            actual: actualData[field],
            index: actualRow.index,
          },
        });
      }
    }
    for (const field of Object.keys(actualData).sort()) {
      if (!Object.prototype.hasOwnProperty.call(expectedData, field)) {
        issues.push({
          path: `app-spec/seed.json[${actualRow.index}].data.${field}`,
          message: `${label}: unexpected field ${field} is not in the effective spec/brief seed projections`,
        });
      }
    }
  }
  for (const missing of remaining) {
    const title = titleOf(missing.entity, missing.data);
    issues.push({
      path: "app-spec/seed.json",
      message: `missing seed row ${missing.entity}/${title ?? missing.id} derived from the brief`,
    });
  }
  return issues;
}
