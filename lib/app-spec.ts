/**
 * TypeScript App Spec v1 contract + deterministic validator.
 *
 * This module is the Builder-side canonical definition of `app-spec/app.json`.
 * It is intentionally self-contained (no I/O, no Node APIs) so the same
 * validator runs in tests, route handlers, and workers.
 *
 * The validator never mutates its input. It collects every discoverable
 * error with a path prefix (e.g. `entities[0].fields[2].type`) and returns a
 * freshly constructed, canonically shaped AppSpec on success.
 */

export const APP_SPEC_VERSION = 1 as const;

export const APP_SPEC_LIMITS = {
  maxEntities: 24,
  maxFieldsPerEntity: 40,
  maxOptionsPerField: 32,
  maxViewsPerEntity: 32,
  maxRules: 100,
  maxDashboards: 24,
  maxCardsPerDashboard: 12,
  maxNavigationItems: 32,
  maxKeyLength: 64,
  maxNameLength: 160,
  maxMessageLength: 500,
} as const;

export const APP_FIELD_TYPES = [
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

export type AppFieldType = (typeof APP_FIELD_TYPES)[number];

export const APP_ROLES = [
  "owner",
  "admin",
  "manager",
  "employee",
  "external_collaborator",
] as const;

export type AppRole = (typeof APP_ROLES)[number];

export const APP_PERMISSION_ACTIONS = [
  "read",
  "create",
  "update",
  "delete",
  "transition",
] as const;

export type AppPermissionAction = (typeof APP_PERMISSION_ACTIONS)[number];

export const APP_WORKFLOW_CATEGORIES = [
  "not_started",
  "active",
  "done",
  "cancelled",
] as const;

export type AppWorkflowCategory = (typeof APP_WORKFLOW_CATEGORIES)[number];

export const APP_VIEW_TYPES = ["table", "list", "board", "calendar"] as const;

export type AppViewType = (typeof APP_VIEW_TYPES)[number];

export const APP_FILTER_OPS = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "contains",
] as const;

export type AppFilterOp = (typeof APP_FILTER_OPS)[number];

export const APP_CONDITION_OPS = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "contains",
  "is_empty",
  "is_not_empty",
  "changed",
] as const;

export type AppConditionOp = (typeof APP_CONDITION_OPS)[number];

export const APP_RULE_EVENTS = ["create", "update", "delete", "transition"] as const;

export type AppRuleEvent = (typeof APP_RULE_EVENTS)[number];

export const APP_AGGREGATES = ["count", "sum", "avg"] as const;

export type AppAggregate = (typeof APP_AGGREGATES)[number];

export const APP_CARD_TYPES = ["metric", "list"] as const;

export type AppCardType = (typeof APP_CARD_TYPES)[number];

export const APP_THEME_TYPOGRAPHY = ["sans", "serif", "mixed"] as const;
export type AppThemeTypography = (typeof APP_THEME_TYPOGRAPHY)[number];

export const APP_THEME_DENSITIES = ["compact", "comfortable", "spacious"] as const;
export type AppThemeDensity = (typeof APP_THEME_DENSITIES)[number];

export const APP_THEME_RADII = ["sharp", "soft", "rounded"] as const;
export type AppThemeRadius = (typeof APP_THEME_RADII)[number];

/** Accessible six-color palette applied to every generated app surface. */
export interface AppThemePalette {
  background: string;
  surface: string;
  text: string;
  textMuted: string;
  accent: string;
  accentForeground: string;
  border: string;
}

export interface AppTheme {
  palette: {
    light: AppThemePalette;
    dark: AppThemePalette;
  };
  typography?: AppThemeTypography;
  density?: AppThemeDensity;
  radius?: AppThemeRadius;
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface AppConfig {
  name: string;
  tagline: string;
  timezone: string;
  currency: string;
  theme?: AppTheme;
}

export interface AppFieldConstraints {
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}

export interface AppRelation {
  entity: string;
  multiple?: boolean;
}

export interface AppField {
  key: string;
  label: string;
  type: AppFieldType;
  required?: boolean;
  options?: string[];
  relation?: AppRelation;
  default?: JsonValue;
  constraints?: AppFieldConstraints;
}

export interface AppWorkflowState {
  key: string;
  label: string;
  category: AppWorkflowCategory;
}

export interface AppWorkflowTransition {
  from: string;
  to: string;
  roles?: AppRole[];
}

export interface AppWorkflow {
  /** Defaults to "status"; in V1 it must equal "status" if provided. */
  field?: string;
  initial: string;
  states: AppWorkflowState[];
  transitions: AppWorkflowTransition[];
}

export interface AppViewFilter {
  field: string;
  op: AppFilterOp;
  value: JsonValue;
}

export interface AppViewSort {
  field: string;
  direction: "asc" | "desc";
}

export interface AppView {
  key: string;
  name: string;
  type: AppViewType;
  columns?: string[];
  groupBy?: string;
  dateField?: string;
  filters?: AppViewFilter[];
  sort?: AppViewSort[];
}

export type AppPermissions = Partial<Record<AppRole, AppPermissionAction[]>>;

export interface AppEntity {
  key: string;
  name: string;
  pluralName: string;
  icon?: string;
  titleField: string;
  fields: AppField[];
  workflow?: AppWorkflow;
  views: AppView[];
  permissions?: AppPermissions;
}

export interface AppConditionLeaf {
  field: string;
  op: AppConditionOp;
  value?: JsonValue;
  otherField?: string;
}

export interface AppConditionAll {
  all: AppCondition[];
}

export interface AppConditionAny {
  any: AppCondition[];
}

export interface AppConditionNot {
  not: AppCondition;
}

export type AppCondition =
  | AppConditionLeaf
  | AppConditionAll
  | AppConditionAny
  | AppConditionNot;

export interface AppRequiredWhenGuard {
  type: "requiredWhen";
  fields: string[];
  when?: AppCondition;
  message?: string;
}

export interface AppUniqueGuard {
  type: "unique";
  fields: string[];
  scopeFields?: string[];
  message?: string;
}

export interface AppRelationRequiredGuard {
  type: "relationRequired";
  field: string;
  message?: string;
}

export interface AppNoTimeOverlapGuard {
  type: "noTimeOverlap";
  startField: string;
  endField: string;
  resourceFields?: string[];
  message?: string;
}

export interface AppConditionGuard {
  type: "condition";
  when: AppCondition;
  message: string;
}

export type AppGuard =
  | AppRequiredWhenGuard
  | AppUniqueGuard
  | AppRelationRequiredGuard
  | AppNoTimeOverlapGuard
  | AppConditionGuard;

export interface AppSetFieldEffect {
  type: "setField";
  field: string;
  value?: JsonValue;
  fromField?: string;
}

export interface AppAddToFieldEffect {
  type: "addToField";
  field: string;
  delta?: number;
  deltaFromField?: string;
}

export interface AppCreateRecordEffect {
  type: "createRecord";
  entity: string;
  data: Record<string, JsonValue | { fromField: string }>;
}

export interface AppUpdateRelatedEffect {
  type: "updateRelated";
  field: string;
  targetField: string;
  delta?: number;
  setValue?: JsonValue;
}

export interface AppRejectEffect {
  type: "reject";
  message: string;
}

export type AppEffect =
  | AppSetFieldEffect
  | AppAddToFieldEffect
  | AppCreateRecordEffect
  | AppUpdateRelatedEffect
  | AppRejectEffect;

export interface AppRuleTrigger {
  entity: string;
  event: AppRuleEvent;
}

export interface AppRule {
  key: string;
  name?: string;
  trigger: AppRuleTrigger;
  guards?: AppGuard[];
  conditions?: AppCondition;
  effects?: AppEffect[];
}

export interface AppDashboardCard {
  key: string;
  title: string;
  type: AppCardType;
  entity: string;
  aggregate?: AppAggregate;
  field?: string;
  filter?: AppCondition;
  limit?: number;
  view?: string;
}

export interface AppDashboard {
  key: string;
  name: string;
  cards: AppDashboardCard[];
}

export interface AppNavigationItem {
  label: string;
  entity: string;
  icon?: string;
}

export interface AppSpec {
  specVersion: typeof APP_SPEC_VERSION;
  app: AppConfig;
  entities: AppEntity[];
  rules: AppRule[];
  dashboards: AppDashboard[];
  navigation: AppNavigationItem[];
}

export interface AppSpecValidationError {
  path: string;
  message: string;
}

export type AppSpecValidationResult =
  | { ok: true; spec: AppSpec }
  | { ok: false; errors: AppSpecValidationError[] };

/** Snake-case key rule from the canonical contract (1..64 chars). */
const SNAKE_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Keys that do not mandate snake_case (view/rule/dashboard/card keys) still
 * must be safe, bounded identifiers: max 64 chars, no whitespace or control
 * characters, only letters/digits/underscore/hyphen/dot.
 */
const GENERAL_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

const UNSAFE_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "toLocaleString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const FIELD_TYPE_SET = new Set<string>(APP_FIELD_TYPES);
const ROLE_SET = new Set<string>(APP_ROLES);
const PERMISSION_ACTION_SET = new Set<string>(APP_PERMISSION_ACTIONS);
const WORKFLOW_CATEGORY_SET = new Set<string>(APP_WORKFLOW_CATEGORIES);
const VIEW_TYPE_SET = new Set<string>(APP_VIEW_TYPES);
const FILTER_OP_SET = new Set<string>(APP_FILTER_OPS);
const CONDITION_OP_SET = new Set<string>(APP_CONDITION_OPS);
const RULE_EVENT_SET = new Set<string>(APP_RULE_EVENTS);
const AGGREGATE_SET = new Set<string>(APP_AGGREGATES);
const CARD_TYPE_SET = new Set<string>(APP_CARD_TYPES);

const TOP_LEVEL_KEYS = new Set([
  "specVersion",
  "app",
  "entities",
  "rules",
  "dashboards",
  "navigation",
]);
const APP_KEYS = new Set(["name", "tagline", "timezone", "currency", "theme"]);
const THEME_KEYS = new Set(["palette", "typography", "density", "radius"]);
const THEME_PALETTE_KEYS = new Set(["light", "dark"]);
const THEME_COLOR_KEYS = [
  "background",
  "surface",
  "text",
  "textMuted",
  "accent",
  "accentForeground",
  "border",
] as const;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MIN_TEXT_CONTRAST = 4.5;
const ENTITY_KEYS = new Set([
  "key",
  "name",
  "pluralName",
  "icon",
  "titleField",
  "fields",
  "workflow",
  "views",
  "permissions",
]);
const FIELD_KEYS = new Set([
  "key",
  "label",
  "type",
  "required",
  "options",
  "relation",
  "default",
  "constraints",
]);
const RELATION_KEYS = new Set(["entity", "multiple"]);
const CONSTRAINT_KEYS = new Set(["min", "max", "minLength", "maxLength", "pattern"]);
const WORKFLOW_KEYS = new Set(["field", "initial", "states", "transitions"]);
const STATE_KEYS = new Set(["key", "label", "category"]);
const TRANSITION_KEYS = new Set(["from", "to", "roles"]);
const VIEW_KEYS = new Set([
  "key",
  "name",
  "type",
  "columns",
  "groupBy",
  "dateField",
  "filters",
  "sort",
]);
const FILTER_KEYS = new Set(["field", "op", "value"]);
const SORT_KEYS = new Set(["field", "direction"]);
const RULE_KEYS = new Set(["key", "name", "trigger", "guards", "conditions", "effects"]);
const TRIGGER_KEYS = new Set(["entity", "event"]);
const LEAF_CONDITION_KEYS = new Set(["field", "op", "value", "otherField"]);
const DASHBOARD_KEYS = new Set(["key", "name", "cards"]);
const CARD_KEYS = new Set([
  "key",
  "title",
  "type",
  "entity",
  "aggregate",
  "field",
  "filter",
  "limit",
  "view",
]);
const NAV_KEYS = new Set(["label", "entity", "icon"]);
const REQUIRES_ONE_VALUE_OPS = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
]);
const COMPARISON_WITH_OTHER_OPS = new Set(["eq", "neq", "gt", "gte", "lt", "lte"]);
const NO_VALUE_OPS = new Set(["is_empty", "is_not_empty", "changed"]);

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function childPath(base: string, key: string): string {
  return base === "" ? key : `${base}.${key}`;
}

function indexPath(base: string, index: number): string {
  return `${base}[${index}]`;
}

function cloneJsonValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((item) => cloneJsonValue(item));
  if (value !== null && typeof value === "object") {
    const out: { [key: string]: JsonValue } = {};
    for (const key of Object.keys(value)) {
      out[key] = cloneJsonValue(value[key]);
    }
    return out;
  }
  return value;
}

class Validator {
  readonly errors: AppSpecValidationError[] = [];

  add(path: string, message: string): void {
    this.errors.push({ path, message });
  }

  checkAllowedKeys(
    obj: Record<string, unknown>,
    basePath: string,
    allowed: Set<string>
  ): void {
    for (const key of Object.keys(obj)) {
      if (!allowed.has(key)) {
        this.add(childPath(basePath, key), `unknown property "${key}"`);
      }
    }
  }

  readStringField(
    obj: Record<string, unknown>,
    key: string,
    basePath: string,
    opts: { required?: boolean; nonEmpty?: boolean; maxLength?: number } = {}
  ): string | undefined {
    const path = childPath(basePath, key);
    const required = opts.required !== false;
    const nonEmpty = opts.nonEmpty !== false;
    if (!hasOwn(obj, key) || obj[key] === undefined) {
      if (required) this.add(path, "is required");
      return undefined;
    }
    const value = obj[key];
    if (typeof value !== "string") {
      this.add(path, "must be a string");
      return undefined;
    }
    if (nonEmpty && value.trim().length === 0) {
      this.add(path, "must be a non-empty string");
    }
    if (opts.maxLength !== undefined && value.length > opts.maxLength) {
      this.add(path, `must be at most ${opts.maxLength} characters`);
    }
    return value;
  }

  readKeyField(
    obj: Record<string, unknown>,
    key: string,
    basePath: string,
    style: "snake" | "general"
  ): string | undefined {
    const path = childPath(basePath, key);
    const value = this.readStringField(obj, key, basePath, {
      required: true,
      nonEmpty: true,
      maxLength: APP_SPEC_LIMITS.maxKeyLength,
    });
    if (value === undefined) return undefined;
    if (style === "snake") {
      if (!SNAKE_KEY_RE.test(value)) {
        this.add(path, "must be a snake_case key matching /^[a-z][a-z0-9_]{0,63}$/");
      }
    } else if (!GENERAL_KEY_RE.test(value)) {
      this.add(
        path,
        "must be at most 64 characters and contain only letters, digits, '_', '-', or '.'"
      );
    }
    if (UNSAFE_KEYS.has(value)) {
      this.add(path, `key "${value}" is reserved`);
    }
    return value;
  }

  readArrayField(
    obj: Record<string, unknown>,
    key: string,
    basePath: string,
    opts: { required?: boolean; maxLength?: number } = {}
  ): unknown[] | undefined {
    const path = childPath(basePath, key);
    const required = opts.required !== false;
    if (!hasOwn(obj, key) || obj[key] === undefined) {
      if (required) this.add(path, "is required");
      return undefined;
    }
    const value = obj[key];
    if (!Array.isArray(value)) {
      this.add(path, "must be an array");
      return undefined;
    }
    if (opts.maxLength !== undefined && value.length > opts.maxLength) {
      this.add(path, `must contain at most ${opts.maxLength} items`);
    }
    return value;
  }

  validateJsonValue(
    value: unknown,
    path: string,
    stack: Set<object> = new Set(),
    depth = 0
  ): boolean {
    if (depth > 64) {
      this.add(path, "value nesting exceeds maximum depth of 64");
      return false;
    }
    if (value === null || typeof value === "string" || typeof value === "boolean") {
      return true;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        this.add(path, "must be a finite JSON number");
        return false;
      }
      return true;
    }
    if (typeof value !== "object") {
      this.add(path, "must be a JSON value (string, number, boolean, null, array, or object)");
      return false;
    }
    if (stack.has(value)) {
      this.add(path, "must not contain circular references");
      return false;
    }
    stack.add(value);
    let ok = true;
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (!this.validateJsonValue(item, indexPath(path, index), stack, depth + 1)) ok = false;
      });
    } else if (!isPlainRecord(value)) {
      this.add(path, "must be a plain JSON object");
      ok = false;
    } else {
      for (const key of Object.keys(value)) {
        if (UNSAFE_KEYS.has(key)) {
          this.add(childPath(path, key), `key "${key}" is not allowed`);
          ok = false;
          continue;
        }
        if (
          !this.validateJsonValue(
            value[key],
            childPath(path, key),
            stack,
            depth + 1
          )
        ) {
          ok = false;
        }
      }
    }
    stack.delete(value);
    return ok;
  }
}

interface FieldMeta {
  type?: AppFieldType;
  relationTarget?: string;
  relationMultiple?: boolean;
  options?: string[];
}

interface EntityMeta {
  key?: string;
  fields: Map<string, FieldMeta>;
  viewKeys: Set<string>;
}

interface ValidationContext {
  v: Validator;
  entityByKey: Map<string, EntityMeta>;
}

function emptyEntityMeta(): EntityMeta {
  return { fields: new Map(), viewKeys: new Set() };
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((start) => {
    const value = parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

export function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  const light = Math.max(a, b);
  const dark = Math.min(a, b);
  return (light + 0.05) / (dark + 0.05);
}

function readThemeColor(
  v: Validator,
  raw: Record<string, unknown>,
  key: (typeof THEME_COLOR_KEYS)[number],
  path: string
): string | undefined {
  const colorPath = childPath(path, key);
  if (!hasOwn(raw, key) || raw[key] === undefined) {
    v.add(colorPath, "is required");
    return undefined;
  }
  const value = raw[key];
  if (typeof value !== "string") {
    v.add(colorPath, "must be a #rrggbb hex color string");
    return undefined;
  }
  if (!HEX_COLOR_RE.test(value)) {
    v.add(colorPath, "must be a #rrggbb hex color");
    return undefined;
  }
  return value.toLowerCase();
}

function validateThemePalette(
  v: Validator,
  raw: unknown,
  path: string
): AppThemePalette | undefined {
  if (!isPlainRecord(raw)) {
    v.add(path, "must be an object");
    return undefined;
  }
  v.checkAllowedKeys(raw, path, new Set(THEME_COLOR_KEYS));
  const palette = {} as Record<(typeof THEME_COLOR_KEYS)[number], string | undefined>;
  for (const key of THEME_COLOR_KEYS) {
    palette[key] = readThemeColor(v, raw, key, path);
  }
  const { background, surface, text, textMuted, accent, accentForeground, border } = palette;
  if (background && surface && text && textMuted && accent && accentForeground && border) {
    const checks: Array<[string, string, string, string]> = [
      ["text", text, background, "background"],
      ["text", text, surface, "surface"],
      ["textMuted", textMuted, background, "background"],
      ["textMuted", textMuted, surface, "surface"],
      ["accent", accent, background, "background"],
      ["accent", accent, surface, "surface"],
      ["accentForeground", accentForeground, accent, "accent"],
    ];
    for (const [foregroundKey, foreground, backgroundValue, backgroundKey] of checks) {
      const ratio = contrastRatio(foreground, backgroundValue);
      if (ratio < MIN_TEXT_CONTRAST) {
        v.add(
          childPath(path, foregroundKey),
          `contrast ratio against ${backgroundKey} is ${ratio.toFixed(2)}:1; must be at least ${MIN_TEXT_CONTRAST}:1`
        );
      }
    }
    return { background, surface, text, textMuted, accent, accentForeground, border };
  }
  return undefined;
}

function readThemeEnum<T extends string>(
  v: Validator,
  raw: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  path: string
): T | undefined {
  if (!hasOwn(raw, key) || raw[key] === undefined) return undefined;
  const value = raw[key];
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    v.add(childPath(path, key), `must be one of ${allowed.join(", ")}`);
    return undefined;
  }
  return value as T;
}

function validateTheme(v: Validator, raw: unknown, path: string): AppTheme | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainRecord(raw)) {
    v.add(path, "must be an object");
    return undefined;
  }
  v.checkAllowedKeys(raw, path, THEME_KEYS);
  const palettePath = childPath(path, "palette");
  if (!hasOwn(raw, "palette") || raw.palette === undefined) {
    v.add(palettePath, "is required");
    return undefined;
  }
  if (!isPlainRecord(raw.palette)) {
    v.add(palettePath, "must be an object");
    return undefined;
  }
  const rawPalette = raw.palette;
  v.checkAllowedKeys(rawPalette, palettePath, THEME_PALETTE_KEYS);
  const light = hasOwn(rawPalette, "light")
    ? validateThemePalette(v, rawPalette.light, childPath(palettePath, "light"))
    : (v.add(childPath(palettePath, "light"), "is required"), undefined);
  const dark = hasOwn(rawPalette, "dark")
    ? validateThemePalette(v, rawPalette.dark, childPath(palettePath, "dark"))
    : (v.add(childPath(palettePath, "dark"), "is required"), undefined);
  const typography = readThemeEnum(v, raw, "typography", APP_THEME_TYPOGRAPHY, path);
  const density = readThemeEnum(v, raw, "density", APP_THEME_DENSITIES, path);
  const radius = readThemeEnum(v, raw, "radius", APP_THEME_RADII, path);
  if (!light || !dark) return undefined;
  return {
    palette: { light, dark },
    ...(typography !== undefined ? { typography } : {}),
    ...(density !== undefined ? { density } : {}),
    ...(radius !== undefined ? { radius } : {}),
  };
}

function validateApp(v: Validator, raw: unknown, path: string): AppConfig | undefined {
  if (!isPlainRecord(raw)) {
    v.add(path, "must be an object");
    return undefined;
  }
  v.checkAllowedKeys(raw, path, APP_KEYS);
  const name = v.readStringField(raw, "name", path, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxNameLength,
  });
  const tagline = v.readStringField(raw, "tagline", path, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxNameLength,
  });
  const timezone = v.readStringField(raw, "timezone", path, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxNameLength,
  });
  const currency = v.readStringField(raw, "currency", path, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxNameLength,
  });
  const theme = validateTheme(v, raw.theme, childPath(path, "theme"));
  return {
    name: name ?? "",
    tagline: tagline ?? "",
    timezone: timezone ?? "",
    currency: currency ?? "",
    ...(theme !== undefined ? { theme } : {}),
  };
}

function validateFieldKeys(
  v: Validator,
  raw: Record<string, unknown>,
  key: string,
  basePath: string,
  meta: EntityMeta,
  opts: { required?: boolean; nonEmpty?: boolean } = {}
): string[] | undefined {
  const path = childPath(basePath, key);
  const required = opts.required !== false;
  const nonEmpty = opts.nonEmpty !== false;
  const arr = v.readArrayField(raw, key, basePath, { required });
  if (arr === undefined) return undefined;
  if (nonEmpty && arr.length === 0) {
    v.add(path, "must contain at least one field");
  }
  const out: string[] = [];
  const seen = new Set<string>();
  arr.forEach((item, index) => {
    const itemPath = indexPath(path, index);
    if (typeof item !== "string" || item.trim().length === 0) {
      v.add(itemPath, "must be a non-empty field key");
      return;
    }
    if (item.length > APP_SPEC_LIMITS.maxKeyLength) {
      v.add(itemPath, `field key must be at most ${APP_SPEC_LIMITS.maxKeyLength} characters`);
    }
    if (seen.has(item)) {
      v.add(itemPath, `duplicate field "${item}"`);
      return;
    }
    seen.add(item);
    if (!meta.fields.has(item)) {
      v.add(itemPath, `unknown field "${item}"`);
      return;
    }
    out.push(item);
  });
  return out;
}

function validateOptionalString(
  v: Validator,
  raw: Record<string, unknown>,
  key: string,
  basePath: string,
  maxLength: number
): string | undefined {
  if (!hasOwn(raw, key) || raw[key] === undefined) return undefined;
  return v.readStringField(raw, key, basePath, {
    required: false,
    nonEmpty: true,
    maxLength,
  });
}

function validateOptionalMessage(
  v: Validator,
  raw: Record<string, unknown>,
  key: string,
  basePath: string
): string | undefined {
  if (!hasOwn(raw, key) || raw[key] === undefined) return undefined;
  return v.readStringField(raw, key, basePath, {
    required: false,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxMessageLength,
  });
}

function validateConstraints(
  v: Validator,
  raw: unknown,
  path: string
): AppFieldConstraints | undefined {
  if (!isPlainRecord(raw)) {
    v.add(path, "must be an object");
    return undefined;
  }
  v.checkAllowedKeys(raw, path, CONSTRAINT_KEYS);
  const out: AppFieldConstraints = {};

  const readNumber = (key: "min" | "max"): number | undefined => {
    if (!hasOwn(raw, key) || raw[key] === undefined) return undefined;
    const val = raw[key];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      v.add(childPath(path, key), "must be a finite number");
      return undefined;
    }
    out[key] = val;
    return val;
  };

  const readLength = (key: "minLength" | "maxLength"): number | undefined => {
    if (!hasOwn(raw, key) || raw[key] === undefined) return undefined;
    const val = raw[key];
    if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
      v.add(childPath(path, key), "must be a non-negative integer");
      return undefined;
    }
    out[key] = val;
    return val;
  };

  const min = readNumber("min");
  const max = readNumber("max");
  if (min !== undefined && max !== undefined && min > max) {
    v.add(childPath(path, "min"), "min must be less than or equal to max");
  }
  const minLength = readLength("minLength");
  const maxLength = readLength("maxLength");
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    v.add(
      childPath(path, "minLength"),
      "minLength must be less than or equal to maxLength"
    );
  }
  if (hasOwn(raw, "pattern") && raw.pattern !== undefined) {
    const pattern = raw.pattern;
    if (typeof pattern !== "string") {
      v.add(childPath(path, "pattern"), "must be a string");
    } else {
      try {
        new RegExp(pattern);
        out.pattern = pattern;
      } catch {
        v.add(childPath(path, "pattern"), "must be a valid regular expression");
      }
    }
  }
  void out;
  return out;
}

function validateDefaultCompatibility(
  v: Validator,
  value: unknown,
  path: string,
  meta: FieldMeta
): void {
  if (value === null) return;
  const type = meta.type;
  if (type === undefined) return;
  switch (type) {
    case "text":
    case "long_text":
    case "date":
    case "datetime":
    case "user":
      if (typeof value !== "string") {
        v.add(path, `default for ${type} field must be a string`);
      }
      break;
    case "select":
      if (typeof value !== "string") {
        v.add(path, "default for select field must be a string");
      } else if (
        meta.options !== undefined &&
        meta.options.length > 0 &&
        !meta.options.includes(value)
      ) {
        v.add(path, `default "${value}" is not one of the field options`);
      }
      break;
    case "number":
    case "currency":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        v.add(path, `default for ${type} field must be a finite number`);
      }
      break;
    case "boolean":
      if (typeof value !== "boolean") {
        v.add(path, "default for boolean field must be a boolean");
      }
      break;
    case "multi_select":
      if (!Array.isArray(value)) {
        v.add(path, "default for multi_select field must be an array of strings");
      } else if (value.some((item) => typeof item !== "string")) {
        v.add(path, "default for multi_select field must be an array of strings");
      } else if (
        meta.options !== undefined &&
        meta.options.length > 0 &&
        value.some((item) => !meta.options!.includes(item as string))
      ) {
        v.add(path, "default contains a value not in the field options");
      }
      break;
    case "relation":
      if (meta.relationMultiple) {
        if (
          !Array.isArray(value) ||
          value.some((item) => typeof item !== "string" && typeof item !== "number")
        ) {
          v.add(path, "default for multiple relation field must be an array of ids");
        }
      } else if (typeof value !== "string" && typeof value !== "number") {
        v.add(path, "default for relation field must be a string or number id");
      }
      break;
  }
}

function validateView(
  v: Validator,
  raw: unknown,
  basePath: string,
  meta: EntityMeta,
  seenViewKeys: Set<string>
): AppView | undefined {
  if (!isPlainRecord(raw)) {
    v.add(basePath, "must be an object");
    return undefined;
  }
  v.checkAllowedKeys(raw, basePath, VIEW_KEYS);
  const key = v.readKeyField(raw, "key", basePath, "general");
  if (key !== undefined) {
    if (seenViewKeys.has(key)) {
      v.add(childPath(basePath, "key"), `duplicate view key "${key}"`);
    } else {
      seenViewKeys.add(key);
    }
    if (!UNSAFE_KEYS.has(key)) meta.viewKeys.add(key);
  }
  const name = v.readStringField(raw, "name", basePath, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxNameLength,
  });
  const typeRaw = v.readStringField(raw, "type", basePath, {
    required: true,
    nonEmpty: true,
    maxLength: 64,
  });
  let type: AppViewType | undefined;
  if (typeRaw !== undefined) {
    if (!VIEW_TYPE_SET.has(typeRaw)) {
      v.add(
        childPath(basePath, "type"),
        `unknown view type "${typeRaw}" (expected table, list, board, or calendar)`
      );
    } else {
      type = typeRaw as AppViewType;
    }
  }

  let columns: string[] | undefined;
  if (hasOwn(raw, "columns") && raw.columns !== undefined) {
    const arr = v.readArrayField(raw, "columns", basePath, { required: false });
    if (arr !== undefined) {
      columns = [];
      const seenColumns = new Set<string>();
      arr.forEach((item, index) => {
        const itemPath = indexPath(childPath(basePath, "columns"), index);
        if (typeof item !== "string" || item.trim().length === 0) {
          v.add(itemPath, "must be a non-empty field key");
          return;
        }
        if (seenColumns.has(item)) {
          v.add(itemPath, `duplicate column field "${item}"`);
          return;
        }
        seenColumns.add(item);
        if (!meta.fields.has(item)) {
          v.add(itemPath, `unknown field "${item}"`);
          return;
        }
        columns!.push(item);
      });
    }
  }

  let groupBy: string | undefined;
  let groupByProvided = false;
  if (hasOwn(raw, "groupBy") && raw.groupBy !== undefined) {
    groupByProvided = true;
    groupBy = v.readStringField(raw, "groupBy", basePath, {
      required: false,
      nonEmpty: true,
      maxLength: APP_SPEC_LIMITS.maxKeyLength,
    });
    if (groupBy !== undefined) {
      const field = meta.fields.get(groupBy);
      if (!field) {
        v.add(childPath(basePath, "groupBy"), `unknown field "${groupBy}"`);
      } else if (field.type !== "select") {
        v.add(
          childPath(basePath, "groupBy"),
          `groupBy field "${groupBy}" must be a workflow/select field`
        );
      }
    }
  }
  if (type === "board" && !groupByProvided) {
    v.add(childPath(basePath, "groupBy"), "is required for board views");
  }

  let dateField: string | undefined;
  let dateFieldProvided = false;
  if (hasOwn(raw, "dateField") && raw.dateField !== undefined) {
    dateFieldProvided = true;
    dateField = v.readStringField(raw, "dateField", basePath, {
      required: false,
      nonEmpty: true,
      maxLength: APP_SPEC_LIMITS.maxKeyLength,
    });
    if (dateField !== undefined) {
      const field = meta.fields.get(dateField);
      if (!field) {
        v.add(childPath(basePath, "dateField"), `unknown field "${dateField}"`);
      } else if (field.type !== "date" && field.type !== "datetime") {
        v.add(
          childPath(basePath, "dateField"),
          `dateField "${dateField}" must have type date or datetime`
        );
      }
    }
  }
  if (type === "calendar" && !dateFieldProvided) {
    v.add(childPath(basePath, "dateField"), "is required for calendar views");
  }

  let filters: AppViewFilter[] | undefined;
  if (hasOwn(raw, "filters") && raw.filters !== undefined) {
    const arr = v.readArrayField(raw, "filters", basePath, { required: false });
    if (arr !== undefined) {
      filters = [];
      arr.forEach((item, index) => {
        const itemBase = indexPath(childPath(basePath, "filters"), index);
        if (!isPlainRecord(item)) {
          v.add(itemBase, "must be an object");
          return;
        }
        v.checkAllowedKeys(item, itemBase, FILTER_KEYS);
        const field = v.readStringField(item, "field", itemBase, {
          required: true,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxKeyLength,
        });
        if (field !== undefined && !meta.fields.has(field)) {
          v.add(childPath(itemBase, "field"), `unknown field "${field}"`);
        }
        const opRaw = v.readStringField(item, "op", itemBase, {
          required: true,
          nonEmpty: true,
          maxLength: 32,
        });
        let op: AppFilterOp | undefined;
        if (opRaw !== undefined) {
          if (!FILTER_OP_SET.has(opRaw)) {
            v.add(
              childPath(itemBase, "op"),
              `unknown filter op "${opRaw}"`
            );
          } else {
            op = opRaw as AppFilterOp;
          }
        }
        let hasValue = hasOwn(item, "value") && item.value !== undefined;
        if (!hasValue) {
          v.add(childPath(itemBase, "value"), "is required");
        } else {
          v.validateJsonValue(item.value, childPath(itemBase, "value"));
          if (op === "in" && !Array.isArray(item.value)) {
            v.add(childPath(itemBase, "value"), 'must be an array for filter op "in"');
          }
          hasValue = true;
        }
        if (field !== undefined && op !== undefined && hasValue) {
          filters!.push({
            field,
            op,
            value: cloneJsonValue(item.value as JsonValue),
          });
        }
      });
    }
  }

  let sort: AppViewSort[] | undefined;
  if (hasOwn(raw, "sort") && raw.sort !== undefined) {
    const arr = v.readArrayField(raw, "sort", basePath, { required: false });
    if (arr !== undefined) {
      sort = [];
      const seenSortFields = new Set<string>();
      arr.forEach((item, index) => {
        const itemBase = indexPath(childPath(basePath, "sort"), index);
        if (!isPlainRecord(item)) {
          v.add(itemBase, "must be an object");
          return;
        }
        v.checkAllowedKeys(item, itemBase, SORT_KEYS);
        const field = v.readStringField(item, "field", itemBase, {
          required: true,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxKeyLength,
        });
        if (field !== undefined) {
          if (seenSortFields.has(field)) {
            v.add(childPath(itemBase, "field"), `duplicate sort field "${field}"`);
          } else {
            seenSortFields.add(field);
          }
          if (!meta.fields.has(field)) {
            v.add(childPath(itemBase, "field"), `unknown field "${field}"`);
          }
        }
        const directionRaw = v.readStringField(item, "direction", itemBase, {
          required: true,
          nonEmpty: true,
          maxLength: 16,
        });
        let direction: "asc" | "desc" | undefined;
        if (directionRaw !== undefined) {
          if (directionRaw !== "asc" && directionRaw !== "desc") {
            v.add(childPath(itemBase, "direction"), 'must be "asc" or "desc"');
          } else {
            direction = directionRaw;
          }
        }
        if (field !== undefined && direction !== undefined) {
          sort!.push({ field, direction });
        }
      });
    }
  }

  return {
    key: key ?? "",
    name: name ?? "",
    type: type ?? "table",
    ...(columns !== undefined ? { columns } : {}),
    ...(groupBy !== undefined ? { groupBy } : {}),
    ...(dateField !== undefined ? { dateField } : {}),
    ...(filters !== undefined ? { filters } : {}),
    ...(sort !== undefined ? { sort } : {}),
  };
}

function validateWorkflow(
  v: Validator,
  raw: unknown,
  path: string,
  entityMeta: EntityMeta
): AppWorkflow | undefined {
  if (!isPlainRecord(raw)) {
    v.add(path, "must be an object");
    return undefined;
  }
  v.checkAllowedKeys(raw, path, WORKFLOW_KEYS);

  if (hasOwn(raw, "field") && raw.field !== undefined) {
    const field = v.readStringField(raw, "field", path, {
      required: false,
      nonEmpty: true,
      maxLength: APP_SPEC_LIMITS.maxKeyLength,
    });
    if (field !== undefined && field !== "status") {
      v.add(childPath(path, "field"), 'in v1 workflow.field must be "status"');
    }
  }
  const statusMeta = entityMeta.fields.get("status");
  if (!statusMeta) {
    v.add(childPath(path, "field"), 'entity workflow requires a "status" field');
  } else if (statusMeta.type !== "select") {
    v.add(childPath(path, "field"), 'workflow field "status" must have type "select"');
  }

  const stateKeys = new Set<string>();
  const states: AppWorkflowState[] = [];
  if (hasOwn(raw, "states") && raw.states !== undefined) {
    if (!Array.isArray(raw.states)) {
      v.add(childPath(path, "states"), "must be an array");
    } else {
      if (raw.states.length === 0) {
        v.add(childPath(path, "states"), "must contain at least one state");
      }
      raw.states.forEach((item, index) => {
        const itemBase = indexPath(childPath(path, "states"), index);
        if (!isPlainRecord(item)) {
          v.add(itemBase, "must be an object");
          return;
        }
        v.checkAllowedKeys(item, itemBase, STATE_KEYS);
        const key = v.readKeyField(item, "key", itemBase, "snake");
        if (key !== undefined) {
          if (stateKeys.has(key)) {
            v.add(childPath(itemBase, "key"), `duplicate state key "${key}"`);
          } else {
            stateKeys.add(key);
          }
        }
        const label = v.readStringField(item, "label", itemBase, {
          required: true,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxNameLength,
        });
        const categoryRaw = v.readStringField(item, "category", itemBase, {
          required: true,
          nonEmpty: true,
          maxLength: 64,
        });
        let category: AppWorkflowCategory | undefined;
        if (categoryRaw !== undefined) {
          if (!WORKFLOW_CATEGORY_SET.has(categoryRaw)) {
            v.add(
              childPath(itemBase, "category"),
              `unknown workflow category "${categoryRaw}"`
            );
          } else {
            category = categoryRaw as AppWorkflowCategory;
          }
        }
        if (key !== undefined && label !== undefined && category !== undefined) {
          states.push({ key, label, category });
        }
      });
    }
  } else {
    v.add(childPath(path, "states"), "is required");
  }

  const initial = v.readStringField(raw, "initial", path, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxKeyLength,
  });
  if (initial !== undefined && !stateKeys.has(initial)) {
    v.add(childPath(path, "initial"), `unknown initial state "${initial}"`);
  }

  const transitions: AppWorkflowTransition[] = [];
  if (hasOwn(raw, "transitions") && raw.transitions !== undefined) {
    if (!Array.isArray(raw.transitions)) {
      v.add(childPath(path, "transitions"), "must be an array");
    } else {
      const seenTransitions = new Set<string>();
      raw.transitions.forEach((item, index) => {
        const itemBase = indexPath(childPath(path, "transitions"), index);
        if (!isPlainRecord(item)) {
          v.add(itemBase, "must be an object");
          return;
        }
        v.checkAllowedKeys(item, itemBase, TRANSITION_KEYS);
        const from = v.readStringField(item, "from", itemBase, {
          required: true,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxKeyLength,
        });
        if (from !== undefined) {
          if (from !== "*" && !stateKeys.has(from)) {
            v.add(childPath(itemBase, "from"), `unknown state "${from}"`);
          }
          if (!SNAKE_KEY_RE.test(from) && from !== "*") {
            v.add(
              childPath(itemBase, "from"),
              'must be a snake_case state key or "*"'
            );
          }
        }
        const to = v.readStringField(item, "to", itemBase, {
          required: true,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxKeyLength,
        });
        if (to !== undefined) {
          if (!stateKeys.has(to)) {
            v.add(childPath(itemBase, "to"), `unknown state "${to}"`);
          }
        }
        if (from !== undefined && to !== undefined) {
          const pair = `${from}->${to}`;
          if (seenTransitions.has(pair)) {
            v.add(itemBase, `duplicate transition "${pair}"`);
          } else {
            seenTransitions.add(pair);
          }
        }
        let roles: AppRole[] | undefined;
        if (hasOwn(item, "roles") && item.roles !== undefined) {
          const rolesRaw = v.readArrayField(item, "roles", itemBase, {
            required: false,
          });
          if (rolesRaw !== undefined) {
            roles = [];
            const seenRoles = new Set<string>();
            rolesRaw.forEach((role, roleIndex) => {
              const rolePath = indexPath(childPath(itemBase, "roles"), roleIndex);
              if (typeof role !== "string") {
                v.add(rolePath, "must be a role string");
                return;
              }
              if (!ROLE_SET.has(role)) {
                v.add(rolePath, `unknown role "${role}"`);
                return;
              }
              if (seenRoles.has(role)) {
                v.add(rolePath, `duplicate role "${role}"`);
                return;
              }
              seenRoles.add(role);
              roles!.push(role as AppRole);
            });
          }
        }
        if (from !== undefined && to !== undefined) {
          transitions.push({
            from,
            to,
            ...(roles !== undefined ? { roles } : {}),
          });
        }
      });
    }
  } else {
    v.add(childPath(path, "transitions"), "is required");
  }

  return {
    field: "status",
    initial: initial ?? "",
    states,
    transitions,
  };
}

function validatePermissions(
  v: Validator,
  raw: unknown,
  path: string
): AppPermissions | undefined {
  if (!isPlainRecord(raw)) {
    v.add(path, "must be an object");
    return undefined;
  }
  const out: AppPermissions = {};
  for (const role of Object.keys(raw)) {
    const rolePath = childPath(path, role);
    if (!ROLE_SET.has(role)) {
      v.add(rolePath, `unknown role "${role}"`);
      continue;
    }
    const actionsRaw = raw[role];
    if (!Array.isArray(actionsRaw)) {
      v.add(rolePath, "must be an array of permission actions");
      continue;
    }
    const actions: AppPermissionAction[] = [];
    const seen = new Set<string>();
    actionsRaw.forEach((action, index) => {
      const actionPath = indexPath(rolePath, index);
      if (typeof action !== "string") {
        v.add(actionPath, "must be a permission action string");
        return;
      }
      if (!PERMISSION_ACTION_SET.has(action)) {
        v.add(actionPath, `unknown permission action "${action}"`);
        return;
      }
      if (seen.has(action)) {
        v.add(actionPath, `duplicate permission action "${action}"`);
        return;
      }
      seen.add(action);
      actions.push(action as AppPermissionAction);
    });
    out[role as AppRole] = actions;
  }
  return out;
}

function validateEntityBody(
  v: Validator,
  raw: Record<string, unknown>,
  basePath: string,
  meta: EntityMeta
): AppEntity {
  v.checkAllowedKeys(raw, basePath, ENTITY_KEYS);

  const name = v.readStringField(raw, "name", basePath, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxNameLength,
  });
  const pluralName = v.readStringField(raw, "pluralName", basePath, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxNameLength,
  });
  const icon = validateOptionalString(
    v,
    raw,
    "icon",
    basePath,
    APP_SPEC_LIMITS.maxNameLength
  );

  const fields: AppField[] = [];
  const seenFieldKeys = new Set<string>();
  if (hasOwn(raw, "fields") && raw.fields !== undefined) {
    if (!Array.isArray(raw.fields)) {
      v.add(childPath(basePath, "fields"), "must be an array");
    } else {
      if (raw.fields.length > APP_SPEC_LIMITS.maxFieldsPerEntity) {
        v.add(
          childPath(basePath, "fields"),
          `must contain at most ${APP_SPEC_LIMITS.maxFieldsPerEntity} items`
        );
      }
      raw.fields.forEach((rawField, index) => {
        const fieldBase = indexPath(childPath(basePath, "fields"), index);
        if (!isPlainRecord(rawField)) {
          v.add(fieldBase, "must be an object");
          return;
        }
        v.checkAllowedKeys(rawField, fieldBase, FIELD_KEYS);
        const key = v.readKeyField(rawField, "key", fieldBase, "snake");
        const fieldMeta: FieldMeta = {};
        if (key !== undefined) {
          if (seenFieldKeys.has(key)) {
            v.add(childPath(fieldBase, "key"), `duplicate field key "${key}"`);
          } else {
            seenFieldKeys.add(key);
            meta.fields.set(key, fieldMeta);
          }
        }
        const label = v.readStringField(rawField, "label", fieldBase, {
          required: true,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxNameLength,
        });
        const typeRaw = v.readStringField(rawField, "type", fieldBase, {
          required: true,
          nonEmpty: true,
          maxLength: 32,
        });
        let type: AppFieldType | undefined;
        if (typeRaw !== undefined) {
          if (!FIELD_TYPE_SET.has(typeRaw)) {
            v.add(childPath(fieldBase, "type"), `unknown field type "${typeRaw}"`);
          } else {
            type = typeRaw as AppFieldType;
            fieldMeta.type = type;
          }
        }

        let required: boolean | undefined;
        if (hasOwn(rawField, "required") && rawField.required !== undefined) {
          if (typeof rawField.required !== "boolean") {
            v.add(childPath(fieldBase, "required"), "must be a boolean");
          } else {
            required = rawField.required;
          }
        }

        let options: string[] | undefined;
        if (hasOwn(rawField, "options") && rawField.options !== undefined) {
          if (type === "select" || type === "multi_select") {
            if (!Array.isArray(rawField.options)) {
              v.add(childPath(fieldBase, "options"), "must be an array of strings");
            } else {
              const arr = rawField.options;
              if (arr.length === 0) {
                v.add(
                  childPath(fieldBase, "options"),
                  "must contain at least one option for select fields"
                );
              }
              if (arr.length > APP_SPEC_LIMITS.maxOptionsPerField) {
                v.add(
                  childPath(fieldBase, "options"),
                  `must contain at most ${APP_SPEC_LIMITS.maxOptionsPerField} options`
                );
              }
              options = [];
              const seenOptions = new Set<string>();
              arr.forEach((option, optionIndex) => {
                const optionPath = indexPath(
                  childPath(fieldBase, "options"),
                  optionIndex
                );
                if (typeof option !== "string" || option.trim().length === 0) {
                  v.add(optionPath, "must be a non-empty string option");
                  return;
                }
                if (seenOptions.has(option)) {
                  v.add(optionPath, `duplicate option "${option}"`);
                  return;
                }
                seenOptions.add(option);
                options!.push(option);
              });
              fieldMeta.options = options;
            }
          } else {
            v.add(
              childPath(fieldBase, "options"),
              "options is only allowed for select and multi_select fields"
            );
          }
        } else if (type === "select" || type === "multi_select") {
          v.add(
            childPath(fieldBase, "options"),
            "is required for select and multi_select fields"
          );
        }

        let relation: AppRelation | undefined;
        if (hasOwn(rawField, "relation") && rawField.relation !== undefined) {
          if (type === "relation") {
            const relationRaw = rawField.relation;
            if (!isPlainRecord(relationRaw)) {
              v.add(childPath(fieldBase, "relation"), "must be an object");
            } else {
              v.checkAllowedKeys(
                relationRaw,
                childPath(fieldBase, "relation"),
                RELATION_KEYS
              );
              const targetEntity = v.readStringField(
                relationRaw,
                "entity",
                childPath(fieldBase, "relation"),
                {
                  required: true,
                  nonEmpty: true,
                  maxLength: APP_SPEC_LIMITS.maxKeyLength,
                }
              );
              if (targetEntity !== undefined) {
                fieldMeta.relationTarget = targetEntity;
              }
              let multiple: boolean | undefined;
              if (
                hasOwn(relationRaw, "multiple") &&
                relationRaw.multiple !== undefined
              ) {
                if (typeof relationRaw.multiple !== "boolean") {
                  v.add(
                    childPath(
                      childPath(fieldBase, "relation"),
                      "multiple"
                    ),
                    "must be a boolean"
                  );
                } else {
                  multiple = relationRaw.multiple;
                  fieldMeta.relationMultiple = multiple;
                }
              }
              if (targetEntity !== undefined) {
                relation = {
                  entity: targetEntity,
                  ...(multiple !== undefined ? { multiple } : {}),
                };
              }
            }
          } else {
            v.add(
              childPath(fieldBase, "relation"),
              "relation is only allowed for relation fields"
            );
          }
        } else if (type === "relation") {
          v.add(
            childPath(fieldBase, "relation"),
            "is required for relation fields"
          );
        }

        let defaultValue: JsonValue | undefined;
        if (hasOwn(rawField, "default") && rawField.default !== undefined) {
          const defaultPath = childPath(fieldBase, "default");
          v.validateJsonValue(rawField.default, defaultPath);
          validateDefaultCompatibility(v, rawField.default, defaultPath, fieldMeta);
          defaultValue = cloneJsonValue(rawField.default as JsonValue);
        }

        let constraints: AppFieldConstraints | undefined;
        if (hasOwn(rawField, "constraints") && rawField.constraints !== undefined) {
          constraints = validateConstraints(
            v,
            rawField.constraints,
            childPath(fieldBase, "constraints")
          );
        }

        fields.push({
          key: key ?? "",
          label: label ?? "",
          type: type ?? "text",
          ...(required !== undefined ? { required } : {}),
          ...(options !== undefined ? { options } : {}),
          ...(relation !== undefined ? { relation } : {}),
          ...(defaultValue !== undefined ? { default: defaultValue } : {}),
          ...(constraints !== undefined ? { constraints } : {}),
        });
      });
    }
  } else {
    v.add(childPath(basePath, "fields"), "is required");
  }

  const titleField = v.readStringField(raw, "titleField", basePath, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxKeyLength,
  });
  if (titleField !== undefined && !meta.fields.has(titleField)) {
    v.add(
      childPath(basePath, "titleField"),
      `titleField "${titleField}" must reference a field of this entity`
    );
  }

  let workflow: AppWorkflow | undefined;
  if (hasOwn(raw, "workflow") && raw.workflow !== undefined) {
    workflow = validateWorkflow(
      v,
      raw.workflow,
      childPath(basePath, "workflow"),
      meta
    );
  }

  const views: AppView[] = [];
  if (hasOwn(raw, "views") && raw.views !== undefined) {
    if (!Array.isArray(raw.views)) {
      v.add(childPath(basePath, "views"), "must be an array");
    } else {
      if (raw.views.length > APP_SPEC_LIMITS.maxViewsPerEntity) {
        v.add(
          childPath(basePath, "views"),
          `must contain at most ${APP_SPEC_LIMITS.maxViewsPerEntity} items`
        );
      }
      const seenViewKeys = new Set<string>();
      raw.views.forEach((rawView, index) => {
        const view = validateView(
          v,
          rawView,
          indexPath(childPath(basePath, "views"), index),
          meta,
          seenViewKeys
        );
        if (view !== undefined) views.push(view);
      });
    }
  } else {
    v.add(childPath(basePath, "views"), "is required");
  }

  let permissions: AppPermissions | undefined;
  if (hasOwn(raw, "permissions") && raw.permissions !== undefined) {
    permissions = validatePermissions(
      v,
      raw.permissions,
      childPath(basePath, "permissions")
    );
  }

  return {
    key: meta.key ?? "",
    name: name ?? "",
    pluralName: pluralName ?? "",
    ...(icon !== undefined ? { icon } : {}),
    titleField: titleField ?? "",
    fields,
    ...(workflow !== undefined ? { workflow } : {}),
    views,
    ...(permissions !== undefined ? { permissions } : {}),
  };
}

function validateCondition(
  v: Validator,
  raw: unknown,
  path: string,
  meta: EntityMeta,
  depth = 0
): AppCondition | undefined {
  if (depth > 64) {
    v.add(path, "condition nesting exceeds maximum depth of 64");
    return undefined;
  }
  if (!isPlainRecord(raw)) {
    v.add(path, "must be a condition object");
    return undefined;
  }
  const hasAll = hasOwn(raw, "all");
  const hasAny = hasOwn(raw, "any");
  const hasNot = hasOwn(raw, "not");

  if (hasAll || hasAny || hasNot) {
    if (hasAll) {
      v.checkAllowedKeys(raw, path, new Set(["all"]));
      const arr = raw.all;
      if (!Array.isArray(arr)) {
        v.add(childPath(path, "all"), "must be an array of conditions");
        return { all: [] };
      }
      const out: AppCondition[] = [];
      arr.forEach((item, index) => {
        const condition = validateCondition(
          v,
          item,
          indexPath(childPath(path, "all"), index),
          meta,
          depth + 1
        );
        if (condition !== undefined) out.push(condition);
      });
      return { all: out };
    }
    if (hasAny) {
      v.checkAllowedKeys(raw, path, new Set(["any"]));
      const arr = raw.any;
      if (!Array.isArray(arr)) {
        v.add(childPath(path, "any"), "must be an array of conditions");
        return { any: [] };
      }
      const out: AppCondition[] = [];
      arr.forEach((item, index) => {
        const condition = validateCondition(
          v,
          item,
          indexPath(childPath(path, "any"), index),
          meta,
          depth + 1
        );
        if (condition !== undefined) out.push(condition);
      });
      return { any: out };
    }
    v.checkAllowedKeys(raw, path, new Set(["not"]));
    const nested = validateCondition(
      v,
      raw.not,
      childPath(path, "not"),
      meta,
      depth + 1
    );
    return nested === undefined ? { not: { field: "", op: "eq" } } : { not: nested };
  }

  v.checkAllowedKeys(raw, path, LEAF_CONDITION_KEYS);
  const field = v.readStringField(raw, "field", path, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxKeyLength,
  });
  if (field !== undefined && !meta.fields.has(field)) {
    v.add(childPath(path, "field"), `unknown field "${field}"`);
  }
  const opRaw = v.readStringField(raw, "op", path, {
    required: true,
    nonEmpty: true,
    maxLength: 32,
  });
  let op: AppConditionOp | undefined;
  if (opRaw !== undefined) {
    if (!CONDITION_OP_SET.has(opRaw)) {
      v.add(childPath(path, "op"), `unknown condition op "${opRaw}"`);
    } else {
      op = opRaw as AppConditionOp;
    }
  }
  const hasValue = hasOwn(raw, "value") && raw.value !== undefined;
  if (hasValue) {
    v.validateJsonValue(raw.value, childPath(path, "value"));
  }
  let otherField: string | undefined;
  const hasOtherField = hasOwn(raw, "otherField") && raw.otherField !== undefined;
  if (hasOtherField) {
    otherField = v.readStringField(raw, "otherField", path, {
      required: false,
      nonEmpty: true,
      maxLength: APP_SPEC_LIMITS.maxKeyLength,
    });
    if (otherField !== undefined && !meta.fields.has(otherField)) {
      v.add(childPath(path, "otherField"), `unknown field "${otherField}"`);
    }
  }

  if (op !== undefined) {
    if (NO_VALUE_OPS.has(op)) {
      if (hasValue) {
        v.add(childPath(path, "value"), `value is not allowed for condition op "${op}"`);
      }
      if (hasOtherField) {
        v.add(
          childPath(path, "otherField"),
          `otherField is not allowed for condition op "${op}"`
        );
      }
    } else if (op === "in" || op === "not_in") {
      if (!hasValue) {
        v.add(childPath(path, "value"), `value is required for condition op "${op}"`);
      } else if (!Array.isArray(raw.value)) {
        v.add(childPath(path, "value"), `value must be an array for condition op "${op}"`);
      }
      if (hasOtherField) {
        v.add(
          childPath(path, "otherField"),
          `otherField is not allowed for condition op "${op}"`
        );
      }
    } else if (COMPARISON_WITH_OTHER_OPS.has(op)) {
      if (!hasValue && !hasOtherField) {
        v.add(path, "condition requires value or otherField");
      }
      if (hasValue && hasOtherField) {
        v.add(path, "condition must provide either value or otherField, not both");
      }
    } else if (REQUIRES_ONE_VALUE_OPS.has(op)) {
      // contains
      if (!hasValue) {
        v.add(childPath(path, "value"), `value is required for condition op "${op}"`);
      }
      if (hasOtherField) {
        v.add(
          childPath(path, "otherField"),
          `otherField is not allowed for condition op "${op}"`
        );
      }
    }
  }

  return {
    field: field ?? "",
    op: op ?? "eq",
    ...(hasValue ? { value: cloneJsonValue(raw.value as JsonValue) } : {}),
    ...(otherField !== undefined ? { otherField } : {}),
  };
}

function validateGuard(
  v: Validator,
  raw: unknown,
  path: string,
  ctx: ValidationContext,
  meta: EntityMeta
): AppGuard | undefined {
  if (!isPlainRecord(raw)) {
    v.add(path, "must be an object");
    return undefined;
  }
  const type = v.readStringField(raw, "type", path, {
    required: true,
    nonEmpty: true,
    maxLength: 64,
  });
  if (type === undefined) return undefined;

  switch (type) {
    case "requiredWhen": {
      v.checkAllowedKeys(
        raw,
        path,
        new Set(["type", "fields", "when", "message"])
      );
      const fields = validateFieldKeys(v, raw, "fields", path, meta);
      let when: AppCondition | undefined;
      if (hasOwn(raw, "when") && raw.when !== undefined) {
        when = validateCondition(v, raw.when, childPath(path, "when"), meta);
      }
      const message = validateOptionalMessage(v, raw, "message", path);
      return {
        type: "requiredWhen",
        fields: fields ?? [],
        ...(when !== undefined ? { when } : {}),
        ...(message !== undefined ? { message } : {}),
      };
    }
    case "unique": {
      v.checkAllowedKeys(
        raw,
        path,
        new Set(["type", "fields", "scopeFields", "message"])
      );
      const fields = validateFieldKeys(v, raw, "fields", path, meta);
      let scopeFields: string[] | undefined;
      if (hasOwn(raw, "scopeFields") && raw.scopeFields !== undefined) {
        scopeFields = validateFieldKeys(v, raw, "scopeFields", path, meta, {
          required: false,
          nonEmpty: false,
        });
      }
      const message = validateOptionalMessage(v, raw, "message", path);
      return {
        type: "unique",
        fields: fields ?? [],
        ...(scopeFields !== undefined ? { scopeFields } : {}),
        ...(message !== undefined ? { message } : {}),
      };
    }
    case "relationRequired": {
      v.checkAllowedKeys(raw, path, new Set(["type", "field", "message"]));
      const field = v.readStringField(raw, "field", path, {
        required: true,
        nonEmpty: true,
        maxLength: APP_SPEC_LIMITS.maxKeyLength,
      });
      if (field !== undefined) {
        const fieldMeta = meta.fields.get(field);
        if (!fieldMeta) {
          v.add(childPath(path, "field"), `unknown field "${field}"`);
        } else if (fieldMeta.type !== "relation") {
          v.add(
            childPath(path, "field"),
            `field "${field}" must be a relation field`
          );
        }
      }
      const message = validateOptionalMessage(v, raw, "message", path);
      return {
        type: "relationRequired",
        field: field ?? "",
        ...(message !== undefined ? { message } : {}),
      };
    }
    case "noTimeOverlap": {
      v.checkAllowedKeys(
        raw,
        path,
        new Set(["type", "startField", "endField", "resourceFields", "message"])
      );
      const checkTimeField = (key: "startField" | "endField"): string | undefined => {
        const value = v.readStringField(raw, key, path, {
          required: true,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxKeyLength,
        });
        if (value !== undefined) {
          const fieldMeta = meta.fields.get(value);
          if (!fieldMeta) {
            v.add(childPath(path, key), `unknown field "${value}"`);
          } else if (
            fieldMeta.type !== "date" &&
            fieldMeta.type !== "datetime"
          ) {
            v.add(
              childPath(path, key),
              `field "${value}" must have type date or datetime`
            );
          }
        }
        return value;
      };
      const startField = checkTimeField("startField");
      const endField = checkTimeField("endField");
      if (
        startField !== undefined &&
        endField !== undefined &&
        startField === endField
      ) {
        v.add(path, "startField and endField must be different fields");
      }
      let resourceFields: string[] | undefined;
      if (hasOwn(raw, "resourceFields") && raw.resourceFields !== undefined) {
        resourceFields = validateFieldKeys(
          v,
          raw,
          "resourceFields",
          path,
          meta,
          { required: false, nonEmpty: false }
        );
      }
      const message = validateOptionalMessage(v, raw, "message", path);
      return {
        type: "noTimeOverlap",
        startField: startField ?? "",
        endField: endField ?? "",
        ...(resourceFields !== undefined ? { resourceFields } : {}),
        ...(message !== undefined ? { message } : {}),
      };
    }
    case "condition": {
      v.checkAllowedKeys(raw, path, new Set(["type", "when", "message"]));
      let when: AppCondition | undefined;
      if (!hasOwn(raw, "when") || raw.when === undefined) {
        v.add(childPath(path, "when"), "is required");
      } else {
        when = validateCondition(v, raw.when, childPath(path, "when"), meta);
      }
      const message = v.readStringField(raw, "message", path, {
        required: true,
        nonEmpty: true,
        maxLength: APP_SPEC_LIMITS.maxMessageLength,
      });
      return {
        type: "condition",
        when: when ?? { field: "", op: "eq" },
        message: message ?? "",
      };
    }
    default:
      // Guard type wasn't recognized; variants above already narrowed type.
      v.add(
        childPath(path, "type"),
        `unknown guard type "${String(type)}"`
      );
      void ctx;
      return undefined;
  }
}

function validateEffect(
  v: Validator,
  raw: unknown,
  path: string,
  ctx: ValidationContext,
  meta: EntityMeta
): AppEffect | undefined {
  if (!isPlainRecord(raw)) {
    v.add(path, "must be an object");
    return undefined;
  }
  const type = v.readStringField(raw, "type", path, {
    required: true,
    nonEmpty: true,
    maxLength: 64,
  });
  if (type === undefined) return undefined;

  switch (type) {
    case "setField": {
      v.checkAllowedKeys(
        raw,
        path,
        new Set(["type", "field", "value", "fromField"])
      );
      const field = v.readStringField(raw, "field", path, {
        required: true,
        nonEmpty: true,
        maxLength: APP_SPEC_LIMITS.maxKeyLength,
      });
      if (field !== undefined && !meta.fields.has(field)) {
        v.add(childPath(path, "field"), `unknown field "${field}"`);
      }
      const hasValue = hasOwn(raw, "value") && raw.value !== undefined;
      const hasFromField =
        hasOwn(raw, "fromField") && raw.fromField !== undefined;
      let fromField: string | undefined;
      if (hasValue) {
        v.validateJsonValue(raw.value, childPath(path, "value"));
      }
      if (hasFromField) {
        fromField = v.readStringField(raw, "fromField", path, {
          required: false,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxKeyLength,
        });
        if (fromField !== undefined && !meta.fields.has(fromField)) {
          v.add(childPath(path, "fromField"), `unknown field "${fromField}"`);
        }
      }
      if (!hasValue && !hasFromField) {
        v.add(path, "setField requires value or fromField");
      }
      if (hasValue && hasFromField) {
        v.add(path, "setField must provide either value or fromField, not both");
      }
      return {
        type: "setField",
        field: field ?? "",
        ...(hasValue ? { value: cloneJsonValue(raw.value as JsonValue) } : {}),
        ...(fromField !== undefined ? { fromField } : {}),
      };
    }
    case "addToField": {
      v.checkAllowedKeys(
        raw,
        path,
        new Set(["type", "field", "delta", "deltaFromField"])
      );
      const field = v.readStringField(raw, "field", path, {
        required: true,
        nonEmpty: true,
        maxLength: APP_SPEC_LIMITS.maxKeyLength,
      });
      if (field !== undefined) {
        const fieldMeta = meta.fields.get(field);
        if (!fieldMeta) {
          v.add(childPath(path, "field"), `unknown field "${field}"`);
        } else if (
          fieldMeta.type !== "number" &&
          fieldMeta.type !== "currency"
        ) {
          v.add(
            childPath(path, "field"),
            `field "${field}" must have type number or currency`
          );
        }
      }
      const hasDelta = hasOwn(raw, "delta") && raw.delta !== undefined;
      const hasDeltaFrom =
        hasOwn(raw, "deltaFromField") && raw.deltaFromField !== undefined;
      let delta: number | undefined;
      if (hasDelta) {
        if (typeof raw.delta !== "number" || !Number.isFinite(raw.delta)) {
          v.add(childPath(path, "delta"), "must be a finite number");
        } else {
          delta = raw.delta;
        }
      }
      let deltaFromField: string | undefined;
      if (hasDeltaFrom) {
        deltaFromField = v.readStringField(raw, "deltaFromField", path, {
          required: false,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxKeyLength,
        });
        if (deltaFromField !== undefined) {
          const fromMeta = meta.fields.get(deltaFromField);
          if (!fromMeta) {
            v.add(
              childPath(path, "deltaFromField"),
              `unknown field "${deltaFromField}"`
            );
          } else if (
            fromMeta.type !== "number" &&
            fromMeta.type !== "currency"
          ) {
            v.add(
              childPath(path, "deltaFromField"),
              `field "${deltaFromField}" must have type number or currency`
            );
          }
        }
      }
      if (!hasDelta && !hasDeltaFrom) {
        v.add(path, "addToField requires delta or deltaFromField");
      }
      if (hasDelta && hasDeltaFrom) {
        v.add(path, "addToField must provide either delta or deltaFromField, not both");
      }
      return {
        type: "addToField",
        field: field ?? "",
        ...(delta !== undefined ? { delta } : {}),
        ...(deltaFromField !== undefined ? { deltaFromField } : {}),
      };
    }
    case "createRecord": {
      v.checkAllowedKeys(raw, path, new Set(["type", "entity", "data"]));
      const entity = v.readStringField(raw, "entity", path, {
        required: true,
        nonEmpty: true,
        maxLength: APP_SPEC_LIMITS.maxKeyLength,
      });
      let targetMeta: EntityMeta | undefined;
      if (entity !== undefined) {
        targetMeta = ctx.entityByKey.get(entity);
        if (!targetMeta) {
          v.add(childPath(path, "entity"), `unknown entity "${entity}"`);
        }
      }
      const data: Record<string, JsonValue | { fromField: string }> = {};
      if (!hasOwn(raw, "data") || raw.data === undefined) {
        v.add(childPath(path, "data"), "is required");
      } else if (!isPlainRecord(raw.data)) {
        v.add(childPath(path, "data"), "must be an object mapping fields to values");
      } else {
        const dataPath = childPath(path, "data");
        for (const key of Object.keys(raw.data)) {
          const keyPath = childPath(dataPath, key);
          if (UNSAFE_KEYS.has(key)) {
            v.add(keyPath, `key "${key}" is not allowed`);
            continue;
          }
          if (targetMeta && !targetMeta.fields.has(key)) {
            v.add(keyPath, `unknown field "${key}" on entity "${entity}"`);
          }
          const value = raw.data[key];
          if (isPlainRecord(value) && hasOwn(value, "fromField")) {
            v.checkAllowedKeys(value, keyPath, new Set(["fromField"]));
            const fromField = v.readStringField(value, "fromField", keyPath, {
              required: true,
              nonEmpty: true,
              maxLength: APP_SPEC_LIMITS.maxKeyLength,
            });
            if (fromField !== undefined && !meta.fields.has(fromField)) {
              v.add(
                childPath(keyPath, "fromField"),
                `unknown field "${fromField}"`
              );
            }
            data[key] = { fromField: fromField ?? "" };
          } else {
            v.validateJsonValue(value, keyPath);
            if (
              value !== undefined &&
              (value === null ||
                typeof value === "string" ||
                typeof value === "number" ||
                typeof value === "boolean" ||
                Array.isArray(value) ||
                isPlainRecord(value))
            ) {
              data[key] = cloneJsonValue(value as JsonValue);
            }
          }
        }
      }
      return {
        type: "createRecord",
        entity: entity ?? "",
        data,
      };
    }
    case "updateRelated": {
      v.checkAllowedKeys(
        raw,
        path,
        new Set(["type", "field", "targetField", "delta", "setValue"])
      );
      const field = v.readStringField(raw, "field", path, {
        required: true,
        nonEmpty: true,
        maxLength: APP_SPEC_LIMITS.maxKeyLength,
      });
      let targetEntity: EntityMeta | undefined;
      if (field !== undefined) {
        const fieldMeta = meta.fields.get(field);
        if (!fieldMeta) {
          v.add(childPath(path, "field"), `unknown field "${field}"`);
        } else if (fieldMeta.type !== "relation") {
          v.add(
            childPath(path, "field"),
            `field "${field}" must be a relation field`
          );
        } else if (fieldMeta.relationTarget !== undefined) {
          targetEntity = ctx.entityByKey.get(fieldMeta.relationTarget);
        }
      }
      const targetField = v.readStringField(raw, "targetField", path, {
        required: true,
        nonEmpty: true,
        maxLength: APP_SPEC_LIMITS.maxKeyLength,
      });
      let targetFieldMeta: FieldMeta | undefined;
      if (targetField !== undefined && targetEntity) {
        targetFieldMeta = targetEntity.fields.get(targetField);
        if (!targetFieldMeta) {
          v.add(
            childPath(path, "targetField"),
            `unknown field "${targetField}" on related entity`
          );
        }
      }
      const hasDelta = hasOwn(raw, "delta") && raw.delta !== undefined;
      const hasSetValue = hasOwn(raw, "setValue") && raw.setValue !== undefined;
      let delta: number | undefined;
      if (hasDelta) {
        if (typeof raw.delta !== "number" || !Number.isFinite(raw.delta)) {
          v.add(childPath(path, "delta"), "must be a finite number");
        } else {
          delta = raw.delta;
          if (
            targetFieldMeta &&
            targetFieldMeta.type !== "number" &&
            targetFieldMeta.type !== "currency"
          ) {
            v.add(
              childPath(path, "delta"),
              `targetField "${targetField}" must have type number or currency`
            );
          }
        }
      }
      if (hasSetValue) {
        v.validateJsonValue(raw.setValue, childPath(path, "setValue"));
      }
      if (!hasDelta && !hasSetValue) {
        v.add(path, "updateRelated requires delta or setValue");
      }
      if (hasDelta && hasSetValue) {
        v.add(path, "updateRelated must provide either delta or setValue, not both");
      }
      return {
        type: "updateRelated",
        field: field ?? "",
        targetField: targetField ?? "",
        ...(delta !== undefined ? { delta } : {}),
        ...(hasSetValue ? { setValue: cloneJsonValue(raw.setValue as JsonValue) } : {}),
      };
    }
    case "reject": {
      v.checkAllowedKeys(raw, path, new Set(["type", "message"]));
      const message = v.readStringField(raw, "message", path, {
        required: true,
        nonEmpty: true,
        maxLength: APP_SPEC_LIMITS.maxMessageLength,
      });
      return { type: "reject", message: message ?? "" };
    }
    default:
      v.add(childPath(path, "type"), `unknown effect type "${String(type)}"`);
      return undefined;
  }
}

function validateRule(
  v: Validator,
  raw: unknown,
  basePath: string,
  ctx: ValidationContext,
  seenRuleKeys: Set<string>
): AppRule | undefined {
  if (!isPlainRecord(raw)) {
    v.add(basePath, "must be an object");
    return undefined;
  }
  v.checkAllowedKeys(raw, basePath, RULE_KEYS);
  const key = v.readKeyField(raw, "key", basePath, "general");
  if (key !== undefined) {
    if (seenRuleKeys.has(key)) {
      v.add(childPath(basePath, "key"), `duplicate rule key "${key}"`);
    } else {
      seenRuleKeys.add(key);
    }
  }
  const name = validateOptionalString(
    v,
    raw,
    "name",
    basePath,
    APP_SPEC_LIMITS.maxNameLength
  );

  let triggerEntity = "";
  let triggerEvent: AppRuleEvent | undefined;
  let triggerOut: AppRuleTrigger = { entity: "", event: "create" };
  if (!hasOwn(raw, "trigger") || raw.trigger === undefined) {
    v.add(childPath(basePath, "trigger"), "is required");
  } else if (!isPlainRecord(raw.trigger)) {
    v.add(childPath(basePath, "trigger"), "must be an object");
  } else {
    const triggerPath = childPath(basePath, "trigger");
    v.checkAllowedKeys(raw.trigger, triggerPath, TRIGGER_KEYS);
    const entity = v.readStringField(raw.trigger, "entity", triggerPath, {
      required: true,
      nonEmpty: true,
      maxLength: APP_SPEC_LIMITS.maxKeyLength,
    });
    if (entity !== undefined) {
      triggerEntity = entity;
      if (!ctx.entityByKey.has(entity)) {
        v.add(childPath(triggerPath, "entity"), `unknown entity "${entity}"`);
      }
    }
    const eventRaw = v.readStringField(raw.trigger, "event", triggerPath, {
      required: true,
      nonEmpty: true,
      maxLength: 32,
    });
    if (eventRaw !== undefined) {
      if (!RULE_EVENT_SET.has(eventRaw)) {
        v.add(
          childPath(triggerPath, "event"),
          `unknown rule event "${eventRaw}"`
        );
      } else {
        triggerEvent = eventRaw as AppRuleEvent;
      }
    }
    triggerOut = {
      entity: entity ?? "",
      event: triggerEvent ?? "create",
    };
  }

  const meta = ctx.entityByKey.get(triggerEntity) ?? emptyEntityMeta();

  let guards: AppGuard[] | undefined;
  if (hasOwn(raw, "guards") && raw.guards !== undefined) {
    if (!Array.isArray(raw.guards)) {
      v.add(childPath(basePath, "guards"), "must be an array");
    } else {
      guards = [];
      raw.guards.forEach((guardRaw, index) => {
        const guard = validateGuard(
          v,
          guardRaw,
          indexPath(childPath(basePath, "guards"), index),
          ctx,
          meta
        );
        if (guard !== undefined) guards!.push(guard);
      });
    }
  }

  let conditions: AppCondition | undefined;
  if (hasOwn(raw, "conditions") && raw.conditions !== undefined) {
    conditions = validateCondition(
      v,
      raw.conditions,
      childPath(basePath, "conditions"),
      meta
    );
  }

  let effects: AppEffect[] | undefined;
  if (hasOwn(raw, "effects") && raw.effects !== undefined) {
    if (!Array.isArray(raw.effects)) {
      v.add(childPath(basePath, "effects"), "must be an array");
    } else {
      effects = [];
      raw.effects.forEach((effectRaw, index) => {
        const effect = validateEffect(
          v,
          effectRaw,
          indexPath(childPath(basePath, "effects"), index),
          ctx,
          meta
        );
        if (effect !== undefined) effects!.push(effect);
      });
    }
  }

  if (key === undefined) return undefined;
  return {
    key,
    ...(name !== undefined ? { name } : {}),
    trigger: triggerOut,
    ...(guards !== undefined ? { guards } : {}),
    ...(conditions !== undefined ? { conditions } : {}),
    ...(effects !== undefined ? { effects } : {}),
  };
}

function validateDashboard(
  v: Validator,
  raw: unknown,
  basePath: string,
  ctx: ValidationContext,
  seenDashboardKeys: Set<string>
): AppDashboard | undefined {
  if (!isPlainRecord(raw)) {
    v.add(basePath, "must be an object");
    return undefined;
  }
  v.checkAllowedKeys(raw, basePath, DASHBOARD_KEYS);
  const key = v.readKeyField(raw, "key", basePath, "general");
  if (key !== undefined) {
    if (seenDashboardKeys.has(key)) {
      v.add(childPath(basePath, "key"), `duplicate dashboard key "${key}"`);
    } else {
      seenDashboardKeys.add(key);
    }
  }
  const name = v.readStringField(raw, "name", basePath, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxNameLength,
  });

  const cards: AppDashboardCard[] = [];
  if (hasOwn(raw, "cards") && raw.cards !== undefined) {
    if (!Array.isArray(raw.cards)) {
      v.add(childPath(basePath, "cards"), "must be an array");
    } else {
      if (raw.cards.length > APP_SPEC_LIMITS.maxCardsPerDashboard) {
        v.add(
          childPath(basePath, "cards"),
          `must contain at most ${APP_SPEC_LIMITS.maxCardsPerDashboard} cards`
        );
      }
      const seenCardKeys = new Set<string>();
      raw.cards.forEach((rawCard, index) => {
        const cardBase = indexPath(childPath(basePath, "cards"), index);
        if (!isPlainRecord(rawCard)) {
          v.add(cardBase, "must be an object");
          return;
        }
        v.checkAllowedKeys(rawCard, cardBase, CARD_KEYS);
        const cardKey = v.readKeyField(rawCard, "key", cardBase, "general");
        if (cardKey !== undefined) {
          if (seenCardKeys.has(cardKey)) {
            v.add(childPath(cardBase, "key"), `duplicate card key "${cardKey}"`);
          } else {
            seenCardKeys.add(cardKey);
          }
        }
        const title = v.readStringField(rawCard, "title", cardBase, {
          required: true,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxNameLength,
        });
        const cardTypeRaw = v.readStringField(rawCard, "type", cardBase, {
          required: true,
          nonEmpty: true,
          maxLength: 32,
        });
        let cardType: AppCardType | undefined;
        if (cardTypeRaw !== undefined) {
          if (!CARD_TYPE_SET.has(cardTypeRaw)) {
            v.add(
              childPath(cardBase, "type"),
              `unknown card type "${cardTypeRaw}"`
            );
          } else {
            cardType = cardTypeRaw as AppCardType;
          }
        }
        const entity = v.readStringField(rawCard, "entity", cardBase, {
          required: true,
          nonEmpty: true,
          maxLength: APP_SPEC_LIMITS.maxKeyLength,
        });
        let entityMeta: EntityMeta | undefined;
        if (entity !== undefined) {
          entityMeta = ctx.entityByKey.get(entity);
          if (!entityMeta) {
            v.add(childPath(cardBase, "entity"), `unknown entity "${entity}"`);
          }
        }
        let aggregate: AppAggregate | undefined;
        if (hasOwn(rawCard, "aggregate") && rawCard.aggregate !== undefined) {
          const aggRaw = v.readStringField(rawCard, "aggregate", cardBase, {
            required: false,
            nonEmpty: true,
            maxLength: 32,
          });
          if (aggRaw !== undefined) {
            if (!AGGREGATE_SET.has(aggRaw)) {
              v.add(
                childPath(cardBase, "aggregate"),
                `unknown aggregate "${aggRaw}"`
              );
            } else {
              aggregate = aggRaw as AppAggregate;
            }
          }
        }
        let field: string | undefined;
        let fieldMeta: FieldMeta | undefined;
        if (hasOwn(rawCard, "field") && rawCard.field !== undefined) {
          field = v.readStringField(rawCard, "field", cardBase, {
            required: false,
            nonEmpty: true,
            maxLength: APP_SPEC_LIMITS.maxKeyLength,
          });
          if (field !== undefined && entityMeta) {
            fieldMeta = entityMeta.fields.get(field);
            if (!fieldMeta) {
              v.add(childPath(cardBase, "field"), `unknown field "${field}"`);
            }
          }
        }
        if (aggregate === "sum" || aggregate === "avg") {
          if (field === undefined) {
            v.add(
              childPath(cardBase, "field"),
              `field is required when aggregate is "${aggregate}"`
            );
          } else if (
            fieldMeta &&
            fieldMeta.type !== "number" &&
            fieldMeta.type !== "currency"
          ) {
            v.add(
              childPath(cardBase, "field"),
              `field "${field}" must have type number or currency for aggregate "${aggregate}"`
            );
          }
        }
        let filter: AppCondition | undefined;
        if (hasOwn(rawCard, "filter") && rawCard.filter !== undefined) {
          filter = validateCondition(
            v,
            rawCard.filter,
            childPath(cardBase, "filter"),
            entityMeta ?? emptyEntityMeta()
          );
        }
        let limit: number | undefined;
        if (hasOwn(rawCard, "limit") && rawCard.limit !== undefined) {
          if (
            typeof rawCard.limit !== "number" ||
            !Number.isInteger(rawCard.limit) ||
            rawCard.limit < 1
          ) {
            v.add(childPath(cardBase, "limit"), "must be a positive integer");
          } else {
            limit = rawCard.limit;
          }
        }
        let view: string | undefined;
        if (hasOwn(rawCard, "view") && rawCard.view !== undefined) {
          view = v.readStringField(rawCard, "view", cardBase, {
            required: false,
            nonEmpty: true,
            maxLength: APP_SPEC_LIMITS.maxKeyLength,
          });
          if (view !== undefined && entityMeta && !entityMeta.viewKeys.has(view)) {
            v.add(
              childPath(cardBase, "view"),
              `unknown view "${view}" for entity "${entity}"`
            );
          }
        }
        cards.push({
          key: cardKey ?? "",
          title: title ?? "",
          type: cardType ?? "metric",
          entity: entity ?? "",
          ...(aggregate !== undefined ? { aggregate } : {}),
          ...(field !== undefined ? { field } : {}),
          ...(filter !== undefined ? { filter } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(view !== undefined ? { view } : {}),
        });
      });
    }
  } else {
    v.add(childPath(basePath, "cards"), "is required");
  }

  if (key === undefined) return undefined;
  return { key, name: name ?? "", cards };
}

function validateNavigationItem(
  v: Validator,
  raw: unknown,
  basePath: string,
  ctx: ValidationContext
): AppNavigationItem | undefined {
  if (!isPlainRecord(raw)) {
    v.add(basePath, "must be an object");
    return undefined;
  }
  v.checkAllowedKeys(raw, basePath, NAV_KEYS);
  const label = v.readStringField(raw, "label", basePath, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxNameLength,
  });
  const entity = v.readStringField(raw, "entity", basePath, {
    required: true,
    nonEmpty: true,
    maxLength: APP_SPEC_LIMITS.maxKeyLength,
  });
  if (entity !== undefined && !ctx.entityByKey.has(entity)) {
    v.add(childPath(basePath, "entity"), `unknown entity "${entity}"`);
  }
  const icon = validateOptionalString(
    v,
    raw,
    "icon",
    basePath,
    APP_SPEC_LIMITS.maxNameLength
  );
  return {
    label: label ?? "",
    entity: entity ?? "",
    ...(icon !== undefined ? { icon } : {}),
  };
}

/**
 * Validate an unknown value as an App Spec v1 document.
 *
 * Deterministic, non-mutating, and error-collecting. Returns a fresh,
 * canonically shaped spec on success (workflow.field normalized to "status").
 */
export function validateAppSpec(input: unknown): AppSpecValidationResult {
  const v = new Validator();
  if (!isPlainRecord(input)) {
    return {
      ok: false,
      errors: [{ path: "$", message: "app spec must be an object" }],
    };
  }
  v.checkAllowedKeys(input, "", TOP_LEVEL_KEYS);

  if (!hasOwn(input, "specVersion") || input.specVersion === undefined) {
    v.add("specVersion", "is required");
  } else if (input.specVersion !== APP_SPEC_VERSION) {
    v.add("specVersion", `must equal ${APP_SPEC_VERSION}`);
  }

  const app = validateApp(v, input.app, "app");

  const ctx: ValidationContext = {
    v,
    entityByKey: new Map<string, EntityMeta>(),
  };

  interface EntityWork {
    meta: EntityMeta;
    raw: Record<string, unknown> | null;
  }
  const entitiesWork: EntityWork[] = [];
  const entitiesRaw = v.readArrayField(input, "entities", "", {
    required: true,
    maxLength: APP_SPEC_LIMITS.maxEntities,
  });
  if (entitiesRaw !== undefined) {
    const seenEntityKeys = new Set<string>();
    entitiesRaw.forEach((rawEntity, index) => {
      const basePath = indexPath("entities", index);
      const meta = emptyEntityMeta();
      if (!isPlainRecord(rawEntity)) {
        v.add(basePath, "must be an object");
        entitiesWork.push({ meta, raw: null });
        return;
      }
      const key = v.readKeyField(rawEntity, "key", basePath, "snake");
      if (key !== undefined) {
        meta.key = key;
        if (seenEntityKeys.has(key)) {
          v.add(childPath(basePath, "key"), `duplicate entity key "${key}"`);
        } else {
          seenEntityKeys.add(key);
          ctx.entityByKey.set(key, meta);
        }
      }
      entitiesWork.push({ meta, raw: rawEntity });
    });
  }

  const entities: AppEntity[] = [];
  if (entitiesRaw !== undefined) {
    entitiesWork.forEach((work, index) => {
      if (work.raw === null) return;
      const entity = validateEntityBody(
        v,
        work.raw,
        indexPath("entities", index),
        work.meta
      );
      entities.push(entity);
    });
  }

  // Cross-entity references (relations) are checked once all entity keys are
  // known. Relation target existence is validated on each field's meta.
  for (const entityOut of entities) {
    entityOut.fields.forEach((field, fieldIndex) => {
      if (field.type === "relation" && field.relation !== undefined) {
        if (!ctx.entityByKey.has(field.relation.entity)) {
          const entityIndex = entities.indexOf(entityOut);
          v.add(
            `entities[${entityIndex}].fields[${fieldIndex}].relation.entity`,
            `unknown entity "${field.relation.entity}"`
          );
        }
      }
    });
  }

  const rules: AppRule[] = [];
  const rulesRaw = v.readArrayField(input, "rules", "", {
    required: true,
    maxLength: APP_SPEC_LIMITS.maxRules,
  });
  if (rulesRaw !== undefined) {
    const seenRuleKeys = new Set<string>();
    rulesRaw.forEach((rawRule, index) => {
      const rule = validateRule(
        v,
        rawRule,
        indexPath("rules", index),
        ctx,
        seenRuleKeys
      );
      if (rule !== undefined) rules.push(rule);
    });
  }

  const dashboards: AppDashboard[] = [];
  const dashboardsRaw = v.readArrayField(input, "dashboards", "", {
    required: true,
    maxLength: APP_SPEC_LIMITS.maxDashboards,
  });
  if (dashboardsRaw !== undefined) {
    const seenDashboardKeys = new Set<string>();
    dashboardsRaw.forEach((rawDashboard, index) => {
      const dashboard = validateDashboard(
        v,
        rawDashboard,
        indexPath("dashboards", index),
        ctx,
        seenDashboardKeys
      );
      if (dashboard !== undefined) dashboards.push(dashboard);
    });
  }

  const navigation: AppNavigationItem[] = [];
  const navigationRaw = v.readArrayField(input, "navigation", "", {
    required: true,
    maxLength: APP_SPEC_LIMITS.maxNavigationItems,
  });
  if (navigationRaw !== undefined) {
    const seenNavLabels = new Set<string>();
    navigationRaw.forEach((rawItem, index) => {
      const itemBase = indexPath("navigation", index);
      const labelForDuplicate =
        isPlainRecord(rawItem) &&
        typeof rawItem.label === "string" &&
        rawItem.label.trim().length > 0
          ? rawItem.label
          : undefined;
      if (labelForDuplicate !== undefined) {
        if (seenNavLabels.has(labelForDuplicate)) {
          v.add(
            `${itemBase}.label`,
            `duplicate navigation label "${labelForDuplicate}"`
          );
        } else {
          seenNavLabels.add(labelForDuplicate);
        }
      }
      const item = validateNavigationItem(v, rawItem, itemBase, ctx);
      if (item !== undefined) navigation.push(item);
    });
  }

  if (v.errors.length > 0) {
    return { ok: false, errors: v.errors };
  }
  const spec: AppSpec = {
    specVersion: APP_SPEC_VERSION,
    app: app!,
    entities,
    rules,
    dashboards,
    navigation,
  };
  return { ok: true, spec };
}

/** Validate or throw an Error whose message aggregates every error. */
export function validateAppSpecOrThrow(input: unknown): AppSpec {
  const result = validateAppSpec(input);
  if (result.ok) return result.spec;
  const details = result.errors.map((err) => `${err.path}: ${err.message}`).join("\n");
  throw new Error(`Invalid AppSpec:\n${details}`);
}

/** Parse JSON text, turning syntax errors into validation errors (no throw). */
export function parseAppSpecJson(json: string): AppSpecValidationResult {
  if (typeof json !== "string") {
    return {
      ok: false,
      errors: [{ path: "$", message: "JSON input must be a string" }],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      errors: [{ path: "$", message: `invalid JSON: ${detail}` }],
    };
  }
  return validateAppSpec(parsed);
}
