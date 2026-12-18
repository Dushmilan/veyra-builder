import type {
  AppCondition,
  AppEffect,
  AppEntity,
  AppField,
  AppRule,
  AppSpec,
  AppView,
} from "./app-spec";

/**
 * Deterministic acceptance checks for a staged candidate.
 *
 * The LLM review is useful for visual judgement, but it is not evidence that
 * the requested domain behavior actually rendered. This module is pure and
 * driven entirely by the effective/required App Spec plus the brief's seed
 * rows and the captured rendered-page snapshots:
 *
 * - every requested entity route returned a non-error response;
 * - brief-required seeded rows are visible;
 * - rule-derived fields render the value the spec's create rules produce;
 * - select/multi_select fields never render obsolete persisted values;
 * - required dashboard cards, view columns, rules, and navigation entries
 *   exist (spec-level and rendered where observable);
 * - removed workflows/status UI is absent.
 *
 * Anything unverifiable once rendered evidence exists fails closed with an
 * actionable failure naming the expectation, expected value, and observed
 * value. No product/vertical names are hardcoded here.
 */

export interface AcceptanceSeedRow {
  entity: string;
  key: string;
  data: Record<string, unknown>;
}

export interface CaptureOptionSnapshot {
  value: string;
  text: string;
}

export interface CaptureSelectSnapshot {
  label?: string;
  name?: string;
  value?: string;
  options: CaptureOptionSnapshot[];
}

export interface CaptureTableSnapshot {
  label?: string;
  headers: string[];
  rows: string[][];
}

export interface CaptureLinkSnapshot {
  text: string;
  href: string;
}

export interface CaptureTabSnapshot {
  text: string;
  selected?: boolean;
}

export interface CaptureRecordNodeSnapshot {
  tag?: string;
  text: string;
}

export interface CapturePageSnapshot {
  text: string;
  headings?: string[];
  tables?: CaptureTableSnapshot[];
  selects?: CaptureSelectSnapshot[];
  links?: CaptureLinkSnapshot[];
  tabs?: CaptureTabSnapshot[];
  labels?: string[];
  recordNodes?: CaptureRecordNodeSnapshot[];
}

export interface AcceptancePageInput {
  key?: string;
  path?: string;
  url?: string;
  finalUrl?: string;
  status?: string | number;
  ready?: boolean;
  httpStatus?: number | null;
  error?: string | null;
  viewport?: { width: number; height: number };
  snapshot?: CapturePageSnapshot | null;
}

export interface AcceptanceInput {
  /** Effective App Spec applied to the candidate. */
  spec: AppSpec | null;
  /** Requested/required App Spec (defaults to `spec`). */
  requiredSpec?: AppSpec | null;
  /**
   * Optional previous/obsolete spec (for example the brief blueprint before
   * reconciliation) used to derive removed workflow labels/obsolete options.
   */
  previousSpec?: AppSpec | null;
  seedRows?: readonly AcceptanceSeedRow[] | null;
  /** Captured page evidence aggregated per target. */
  pages?: readonly AcceptancePageInput[] | null;
  /** Evidence loader errors (malformed/unreadable capture evidence). */
  evidenceErrors?: readonly string[] | null;
  /** True when rendered checks should be enforced (default: pages !== null). */
  renderedChecks?: boolean;
}

export type AcceptanceCheckKind =
  | "route"
  | "seed-row"
  | "derived-field"
  | "select-option"
  | "dashboard"
  | "column"
  | "rule"
  | "navigation"
  | "workflow-removal"
  | "spec-coverage"
  | "theme"
  | "evidence"
  | "snapshot";

export interface AcceptanceFailure {
  id: string;
  kind: AcceptanceCheckKind;
  target?: string;
  pageKey?: string;
  path?: string;
  component?: string;
  expectation: string;
  message: string;
  expected: string;
  actual?: string;
  recommendation: string;
  verification: string;
}

export interface AcceptanceCheckResult {
  id: string;
  kind: AcceptanceCheckKind;
  target?: string;
  pageKey?: string;
  path?: string;
  expectation: string;
  ok: boolean;
  expected: string;
  actual?: string;
}

export interface AcceptanceReport {
  ok: boolean;
  applicable: boolean;
  renderedChecked: boolean;
  skippedReason?: string;
  checks: AcceptanceCheckResult[];
  failures: AcceptanceFailure[];
  summary: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? normalizeWhitespace(value) : "";
}

function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const value of values) {
    const text = cleanText(value);
    if (text.length > 0 && !out.includes(text)) out.push(text);
  }
  return out;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeLabel(value: string): string {
  return normalizeWhitespace(value.replace(/\*+/g, " ")).toLowerCase();
}

/** Accepts the structured object capture writes, a plain body-text string, or common aliases. */
export function normalizePageSnapshot(raw: unknown): CapturePageSnapshot | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    const text = raw.trim().length > 0 ? raw : raw;
    if (raw.length === 0) return null;
    return { text };
  }
  if (!isRecord(raw)) return null;

  const text =
    asString(raw.text) ??
    asString(raw.innerText) ??
    asString(raw.bodyText) ??
    asString(raw.body_text) ??
    "";

  const headings = uniqueStrings(raw.headings ?? raw.headingTexts ?? raw.heading_texts);
  const labels = uniqueStrings(raw.labels ?? raw.labelTexts ?? raw.label_texts);

  const tablesRaw = Array.isArray(raw.tables) ? raw.tables : [];
  const tables: CaptureTableSnapshot[] = [];
  for (const item of tablesRaw) {
    if (!isRecord(item)) continue;
    const headers = uniqueStrings(item.headers ?? item.columns ?? item.head ?? []);
    const rowsRaw = Array.isArray(item.rows) ? item.rows : [];
    const rows: string[][] = [];
    for (const row of rowsRaw) {
      if (Array.isArray(row)) {
        rows.push(row.map((cell) => cleanText(cell)));
      } else if (isRecord(row) && Array.isArray(row.cells)) {
        rows.push(row.cells.map((cell) => cleanText(cell)));
      }
    }
    tables.push({
      label: cleanText(item.label ?? item.ariaLabel ?? ""),
      headers,
      rows,
    });
  }

  const selectsRaw = Array.isArray(raw.selects) ? raw.selects : [];
  const selects: CaptureSelectSnapshot[] = [];
  for (const item of selectsRaw) {
    if (!isRecord(item)) continue;
    const optsRaw = Array.isArray(item.options) ? item.options : [];
    const options: CaptureOptionSnapshot[] = [];
    for (const opt of optsRaw) {
      if (typeof opt === "string") {
        const text = cleanText(opt);
        options.push({ value: text, text });
      } else if (isRecord(opt)) {
        const value = typeof opt.value === "string" ? opt.value : cleanText(opt.value);
        const optText = cleanText(opt.text ?? opt.label ?? opt.value ?? "");
        options.push({ value, text: optText });
      }
    }
    selects.push({
      label: typeof item.label === "string" ? cleanText(item.label) : undefined,
      name: typeof item.name === "string" ? cleanText(item.name) : undefined,
      value: typeof item.value === "string" ? item.value : undefined,
      options,
    });
  }

  const linksRaw = Array.isArray(raw.links) ? raw.links : [];
  const links: CaptureLinkSnapshot[] = [];
  for (const item of linksRaw) {
    if (typeof item === "string") {
      links.push({ text: cleanText(item), href: "" });
    } else if (isRecord(item)) {
      const linkText = cleanText(item.text ?? item.label ?? item.innerText ?? "");
      const href = typeof item.href === "string" ? item.href : typeof item.url === "string" ? item.url : "";
      if (linkText.length > 0 || href.length > 0) links.push({ text: linkText, href });
    }
  }

  const tabsRaw = Array.isArray(raw.tabs) ? raw.tabs : [];
  const tabs: CaptureTabSnapshot[] = [];
  for (const item of tabsRaw) {
    if (typeof item === "string") {
      tabs.push({ text: cleanText(item) });
    } else if (isRecord(item)) {
      const tabText = cleanText(item.text ?? item.label ?? item.innerText ?? "");
      if (tabText.length > 0) {
        tabs.push({
          text: tabText,
          selected: item.selected === true || item["aria-selected"] === "true" || item.ariaSelected === true,
        });
      }
    }
  }

  const recordNodesRaw = Array.isArray(raw.recordNodes) ? raw.recordNodes : [];
  const recordNodes: CaptureRecordNodeSnapshot[] = [];
  for (const item of recordNodesRaw) {
    if (typeof item === "string") {
      const nodeText = cleanText(item);
      if (nodeText.length > 0) recordNodes.push({ text: nodeText });
    } else if (isRecord(item)) {
      const nodeText = cleanText(item.text ?? item.innerText ?? "");
      if (nodeText.length > 0) {
        recordNodes.push({
          tag: typeof item.tag === "string" ? item.tag : undefined,
          text: nodeText,
        });
      }
    }
  }

  const hasRecognizedField =
    typeof raw.text === "string" ||
    Array.isArray(raw.tables) ||
    Array.isArray(raw.selects) ||
    Array.isArray(raw.links) ||
    Array.isArray(raw.headings) ||
    Array.isArray(raw.tabs) ||
    Array.isArray(raw.labels) ||
    Array.isArray(raw.recordNodes);
  if (!hasRecognizedField && text.length === 0) return null;

  return {
    text,
    headings,
    tables,
    selects,
    links,
    tabs,
    labels,
    recordNodes,
  };
}

function snapshotAllText(snapshot: CapturePageSnapshot): string {
  const parts: string[] = [snapshot.text];
  if (snapshot.headings?.length) parts.push(...snapshot.headings);
  for (const table of snapshot.tables ?? []) {
    if (table.label) parts.push(table.label);
    parts.push(...table.headers);
    for (const row of table.rows) parts.push(...row);
  }
  for (const select of snapshot.selects ?? []) {
    if (select.label) parts.push(select.label);
    if (select.name) parts.push(select.name);
    if (select.value) parts.push(select.value);
    for (const option of select.options) {
      if (option.value) parts.push(option.value);
      if (option.text) parts.push(option.text);
    }
  }
  for (const link of snapshot.links ?? []) if (link.text) parts.push(link.text);
  for (const tab of snapshot.tabs ?? []) if (tab.text) parts.push(tab.text);
  if (snapshot.labels?.length) parts.push(...snapshot.labels);
  for (const node of snapshot.recordNodes ?? []) parts.push(node.text);
  return parts.filter((part) => part && part.trim().length > 0).join("\n");
}

function pagePathname(page: AcceptancePageInput): string {
  const raw = page.path || page.url || "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      return new URL(raw).pathname;
    } catch {
      // fall through to raw
    }
  }
  return raw.split(/[?#]/)[0] ?? "";
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function entityKeyForPage(page: AcceptancePageInput): string | null {
  const pathname = pagePathname(page);
  const match = pathname.match(/\/app\/([^/]+)\/?$/);
  if (!match) return null;
  return decodeSegment(match[1]!);
}

function safeKeyPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "entity";
}

function isDashboardPage(page: AcceptancePageInput): boolean {
  if (page.key === "dashboard") return true;
  const pathname = pagePathname(page);
  return /\/app\/?$/.test(pathname);
}

function isEntityPageFor(page: AcceptancePageInput, entityKey: string): boolean {
  if (entityKeyForPage(page) === entityKey) return true;
  return page.key === `entity-${safeKeyPart(entityKey)}`;
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim().length > 0) {
    const normalized = value.replace(/[$,\s]/g, "");
    const n = Number(normalized);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (isEmptyValue(left) && isEmptyValue(right)) return left === right;
  const ln = toNumber(left);
  const rn = toNumber(right);
  if (ln !== null && rn !== null) return ln === rn;
  if (typeof left === "boolean" || typeof right === "boolean") {
    const lb = left === true || left === "true";
    const rb = right === true || right === "true";
    return lb === rb && (typeof left === "boolean" || typeof left === "string") && (typeof right === "boolean" || typeof right === "string");
  }
  return String(left) === String(right);
}

function compareValues(left: unknown, right: unknown): number | null {
  const ln = toNumber(left);
  const rn = toNumber(right);
  if (ln !== null && rn !== null) return ln === rn ? 0 : ln < rn ? -1 : 1;
  if (typeof left === "string" && typeof right === "string") {
    return left === right ? 0 : left < right ? -1 : 1;
  }
  return null;
}

function evalCondition(
  condition: AppCondition | undefined,
  data: Record<string, unknown>
): boolean {
  if (!condition) return true;
  if (isRecord(condition)) {
    if ("all" in condition && Array.isArray((condition as { all?: unknown }).all)) {
      return (condition as { all: AppCondition[] }).all.every((item) => evalCondition(item, data));
    }
    if ("any" in condition && Array.isArray((condition as { any?: unknown }).any)) {
      return (condition as { any: AppCondition[] }).any.some((item) => evalCondition(item, data));
    }
    if ("not" in condition && (condition as { not?: unknown }).not !== undefined) {
      return !evalCondition((condition as { not: AppCondition }).not, data);
    }
  }
  const leaf = condition as {
    field?: string;
    op?: string;
    value?: unknown;
    otherField?: string;
  };
  const field = leaf.field ?? "";
  const op = leaf.op ?? "eq";
  const left = data[field];
  if (op === "changed") return false;
  if (op === "is_empty") return isEmptyValue(left);
  if (op === "is_not_empty") return !isEmptyValue(left);
  const right = leaf.otherField !== undefined ? data[leaf.otherField] : leaf.value;
  switch (op) {
    case "eq":
      return valuesEqual(left, right);
    case "neq":
      return !valuesEqual(left, right);
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const cmp = compareValues(left, right);
      if (cmp === null) return false;
      if (op === "gt") return cmp > 0;
      if (op === "gte") return cmp >= 0;
      if (op === "lt") return cmp < 0;
      return cmp <= 0;
    }
    case "in":
    case "not_in": {
      const list = Array.isArray(right) ? right : [right];
      const found = list.some((item) => valuesEqual(left, item));
      return op === "in" ? found : !found;
    }
    case "contains":
      if (typeof left === "string") {
        return typeof right === "string" ? left.includes(right) : false;
      }
      if (Array.isArray(left)) {
        return left.some((item) => valuesEqual(item, right));
      }
      return false;
    default:
      return false;
  }
}

function applyEffect(data: Record<string, unknown>, effect: AppEffect): string | null {
  switch (effect.type) {
    case "setField": {
      const value =
        effect.fromField !== undefined
          ? data[effect.fromField]
          : effect.value;
      if (value === undefined || value === null) {
        delete data[effect.field];
      } else {
        data[effect.field] = value;
      }
      return effect.field;
    }
    case "addToField": {
      const current = toNumber(data[effect.field]) ?? 0;
      let delta = 0;
      if (effect.deltaFromField !== undefined) {
        const from = toNumber(data[effect.deltaFromField]);
        if (from === null) return null;
        delta = from;
      } else if (typeof effect.delta === "number") {
        delta = effect.delta;
      }
      data[effect.field] = current + delta;
      return effect.field;
    }
    default:
      return null;
  }
}

function formatBooleanExpectation(value: unknown): string {
  if (value === true || value === 1 || value === "true" || value === "Yes" || value === "yes") {
    return "Yes";
  }
  return "No";
}

function expectedDisplayValue(field: AppField, value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (field.type === "boolean") return formatBooleanExpectation(value);
  if (field.type === "multi_select") {
    if (Array.isArray(value)) return value.map((item) => String(item)).join(", ");
    return String(value);
  }
  return String(value);
}

function displayMatches(field: AppField, expectedValue: unknown, actualText: string): boolean {
  const actual = normalizeWhitespace(actualText);
  if (expectedValue === undefined || expectedValue === null) {
    return actual === "" || actual === "—" || actual === "-";
  }
  if (field.type === "boolean") {
    const expectedTrue =
      expectedValue === true ||
      expectedValue === 1 ||
      expectedValue === "true" ||
      expectedValue === "Yes" ||
      expectedValue === "yes";
    const yesRe = /^(yes|true|✓)$/i;
    const noRe = /^(no|false|✗)$/i;
    if (expectedTrue) return yesRe.test(actual);
    return noRe.test(actual);
  }
  if (field.type === "number" || field.type === "currency") {
    const expectedNumber = toNumber(expectedValue);
    const actualNumber = toNumber(actual);
    if (expectedNumber !== null && actualNumber !== null) {
      return Math.abs(expectedNumber - actualNumber) < 1e-9;
    }
    return normalizeWhitespace(String(expectedValue)).toLowerCase() === actual.toLowerCase();
  }
  if (field.type === "multi_select" && Array.isArray(expectedValue)) {
    const expectedParts = expectedValue.map((item) => normalizeWhitespace(String(item)).toLowerCase());
    const actualParts = actual
      .split(/\s*,\s*/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (expectedParts.length !== actualParts.length) return false;
    return expectedParts.every((part, index) => part === actualParts[index]);
  }
  return normalizeWhitespace(String(expectedValue)).toLowerCase() === actual.toLowerCase();
}

function textShowsExpected(field: AppField, expectedValue: unknown, text: string): boolean {
  if (expectedValue === undefined || expectedValue === null) {
    return /(^|\s)[—-](\s|$)/.test(text);
  }
  if (field.type === "boolean") {
    const expectedTrue =
      expectedValue === true ||
      expectedValue === 1 ||
      expectedValue === "true" ||
      expectedValue === "Yes" ||
      expectedValue === "yes";
    const token = expectedTrue ? "yes" : "no";
    const re = new RegExp(`(^|[^a-z0-9_])(${token}|${expectedTrue ? "true" : "false"})([^a-z0-9_]|$)`, "i");
    return re.test(text);
  }
  if (field.type === "number" || field.type === "currency") {
    const n = toNumber(expectedValue);
    if (n !== null) {
      const forms = new Set<string>([String(n)]);
      if (Number.isInteger(n)) forms.add(n.toLocaleString("en-US"));
      else {
        forms.add(n.toFixed(2));
        forms.add(n.toLocaleString("en-US"));
      }
      for (const form of forms) {
        const re = new RegExp(`(^|[^0-9.])${escapeRegExp(form)}([^0-9.]|$)`);
        if (re.test(text)) return true;
      }
      return false;
    }
  }
  if (field.type === "multi_select" && Array.isArray(expectedValue)) {
    const joined = expectedValue.map((item) => String(item)).join(", ");
    return text.toLowerCase().includes(joined.toLowerCase());
  }
  const expected = normalizeWhitespace(String(expectedValue)).toLowerCase();
  if (expected.length === 0) return false;
  if (/^[a-z0-9_]+$/.test(expected)) {
    const re = new RegExp(`(^|[^a-z0-9_])${escapeRegExp(expected)}([^a-z0-9_]|$)`, "i");
    return re.test(text);
  }
  return text.toLowerCase().includes(expected);
}

interface ProjectedSeedRow {
  entityKey: string;
  key: string;
  title: string | null;
  data: Record<string, unknown>;
  fieldByKey: Map<string, AppField>;
  entity: AppEntity;
  displayValid: boolean;
  obsoleteSelectValues: { field: AppField; value: string }[];
}

function projectSeedRows(
  seedRows: readonly AcceptanceSeedRow[] | null | undefined,
  spec: AppSpec
): ProjectedSeedRow[] {
  if (!Array.isArray(seedRows) || seedRows.length === 0) return [];
  const entitiesByKey = new Map(spec.entities.map((entity) => [entity.key, entity]));
  const out: ProjectedSeedRow[] = [];
  for (const raw of seedRows) {
    const rawRecord: unknown = raw;
    if (!isRecord(rawRecord)) continue;
    if (typeof rawRecord.entity !== "string") continue;
    const entity = entitiesByKey.get(rawRecord.entity);
    if (!entity) continue;
    const rawData = rawRecord.data;
    if (!isRecord(rawData)) continue;
    const fieldByKey = new Map(entity.fields.map((field) => [field.key, field]));
    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawData)) {
      if (fieldByKey.has(key)) data[key] = value;
    }
    if (Object.keys(data).length === 0) continue;

    let displayValid = true;
    const obsoleteSelectValues: { field: AppField; value: string }[] = [];
    for (const field of entity.fields) {
      if (field.type !== "select" && field.type !== "multi_select") continue;
      if (!Array.isArray(field.options)) continue;
      if (!(field.key in data)) continue;
      const value = data[field.key];
      if (isRecord(value) || isEmptyValue(value)) continue;
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        if (isEmptyValue(item)) continue;
        const text = String(item);
        if (!field.options.includes(text)) {
          displayValid = false;
          obsoleteSelectValues.push({ field, value: text });
        }
      }
    }

    let title: string | null = null;
    const titleField = fieldByKey.get(entity.titleField);
    const rawTitle = data[entity.titleField];
    if (!isEmptyValue(rawTitle) && !isRecord(rawTitle) && !Array.isArray(rawTitle)) {
      if (titleField?.type === "relation" && /^[0-9a-f-]{20,}$/i.test(String(rawTitle))) {
        // Relation title is displayed as the related record's title, which
        // cannot be derived from the UUID alone. Do not require an impossible
        // identifier match; other row checks still run.
        title = null;
      } else {
        title = String(rawTitle);
      }
    } else if (typeof rawRecord.key === "string" && rawRecord.key.trim().length > 0) {
      title = rawRecord.key;
    }
    out.push({
      entityKey: entity.key,
      key: typeof rawRecord.key === "string" ? rawRecord.key : "",
      title,
      data,
      fieldByKey,
      entity,
      displayValid,
      obsoleteSelectValues,
    });
  }
  return out;
}

function computeRuleDerivedFields(
  entity: AppEntity,
  data: Record<string, unknown>,
  rules: readonly AppRule[]
): { data: Record<string, unknown>; touched: Map<string, string[]> } {
  const working: Record<string, unknown> = {};
  for (const field of entity.fields) {
    if (field.default !== undefined) working[field.key] = field.default;
  }
  for (const [key, value] of Object.entries(data)) working[key] = value;
  const touched = new Map<string, string[]>();
  for (const rule of rules) {
    if (rule.trigger?.entity !== entity.key || rule.trigger?.event !== "create") continue;
    if (rule.conditions && !evalCondition(rule.conditions, working)) continue;
    for (const effect of rule.effects ?? []) {
      const field = applyEffect(working, effect);
      if (!field) continue;
      const list = touched.get(field) ?? [];
      if (!list.includes(rule.key)) list.push(rule.key);
      touched.set(field, list);
    }
  }
  return { data: working, touched };
}

function viewColumnsForView(entity: AppEntity, view: AppView): string[] {
  if (Array.isArray(view.columns) && view.columns.length > 0) return [...view.columns];
  if (view.type === "table") {
    return entity.fields.map((field) => field.key);
  }
  if (view.type === "list") {
    return entity.fields
      .filter((field) => field.key !== entity.titleField)
      .slice(0, 3)
      .map((field) => field.key);
  }
  return [];
}

function activeViewForEntity(entity: AppEntity): AppView {
  if (Array.isArray(entity.views) && entity.views.length > 0) return entity.views[0]!;
  return {
    key: "all",
    name: entity.pluralName || entity.name,
    type: "table",
    columns: entity.fields.map((field) => field.key),
  };
}

function expectedColumnFields(entity: AppEntity): AppField[] {
  const view = activeViewForEntity(entity);
  if (view.type !== "table" && view.type !== "list") return [];
  const fieldByKey = new Map(entity.fields.map((field) => [field.key, field]));
  const out: AppField[] = [];
  const seen = new Set<string>();
  for (const key of viewColumnsForView(entity, view)) {
    if (key === entity.titleField) continue;
    if (entity.workflow && (key === "status" || key === entity.workflow?.field)) continue;
    const field = fieldByKey.get(key);
    if (!field || seen.has(field.key)) continue;
    seen.add(field.key);
    out.push(field);
  }
  return out;
}

function findHeaderIndex(headers: string[], field: AppField): number {
  const label = normalizeLabel(field.label);
  const key = normalizeLabel(field.key);
  for (let i = 0; i < headers.length; i++) {
    const header = normalizeLabel(headers[i] ?? "");
    if (header === label || header === key) return i;
  }
  return -1;
}

function findRowsWithTitle(
  snapshot: CapturePageSnapshot,
  title: string
): { table: CaptureTableSnapshot; cells: string[] }[] {
  const needle = title.trim().toLowerCase();
  if (needle.length === 0) return [];
  const matches: { table: CaptureTableSnapshot; cells: string[] }[] = [];
  for (const table of snapshot.tables ?? []) {
    for (const row of table.rows) {
      if (row.some((cell) => cell.toLowerCase().includes(needle))) {
        matches.push({ table, cells: row });
      }
    }
  }
  return matches;
}

function rowTextWindow(snapshot: CapturePageSnapshot, title: string, allTitles: string[]): string {
  const text = snapshot.text || snapshotAllText(snapshot);
  const lines = text.split(/\r?\n/);
  const needle = title.trim().toLowerCase();
  const titles = allTitles
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0 && item !== needle);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.toLowerCase().includes(needle)) continue;
    const collected: string[] = [lines[i]!];
    const maxLines = Math.min(lines.length, i + 7);
    for (let j = i + 1; j < maxLines; j++) {
      const line = lines[j]!;
      if (titles.some((other) => line.toLowerCase().includes(other))) break;
      collected.push(line);
    }
    return collected.join("\n").slice(0, 1200);
  }
  const idx = text.toLowerCase().indexOf(needle);
  if (idx >= 0) return text.slice(Math.max(0, idx - 100), Math.min(text.length, idx + 800));
  return "";
}

function snapshotHasStandaloneValue(snapshot: CapturePageSnapshot, value: string): boolean {
  const needle = normalizeWhitespace(value).toLowerCase();
  if (needle.length === 0) return false;
  const structured = snapshot.tables ?? [];
  for (const table of structured) {
    for (const row of table.rows) {
      for (const cell of row) {
        if (normalizeWhitespace(cell).toLowerCase() === needle) return true;
      }
    }
  }
  for (const select of snapshot.selects ?? []) {
    for (const option of select.options) {
      if (option.value.trim().toLowerCase() === needle) return true;
      if (option.text.trim().toLowerCase() === needle) return true;
    }
    if (select.value && select.value.trim().toLowerCase() === needle) return true;
  }
  const text = snapshot.text || "";
  for (const line of text.split(/\r?\n/)) {
    for (const segment of line.split(/\t|\||•/)) {
      if (normalizeWhitespace(segment).toLowerCase() === needle) return true;
    }
  }
  if ((snapshot.tables ?? []).length === 0 && (snapshot.selects ?? []).length === 0) {
    const re = new RegExp(`(^|[^a-z0-9_])${escapeRegExp(needle)}([^a-z0-9_]|$)`, "i");
    if (re.test(text)) return true;
  }
  return false;
}

function collectEffectiveSpecStrings(spec: AppSpec): string[] {
  const out: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      out.push(value.trim().toLowerCase());
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item);
    } else if (isRecord(value)) {
      for (const item of Object.values(value)) visit(item);
    }
  };
  visit(spec);
  return out;
}

function deriveObsoleteWorkflowLabels(previousSpec: AppSpec | null, effective: AppSpec): string[] {
  if (!previousSpec) return [];
  const effectiveEntities = new Map(effective.entities.map((entity) => [entity.key, entity]));
  const effectiveStrings = collectEffectiveSpecStrings(effective);
  const labels = new Set<string>();
  for (const prevEntity of previousSpec.entities) {
    const workflow = prevEntity.workflow;
    if (!workflow) continue;
    const effectiveEntity = effectiveEntities.get(prevEntity.key);
    const effectiveWorkflow = effectiveEntity?.workflow;
    const remainingStateKeys = new Set(effectiveWorkflow?.states.map((state) => state.key) ?? []);
    for (const state of workflow.states) {
      if (remainingStateKeys.has(state.key)) continue;
      for (const candidate of [state.label, state.key, state.key.replace(/_/g, " ")]) {
        const normalized = normalizeWhitespace(candidate);
        if (normalized.length < 2) continue;
        const lower = normalized.toLowerCase();
        if (effectiveStrings.some((item) => item === lower || item.includes(lower))) continue;
        labels.add(normalized);
      }
    }
  }
  return [...labels];
}

function deriveObsoleteOptionValues(
  previousSpec: AppSpec | null,
  required: AppSpec,
  effective: AppSpec
): { entityKey: string; fieldKey: string; field: AppField; value: string }[] {
  if (!previousSpec) return [];
  const out: { entityKey: string; fieldKey: string; field: AppField; value: string }[] = [];
  const effectiveEntities = new Map(effective.entities.map((entity) => [entity.key, entity]));
  const requiredEntities = new Map(required.entities.map((entity) => [entity.key, entity]));
  const seen = new Set<string>();
  for (const prevEntity of previousSpec.entities) {
    for (const prevField of prevEntity.fields) {
      if (prevField.type !== "select" && prevField.type !== "multi_select") continue;
      if (!Array.isArray(prevField.options)) continue;
      const effectiveEntity = effectiveEntities.get(prevEntity.key);
      const effectiveField = effectiveEntity?.fields.find((field) => field.key === prevField.key);
      if (!effectiveEntity || !effectiveField) continue;
      const effectiveOptions = new Set(effectiveField.options ?? []);
      const requiredField = requiredEntities
        .get(prevEntity.key)
        ?.fields.find((field) => field.key === prevField.key);
      const requiredOptions = new Set(requiredField?.options ?? []);
      for (const option of prevField.options) {
        if (effectiveOptions.has(option) || requiredOptions.has(option)) continue;
        const id = `${prevEntity.key}\u0000${prevField.key}\u0000${option}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          entityKey: prevEntity.key,
          fieldKey: prevField.key,
          field: effectiveField,
          value: option,
        });
      }
    }
  }
  return out;
}

function routeErrorReason(page: AcceptancePageInput): string | null {
  if (typeof page.error === "string" && page.error.trim().length > 0) {
    return page.error.trim();
  }
  if (page.ready === false) return "capture readiness failed";
  if (page.status === "failed" || page.status === "error") return "capture marked the page failed";
  if (typeof page.httpStatus === "number" && Number.isFinite(page.httpStatus)) {
    if (page.httpStatus < 200 || page.httpStatus >= 400) return `HTTP ${page.httpStatus}`;
  }
  if (typeof page.status === "number" && Number.isFinite(page.status)) {
    if (page.status < 200 || page.status >= 400) return `HTTP ${page.status}`;
  } else if (typeof page.status === "string" && /^\d{3}$/.test(page.status.trim())) {
    const statusCode = Number(page.status.trim());
    if (statusCode < 200 || statusCode >= 400) return `HTTP ${statusCode}`;
  }
  if (page.finalUrl) {
    try {
      const pathname = new URL(page.finalUrl).pathname.replace(/\/+$/, "") || "/";
      if (pathname === "/login") return "redirected to /login";
    } catch {
      // ignore malformed final URL
    }
  }
  if (page.snapshot) {
    const text = snapshotAllText(page.snapshot);
    if (/Entity not found|Unknown entity|Cannot load the app|Cannot load dashboard records|No app configured/i.test(text)) {
      return "rendered an app error state";
    }
    if (
      /\b404\s+Not Found\b/i.test(text) ||
      /\b(?:500|502|503)\s+(?:Internal Server Error|Bad Gateway|Service Unavailable)\b/i.test(text) ||
      /\b(?:Internal Server Error|Bad Gateway|Service Unavailable)\b/i.test(text)
    ) {
      return "rendered an HTTP error page";
    }
  }
  return null;
}

export function runAcceptanceChecks(input: AcceptanceInput): AcceptanceReport {
  const checks: AcceptanceCheckResult[] = [];
  const failures: AcceptanceFailure[] = [];
  const usedIds = new Set<string>();
  let sequence = 0;

  const effectiveFallback = input.spec ?? input.requiredSpec ?? null;
  const requiredFallback = input.requiredSpec ?? input.spec ?? null;
  if (!effectiveFallback || !requiredFallback) {
    return {
      ok: true,
      applicable: false,
      renderedChecked: false,
      skippedReason: "no App Spec available",
      checks: [],
      failures: [],
      summary: "acceptance checks skipped: no App Spec available",
    };
  }
  const effective: AppSpec = effectiveFallback;
  const required: AppSpec = requiredFallback;
  const previousSpec = input.previousSpec ?? null;
  const pages = input.pages ?? null;
  const renderedChecked = input.renderedChecks ?? pages !== null;

  const add = (opts: {
    id: string;
    kind: AcceptanceCheckKind;
    target?: string;
    pageKey?: string;
    path?: string;
    component?: string;
    expectation: string;
    ok: boolean;
    expected: string;
    actual?: string;
    message?: string;
    recommendation?: string;
    verification?: string;
  }): void => {
    sequence += 1;
    let id = opts.id;
    if (usedIds.has(id)) id = `${opts.id}-${sequence}`;
    usedIds.add(id);
    const result: AcceptanceCheckResult = {
      id,
      kind: opts.kind,
      expectation: opts.expectation,
      ok: opts.ok,
      expected: opts.expected,
      ...(opts.target !== undefined ? { target: opts.target } : {}),
      ...(opts.pageKey !== undefined ? { pageKey: opts.pageKey } : {}),
      ...(opts.path !== undefined ? { path: opts.path } : {}),
      ...(opts.actual !== undefined ? { actual: opts.actual } : {}),
    };
    checks.push(result);
    if (!opts.ok) {
      failures.push({
        id,
        kind: opts.kind,
        expectation: opts.expectation,
        message: opts.message ?? `Failed expectation: ${opts.expectation}`,
        expected: opts.expected,
        recommendation:
          opts.recommendation ??
          "Update the candidate to satisfy the App Spec-driven expectation, then re-run acceptance checks.",
        verification:
          opts.verification ?? `Re-capture the staged candidate and confirm: ${opts.expectation}.`,
        ...(opts.target !== undefined ? { target: opts.target } : {}),
        ...(opts.pageKey !== undefined ? { pageKey: opts.pageKey } : {}),
        ...(opts.path !== undefined ? { path: opts.path } : {}),
        ...(opts.component !== undefined ? { component: opts.component } : {}),
        ...(opts.actual !== undefined ? { actual: opts.actual } : {}),
      });
    }
  };

  if (renderedChecked && Array.isArray(input.evidenceErrors)) {
    for (const error of input.evidenceErrors) {
      const message = typeof error === "string" ? error.trim() : String(error);
      if (message.length === 0) continue;
      add({
        id: "accept-evidence",
        kind: "evidence",
        component: "Capture evidence",
        expectation: "Capture evidence is readable and complete enough for deterministic acceptance checks",
        ok: false,
        expected: "Valid capture evidence for the staged candidate",
        message: `Capture evidence problem: ${message}`,
        recommendation: "Fix capture evidence generation or the environment, then re-capture the candidate.",
        verification: "Re-run capture and confirm evidence.json is present and readable.",
      });
    }
  }

  // -----------------------------------------------------------------------
  // Spec coverage: required App Spec features exist in the effective spec.
  // -----------------------------------------------------------------------
  if (required.app.theme) {
    const effectiveTheme = effective.app.theme;
    const themeMatches =
      !!effectiveTheme && stableJson(effectiveTheme) === stableJson(required.app.theme);
    add({
      id: "accept-spec-theme",
      kind: "theme",
      target: "app.theme",
      expectation: "Effective App Spec preserves the required app.theme visual customization",
      ok: themeMatches,
      expected: "app.theme matching the required theme (palette, typography, density, radius)",
      actual: effectiveTheme ? (themeMatches ? "present" : "changed") : "missing",
      message: themeMatches
        ? undefined
        : effectiveTheme
          ? "Effective app.theme no longer matches the required App Spec theme."
          : "Required app.theme is missing from the effective App Spec.",
      recommendation: "Restore app.theme in app-spec/app.json and apply its tokens in the frontend.",
      verification: "Inspect app-spec/app.json and the captured UI for the required theme.",
    });
  }

  if (stableJson(required) !== stableJson(effective)) {
    const effectiveEntities = new Map(effective.entities.map((entity) => [entity.key, entity]));
    for (const reqEntity of required.entities) {
      const effEntity = effectiveEntities.get(reqEntity.key);
      add({
        id: `accept-spec-entity-${reqEntity.key}`,
        kind: "spec-coverage",
        target: `entity:${reqEntity.key}`,
        expectation: `Required entity "${reqEntity.key}" exists in the effective App Spec`,
        ok: !!effEntity,
        expected: `Entity ${reqEntity.key} in effective App Spec`,
        actual: effEntity ? "present" : "missing",
        message: effEntity
          ? undefined
          : `Required entity "${reqEntity.key}" (${reqEntity.pluralName || reqEntity.name}) is missing from the effective App Spec.`,
        recommendation: `Restore entity "${reqEntity.key}" in app-spec/app.json and render its route/data.`,
      });
      if (!effEntity) continue;

      const effFields = new Map(effEntity.fields.map((field) => [field.key, field]));
      for (const reqField of reqEntity.fields) {
        const effField = effFields.get(reqField.key);
        let fieldOk = !!effField && effField.type === reqField.type;
        if (fieldOk && Array.isArray(reqField.options) && reqField.type === "select") {
          const effOptions = new Set(effField!.options ?? []);
          fieldOk = reqField.options.every((option) => effOptions.has(option));
        }
        add({
          id: `accept-spec-field-${reqEntity.key}-${reqField.key}`,
          kind: "spec-coverage",
          target: `entity:${reqEntity.key}.${reqField.key}`,
          expectation: `Required field "${reqEntity.key}.${reqField.key}" (${reqField.label}, type ${reqField.type}) exists in the effective App Spec`,
          ok: fieldOk,
          expected: `Field ${reqField.key} type ${reqField.type}${reqField.options ? ` options [${reqField.options.join(", ")}]` : ""}`,
          actual: effField ? `type ${effField.type}` : "missing",
          message: fieldOk
            ? undefined
            : effField
              ? `Field "${reqEntity.key}.${reqField.key}" (${reqField.label}) no longer matches the required App Spec (expected type ${reqField.type}${reqField.options ? ` with options ${reqField.options.join(", ")}` : ""}, got type ${effField.type}${Array.isArray(effField.options) ? ` with options ${effField.options.join(", ")}` : ""}).`
              : `Required field "${reqEntity.key}.${reqField.key}" (${reqField.label}) is missing from entity "${reqEntity.key}" in the effective App Spec.`,
          recommendation: `Restore field "${reqField.key}" on entity "${reqEntity.key}" with the required type/options.`,
        });
      }

      for (const reqView of reqEntity.views) {
        const effView = effEntity.views.find((view) => view.key === reqView.key);
        add({
          id: `accept-spec-view-${reqEntity.key}-${reqView.key}`,
          kind: "spec-coverage",
          target: `entity:${reqEntity.key}.view:${reqView.key}`,
          expectation: `Required view "${reqEntity.key}.${reqView.key}" exists in the effective App Spec`,
          ok: !!effView,
          expected: `View ${reqView.key} (${reqView.type})`,
          actual: effView ? `type ${effView.type}` : "missing",
          message: effView
            ? undefined
            : `Required view "${reqView.key}" (${reqView.name}) is missing from entity "${reqEntity.key}".`,
          recommendation: `Restore view "${reqView.key}" on entity "${reqEntity.key}".`,
        });
        if (!effView) continue;
        if (Array.isArray(reqView.columns)) {
          const effColumns = new Set(effView.columns ?? []);
          for (const column of reqView.columns) {
            const present = effColumns.has(column);
            const columnField = reqEntity.fields.find((field) => field.key === column);
            add({
              id: `accept-spec-column-${reqEntity.key}-${reqView.key}-${column}`,
              kind: "column",
              target: `entity:${reqEntity.key}.view:${reqView.key}.column:${column}`,
              expectation: `Required column "${column}"${columnField ? ` (${columnField.label})` : ""} exists in view "${reqEntity.key}.${reqView.key}"`,
              ok: present,
              expected: `Column ${column} in view ${reqView.key}`,
              actual: present ? "present" : "missing",
              message: present
                ? undefined
                : `Required column "${column}"${columnField ? ` (${columnField.label})` : ""} is missing from view "${reqEntity.key}.${reqView.key}" in the effective App Spec.`,
              recommendation: `Restore column "${column}" in view "${reqView.key}" and render it.`,
            });
          }
        }
      }

      const reqWorkflow = reqEntity.workflow;
      const effWorkflow = effEntity.workflow;
      if (reqWorkflow && !effWorkflow) {
        add({
          id: `accept-spec-workflow-${reqEntity.key}`,
          kind: "spec-coverage",
          target: `entity:${reqEntity.key}.workflow`,
          expectation: `Required workflow for entity "${reqEntity.key}" exists in the effective App Spec`,
          ok: false,
          expected: `Workflow on entity ${reqEntity.key}`,
          actual: "missing",
          message: `Required workflow for entity "${reqEntity.key}" is missing from the effective App Spec.`,
          recommendation: `Restore the workflow on entity "${reqEntity.key}".`,
        });
      } else if (!reqWorkflow && effWorkflow) {
        add({
          id: `accept-spec-workflow-removed-${reqEntity.key}`,
          kind: "workflow-removal",
          target: `entity:${reqEntity.key}.workflow`,
          expectation: `Entity "${reqEntity.key}" remains without a workflow (removed workflow must not be reintroduced)`,
          ok: false,
          expected: `No workflow on entity ${reqEntity.key}`,
          actual: "workflow present",
          message: `Required App Spec has no workflow for entity "${reqEntity.key}", but the effective App Spec reintroduced one.`,
          recommendation: `Remove the obsolete workflow from entity "${reqEntity.key}" and its status UI.`,
        });
      }
    }

    const effDashboards = new Map(effective.dashboards.map((dashboard) => [dashboard.key, dashboard]));
    for (const reqDashboard of required.dashboards) {
      const effDashboard = effDashboards.get(reqDashboard.key);
      add({
        id: `accept-spec-dashboard-${reqDashboard.key}`,
        kind: "dashboard",
        target: `dashboard:${reqDashboard.key}`,
        expectation: `Required dashboard "${reqDashboard.key}" (${reqDashboard.name}) exists in the effective App Spec`,
        ok: !!effDashboard,
        expected: `Dashboard ${reqDashboard.key}`,
        actual: effDashboard ? "present" : "missing",
        message: effDashboard
          ? undefined
          : `Required dashboard "${reqDashboard.key}" (${reqDashboard.name}) is missing from the effective App Spec.`,
        recommendation: `Restore dashboard "${reqDashboard.key}" with its cards.`,
      });
      if (!effDashboard) continue;
      const effCards = new Map(effDashboard.cards.map((card) => [card.key, card]));
      for (const reqCard of reqDashboard.cards) {
        const effCard = effCards.get(reqCard.key);
        const cardOk = !!effCard && effCard.title === reqCard.title && effCard.entity === reqCard.entity;
        add({
          id: `accept-spec-card-${reqDashboard.key}-${reqCard.key}`,
          kind: "dashboard",
          target: `dashboard:${reqDashboard.key}.card:${reqCard.key}`,
          expectation: `Required dashboard card "${reqCard.title}" (${reqCard.key}) exists on dashboard "${reqDashboard.key}"`,
          ok: cardOk,
          expected: `Card ${reqCard.key} "${reqCard.title}" for entity ${reqCard.entity}`,
          actual: effCard ? `"${effCard.title}" for ${effCard.entity}` : "missing",
          message: cardOk
            ? undefined
            : effCard
              ? `Dashboard card "${reqCard.key}" on "${reqDashboard.key}" no longer matches the required App Spec (expected "${reqCard.title}" for ${reqCard.entity}, got "${effCard.title}" for ${effCard.entity}).`
              : `Required card "${reqCard.key}" ("${reqCard.title}") is missing from dashboard "${reqDashboard.key}".`,
          recommendation: `Restore card "${reqCard.key}" ("${reqCard.title}") on dashboard "${reqDashboard.key}".`,
        });
      }
    }

    const effRules = new Map(effective.rules.map((rule) => [rule.key, rule]));
    for (const reqRule of required.rules) {
      const effRule = effRules.get(reqRule.key);
      const ruleOk =
        !!effRule &&
        stableJson({
          trigger: effRule.trigger,
          conditions: effRule.conditions,
          effects: effRule.effects,
          guards: effRule.guards,
        }) ===
          stableJson({
            trigger: reqRule.trigger,
            conditions: reqRule.conditions,
            effects: reqRule.effects,
            guards: reqRule.guards,
          });
      add({
        id: `accept-spec-rule-${reqRule.key}`,
        kind: "rule",
        target: `rule:${reqRule.key}`,
        expectation: `Required rule "${reqRule.key}" exists with its trigger/conditions/effects in the effective App Spec`,
        ok: ruleOk,
        expected: `Rule ${reqRule.key} (${reqRule.trigger.entity}:${reqRule.trigger.event})`,
        actual: effRule ? "present but changed" : "missing",
        message: ruleOk
          ? undefined
          : effRule
            ? `Rule "${reqRule.key}" in the effective App Spec no longer matches the required rule (trigger/conditions/effects/guards changed).`
            : `Required rule "${reqRule.key}" (${reqRule.trigger.entity}:${reqRule.trigger.event}) is missing from the effective App Spec.`,
        recommendation: `Restore rule "${reqRule.key}" and its effects so derived fields match the spec.`,
      });
    }

    const reqNav = required.navigation;
    for (const reqItem of reqNav) {
      const present = effective.navigation.some(
        (item) => item.label === reqItem.label && item.entity === reqItem.entity
      );
      add({
        id: `accept-spec-nav-${safeKeyPart(reqItem.entity)}-${safeKeyPart(reqItem.label)}`,
        kind: "navigation",
        target: `navigation:${reqItem.entity}`,
        expectation: `Required navigation entry "${reqItem.label}" (entity ${reqItem.entity}) exists in the effective App Spec`,
        ok: present,
        expected: `Navigation entry ${reqItem.label} -> ${reqItem.entity}`,
        actual: present ? "present" : "missing",
        message: present
          ? undefined
          : `Required navigation entry "${reqItem.label}" (entity "${reqItem.entity}") is missing from the effective App Spec.`,
        recommendation: `Restore navigation entry "${reqItem.label}" for entity "${reqItem.entity}".`,
      });
    }
  }

  // -----------------------------------------------------------------------
  // Rendered checks (driven by captured snapshots).
  // -----------------------------------------------------------------------
  if (renderedChecked) {
    const pageList: AcceptancePageInput[] = [...(pages ?? [])].map((page) => ({
      ...page,
      snapshot: page.snapshot ? normalizePageSnapshot(page.snapshot) : null,
    }));
    const effectiveEntities = new Map(effective.entities.map((entity) => [entity.key, entity]));
    const requiredEntities = new Map(required.entities.map((entity) => [entity.key, entity]));
    const entityKeys: string[] = [];
    const addEntityKey = (key: string): void => {
      if (!entityKeys.includes(key)) entityKeys.push(key);
    };
    for (const entity of required.entities) addEntityKey(entity.key);
    for (const entity of effective.entities) addEntityKey(entity.key);

    const pagesForEntity = (entityKey: string): AcceptancePageInput[] =>
      pageList.filter((page) => isEntityPageFor(page, entityKey));
    const primaryPage = (matches: AcceptancePageInput[]): AcceptancePageInput | null =>
      matches.find((page) => page.snapshot) ?? matches[0] ?? null;
    const missingSnapshotChecked = new Set<string>();
    const ensureSnapshot = (page: AcceptancePageInput, label: string): CapturePageSnapshot | null => {
      if (page.snapshot) return page.snapshot;
      const key = page.key ?? page.path ?? page.url ?? label;
      if (!missingSnapshotChecked.has(key)) {
        missingSnapshotChecked.add(key);
        add({
          id: `accept-snapshot-${safeKeyPart(key)}`,
          kind: "snapshot",
          target: label,
          pageKey: page.key,
          path: page.path,
          component: `Page ${label}`,
          expectation: `Rendered page content snapshot was captured for ${label} (fail-closed)`,
          ok: false,
          expected: `Page content snapshot for ${label}`,
          actual: "missing",
          message: `No rendered page content snapshot was captured for ${label}${page.path ? ` (${page.path})` : ""}; deterministic acceptance checks cannot verify the UI (fail-closed).`,
          recommendation:
            "Ensure capture collects a page content snapshot (text/tables/selects/links) for every target before screenshotting.",
          verification: `Re-capture ${label} and confirm evidence.json carries a page snapshot.`,
        });
      }
      return null;
    };

    // Every requested route responds without an error.
    if (required.dashboards.length > 0) {
      const matches = pageList.filter((page) => isDashboardPage(page));
      const page = primaryPage(matches);
      if (!page) {
        add({
          id: "accept-route-dashboard",
          kind: "route",
          target: "route:dashboard",
          component: "App dashboard route",
          expectation: "Requested dashboard route returns a non-error response",
          ok: false,
          expected: "Captured non-error app dashboard route",
          actual: "not captured",
          message: `Requested app dashboard route was not captured/visited for acceptance checks.`,
          recommendation: "Capture the app dashboard route (/orgs/<orgId>/app) and confirm it returns a non-error page.",
        });
      } else {
        const reason = matches.map((item) => routeErrorReason(item)).find((item) => item !== null) ?? null;
        const routeLabel = page.path ?? `/app`;
        add({
          id: "accept-route-dashboard",
          kind: "route",
          target: "route:dashboard",
          pageKey: page.key,
          path: page.path,
          component: "App dashboard route",
          expectation: "Requested dashboard route returns a non-error response",
          ok: reason === null,
          expected: "HTTP 2xx/3xx app dashboard response without error UI",
          actual: reason ?? "non-error response",
          message:
            reason === null
              ? undefined
              : `Requested app dashboard route (${routeLabel}) did not return a non-error response: ${reason}.`,
          recommendation: "Fix the dashboard route/runtime error and re-capture the candidate.",
        });
        ensureSnapshot(page, "app dashboard");
      }
    }

    for (const entityKey of entityKeys) {
      const matches = pagesForEntity(entityKey);
      const page = primaryPage(matches);
      if (!page) {
        add({
          id: `accept-route-entity-${entityKey}`,
          kind: "route",
          target: `route:entity:${entityKey}`,
          component: `Entity route ${entityKey}`,
          expectation: `Requested entity route for "${entityKey}" returns a non-error response`,
          ok: false,
          expected: `Captured non-error route for entity ${entityKey} (/orgs/<orgId>/app/${entityKey})`,
          actual: "not captured",
          message: `Requested entity route for "${entityKey}" was not captured/visited for acceptance checks.`,
          recommendation: `Capture /orgs/<orgId>/app/${entityKey} and confirm it returns a non-error page.`,
        });
      } else {
        const reason = matches.map((item) => routeErrorReason(item)).find((item) => item !== null) ?? null;
        const routeLabel = page.path ?? `/orgs/<orgId>/app/${entityKey}`;
        add({
          id: `accept-route-entity-${entityKey}`,
          kind: "route",
          target: `route:entity:${entityKey}`,
          pageKey: page.key,
          path: page.path,
          component: `Entity route ${entityKey}`,
          expectation: `Requested entity route for "${entityKey}" returns a non-error response`,
          ok: reason === null,
          expected: `HTTP 2xx/3xx route response for entity ${entityKey} without error UI`,
          actual: reason ?? "non-error response",
          message:
            reason === null
              ? undefined
              : `Requested entity route for "${entityKey}" (${routeLabel}) did not return a non-error response: ${reason}.`,
          recommendation: `Fix the /orgs/<orgId>/app/${entityKey} route/runtime error and re-capture the candidate.`,
        });
        ensureSnapshot(page, `entity ${entityKey}`);
      }
    }

    const entityPageCache = new Map<string, { page: AcceptancePageInput | null; snapshot: CapturePageSnapshot | null }>();
    const getEntityPage = (
      entityKey: string,
      label?: string
    ): { page: AcceptancePageInput | null; snapshot: CapturePageSnapshot | null } => {
      if (entityPageCache.has(entityKey)) return entityPageCache.get(entityKey)!;
      const page = primaryPage(pagesForEntity(entityKey));
      const snapshot = page ? ensureSnapshot(page, label ?? `entity ${entityKey}`) : null;
      const entry = { page, snapshot };
      entityPageCache.set(entityKey, entry);
      return entry;
    };

    // Brief-required seeded rows are visible; display-invalid persisted rows
    // (obsolete select values) must not be rendered as stale rows.
    const projectedSeedRows = projectSeedRows(input.seedRows, effective);
    const seedTitles = projectedSeedRows
      .map((row) => row.title)
      .filter((title): title is string => typeof title === "string" && title.length > 0);
    const entityPageExists = (entityKey: string): boolean => pagesForEntity(entityKey).length > 0;
    for (const row of projectedSeedRows) {
      const selected = getEntityPage(row.entityKey, `entity ${row.entityKey}`);
      if (!selected.snapshot) {
        // Route/snapshot failures already name the unavailable page.
        continue;
      }
      const snapshot = selected.snapshot;
      const allText = snapshotAllText(snapshot);
      const title = row.title;
      if (row.displayValid) {
        if (!title) continue;
        const visible = allText.toLowerCase().includes(title.toLowerCase());
        add({
          id: `accept-seed-${row.entityKey}-${safeKeyPart(row.key || title)}`,
          kind: "seed-row",
          target: `seed:${row.entityKey}:${row.key || title}`,
          pageKey: selected.page?.key,
          path: selected.page?.path,
          component: `Entity ${row.entityKey} records`,
          expectation: `Brief-required seeded row "${title}" for entity "${row.entityKey}" is visible`,
          ok: visible,
          expected: `Seeded row "${title}" (${row.entityKey}/${row.key}) visible in the rendered ${row.entityKey} list`,
          actual: visible ? "visible" : "not visible",
          message: visible
            ? undefined
            : `Brief-required seeded row "${title}" for entity "${row.entityKey}" (key "${row.key}") is not visible on the rendered ${row.entityKey} page.`,
          recommendation: `Seed row "${row.key}" on "${row.entityKey}" and render it without hiding valid records.`,
          verification: `Re-capture /orgs/<orgId>/app/${row.entityKey} and confirm "${title}" is visible.`,
        });
      } else {
        // Obsolete persisted values must be hidden; flag a rendered stale row.
        if (title) {
          const visible = allText.toLowerCase().includes(title.toLowerCase());
          add({
            id: `accept-obsolete-row-${row.entityKey}-${safeKeyPart(row.key || title)}`,
            kind: "select-option",
            target: `seed-obsolete:${row.entityKey}:${row.key || title}`,
            pageKey: selected.page?.key,
            path: selected.page?.path,
            component: `Entity ${row.entityKey} records`,
            expectation: `Persisted row with obsolete select option(s) is not rendered on "${row.entityKey}"`,
            ok: !visible,
            expected: `Obsolete persisted row "${title}" hidden from ${row.entityKey} UI`,
            actual: visible ? "rendered" : "hidden",
            message: visible
              ? `Obsolete persisted row "${title}" (${row.obsoleteSelectValues
                  .map((item) => `${item.field.key}=${item.value}`)
                  .join(", ")}) is still rendered on the "${row.entityKey}" page.`
              : undefined,
            recommendation:
              "Hide/filter persisted records whose select values are not in the current App Spec options (never delete stored data).",
          });
        }
      }
    }

    // Derived/rule fields match the App Spec create rules.
    for (const row of projectedSeedRows) {
      if (!row.displayValid || !row.title) continue;
      const selected = getEntityPage(row.entityKey, `entity ${row.entityKey}`);
      if (!selected.snapshot) continue;
      const snapshot = selected.snapshot;
      const derived = computeRuleDerivedFields(row.entity, row.data, effective.rules);
      for (const [fieldKey, ruleKeys] of derived.touched) {
        const field = row.fieldByKey.get(fieldKey);
        if (!field) continue;
        const expectedRaw = derived.data[fieldKey];
        const expectedDisplay = expectedDisplayValue(field, expectedRaw);
        const ruleLabel = ruleKeys.join(", ");
        const rowsWithTitle = findRowsWithTitle(snapshot, row.title);
        let actual: string | undefined;
        let matched = false;
        let renderedVia = "";
        let tableHadFieldColumn = false;
        for (const found of rowsWithTitle) {
          const col = findHeaderIndex(found.table.headers, field);
          if (col < 0) continue;
          tableHadFieldColumn = true;
          actual = found.cells[col] ?? "";
          matched = displayMatches(field, expectedRaw, actual);
          renderedVia = "table";
          break;
        }
        if (!tableHadFieldColumn) {
          if (rowsWithTitle.length > 0 && (snapshot.tables ?? []).length > 0) {
            // A table row exists but the derived field column could not be found.
            actual = "column not found";
            matched = false;
            renderedVia = "table";
          } else {
            const window = rowTextWindow(snapshot, row.title, seedTitles);
            matched = window.length > 0 && textShowsExpected(field, expectedRaw, window);
            actual = matched ? expectedDisplay : window.trim().slice(0, 180) || "row not rendered";
            renderedVia = "text";
          }
        }
        add({
          id: `accept-derived-${row.entityKey}-${safeKeyPart(row.key || row.title)}-${fieldKey}`,
          kind: "derived-field",
          target: `derived:${row.entityKey}:${row.key || row.title}:${fieldKey}`,
          pageKey: selected.page?.key,
          path: selected.page?.path,
          component: `Entity ${row.entityKey} ${field.label}`,
          expectation: `Derived field "${field.label}" (${row.entityKey}.${fieldKey}) matches the App Spec rule result for row "${row.title}"`,
          ok: matched,
          expected: `${field.label} = ${expectedDisplay} for "${row.title}" (rule ${ruleLabel})`,
          actual,
          message: matched
            ? undefined
            : `Derived field "${field.label}" (${row.entityKey}.${fieldKey}) for row "${row.title}" should render "${expectedDisplay}" from rule ${ruleLabel}, but ${renderedVia === "table" ? `rendered value was "${actual ?? ""}"` : `the row text did not show that value (${actual ?? "missing"})`}.`,
          recommendation: `Evaluate rule(s) ${ruleLabel} when seeding/rendering ${row.entityKey} and display ${field.label} = ${expectedDisplay} for "${row.title}".`,
          verification: `Re-capture /orgs/<orgId>/app/${row.entityKey} and confirm "${row.title}" shows ${field.label} = ${expectedDisplay}.`,
        });
      }
    }

    // Select options / rendered table cells never show obsolete persisted values.
    const obsoleteFromSpec = deriveObsoleteOptionValues(previousSpec, required, effective);
    const obsoleteByEntity = new Map<string, { fieldKey: string; field: AppField; value: string; source: string }[]>();
    const addObsolete = (
      entityKey: string,
      field: AppField,
      value: string,
      source: string
    ): void => {
      const list = obsoleteByEntity.get(entityKey) ?? [];
      if (!list.some((item) => item.fieldKey === field.key && item.value === value)) {
        list.push({ fieldKey: field.key, field, value, source });
      }
      obsoleteByEntity.set(entityKey, list);
    };
    for (const item of obsoleteFromSpec) {
      addObsolete(item.entityKey, item.field, item.value, "removed App Spec option");
    }
    for (const row of projectedSeedRows) {
      for (const item of row.obsoleteSelectValues) {
        addObsolete(row.entityKey, item.field, item.value, "persisted value no longer in options");
      }
    }
    const reportedObsolete = new Set<string>();
    for (const entityKey of entityKeys) {
      const entity = effectiveEntities.get(entityKey) ?? requiredEntities.get(entityKey);
      if (!entity) continue;
      const selected = getEntityPage(entityKey, `entity ${entityKey}`);
      if (!selected.snapshot) continue;
      const snapshot = selected.snapshot;
      const fields = entity.fields.filter(
        (field) => field.type === "select" || field.type === "multi_select"
      );
      const fieldByLabel = new Map<string, AppField>();
      for (const field of fields) {
        fieldByLabel.set(normalizeLabel(field.label), field);
        fieldByLabel.set(normalizeLabel(field.key), field);
      }
      const allowedFor = (field: AppField): string[] =>
        Array.isArray(field.options) ? field.options : [];

      const reportObsolete = (
        field: AppField,
        value: string,
        where: string
      ): void => {
        const allowed = allowedFor(field);
        if (allowed.includes(value)) return;
        const dedupeKey = `${entityKey}\u0000${field.key}\u0000${value}`;
        if (reportedObsolete.has(dedupeKey)) return;
        reportedObsolete.add(dedupeKey);
        add({
          id: `accept-obsolete-select-${entityKey}-${field.key}-${safeKeyPart(value)}`,
          kind: "select-option",
          target: `select:${entityKey}.${field.key}`,
          pageKey: selected.page?.key,
          path: selected.page?.path,
          component: `Entity ${entityKey} ${field.label}`,
          expectation: `Select field "${entityKey}.${field.label}" never renders obsolete value "${value}"`,
          ok: false,
          expected: `Only current App Spec options render for ${entityKey}.${field.key}${allowed.length > 0 ? ` (${allowed.join(", ")})` : ""}; obsolete persisted values are hidden`,
          actual: value,
          message: `Select field "${entityKey}.${field.key}" (${field.label}) rendered obsolete value "${value}" ${where}; allowed options are ${allowed.length > 0 ? allowed.join(", ") : "(none)"}.`,
          recommendation: `Hide/filter records with obsolete ${field.key} values and never offer "${value}" as an option; keep stored data non-destructively.`,
          verification: `Re-capture /orgs/<orgId>/app/${entityKey} and confirm "${value}" is absent from cells and select options.`,
        });
      };

      // Structured table cells mapped to select fields.
      for (const table of snapshot.tables ?? []) {
        const columnFields = new Map<number, AppField>();
        table.headers.forEach((header, index) => {
          const field = fieldByLabel.get(normalizeLabel(header));
          if (field) columnFields.set(index, field);
        });
        for (const row of table.rows) {
          for (const [index, field] of columnFields) {
            const rawCell = normalizeWhitespace(row[index] ?? "");
            if (rawCell.length === 0 || rawCell === "—" || rawCell === "-") continue;
            const values =
              field.type === "multi_select"
                ? rawCell
                    .split(/\s*,\s*/)
                    .map((part) => part.trim())
                    .filter(Boolean)
                : [rawCell];
            for (const value of values) {
              const allowed = allowedFor(field);
              if (!allowed.includes(value)) {
                reportObsolete(field, value, `in table column "${field.label}"`);
              }
            }
          }
        }
      }

      // Rendered select controls and their <option> values.
      for (const select of snapshot.selects ?? []) {
        const labelKey = normalizeLabel(select.label ?? select.name ?? "");
        const field = fieldByLabel.get(labelKey);
        if (!field) continue;
        const allowed = allowedFor(field);
        const placeholderTexts = new Set(["select…", "select...", "none", "unassigned", ""]);
        for (const option of select.options) {
          const value = option.value.trim();
          const optionText = normalizeWhitespace(option.text);
          if (value === "") continue;
          if (!allowed.includes(value)) {
            reportObsolete(field, value, `as a select option (${optionText || value})`);
          } else if (
            optionText.length > 0 &&
            !placeholderTexts.has(optionText.toLowerCase()) &&
            !allowed.includes(optionText)
          ) {
            reportObsolete(field, optionText, `as a select option label`);
          }
        }
        const selectedValue = (select.value ?? "").trim();
        if (selectedValue.length > 0 && !allowed.includes(selectedValue)) {
          reportObsolete(field, selectedValue, `as the selected value`);
        }
      }

      // Obsolete values derived from previous/removed spec options or
      // invalid persisted seed rows: guarded text check for flat snapshots
      // (structured snapshots already validate every cell/option above).
      const flat = (snapshot.tables ?? []).length === 0 && (snapshot.selects ?? []).length === 0;
      for (const item of obsoleteByEntity.get(entityKey) ?? []) {
        if (snapshotHasStandaloneValue(snapshot, item.value)) {
          reportObsolete(item.field, item.value, `in rendered page content (${item.source})`);
        } else if (flat && snapshot.text) {
          const re = new RegExp(
            `(^|[^a-z0-9_])${escapeRegExp(item.value.toLowerCase())}([^a-z0-9_]|$)`,
            "i"
          );
          if (re.test(snapshot.text)) {
            reportObsolete(item.field, item.value, `in rendered page text (${item.source})`);
          }
        }
      }
    }

    // Required dashboard cards and dashboard names are rendered.
    if (required.dashboards.length > 0) {
      const dashPage = primaryPage(pageList.filter((page) => isDashboardPage(page)));
      if (dashPage) {
        const snapshot = ensureSnapshot(dashPage, "app dashboard");
        if (snapshot) {
          const allText = snapshotAllText(snapshot);
          for (const dashboard of required.dashboards) {
            const visible =
              allText.toLowerCase().includes(dashboard.name.toLowerCase()) ||
              (snapshot.tabs ?? []).some((tab) => tab.text.toLowerCase() === dashboard.name.toLowerCase());
            add({
              id: `accept-dashboard-${dashboard.key}`,
              kind: "dashboard",
              target: `dashboard:${dashboard.key}`,
              pageKey: dashPage.key,
              path: dashPage.path,
              component: `Dashboard ${dashboard.name}`,
              expectation: `Required dashboard "${dashboard.name}" is rendered on the app dashboard`,
              ok: visible,
              expected: `Dashboard "${dashboard.name}" rendered`,
              actual: visible ? "visible" : "not visible",
              message: visible
                ? undefined
                : `Required dashboard "${dashboard.name}" (${dashboard.key}) is not rendered on the app dashboard page.`,
              recommendation: `Render dashboard "${dashboard.name}" from the App Spec.`,
            });
          }
          const firstDashboard = required.dashboards[0]!;
          for (const card of firstDashboard.cards) {
            const visible = allText.toLowerCase().includes(card.title.toLowerCase());
            add({
              id: `accept-dashboard-card-${firstDashboard.key}-${card.key}`,
              kind: "dashboard",
              target: `dashboard:${firstDashboard.key}.card:${card.key}`,
              pageKey: dashPage.key,
              path: dashPage.path,
              component: `Dashboard card ${card.title}`,
              expectation: `Required dashboard card "${card.title}" (${card.key}) is rendered on dashboard "${firstDashboard.name}"`,
              ok: visible,
              expected: `Card "${card.title}" visible on dashboard "${firstDashboard.name}"`,
              actual: visible ? "visible" : "not visible",
              message: visible
                ? undefined
                : `Required dashboard card "${card.title}" (${card.key}) is not rendered on dashboard "${firstDashboard.name}".`,
              recommendation: `Render card "${card.key}" ("${card.title}") from the App Spec dashboard.`,
            });
          }
        }
      }
    }

    // Required entity view columns are rendered.
    for (const entity of required.entities) {
      const selected = getEntityPage(entity.key, `entity ${entity.key}`);
      if (!selected.snapshot) continue;
      const snapshot = selected.snapshot;
      const expectedFields = expectedColumnFields(entity);
      if (expectedFields.length === 0) continue;
      const view = activeViewForEntity(entity);
      const tables = snapshot.tables ?? [];
      const headers = tables.flatMap((table) => table.headers);
      const allText = snapshotAllText(snapshot).toLowerCase();
      for (const field of expectedFields) {
        const headerPresent =
          headers.length > 0
            ? headers.some((header) => normalizeLabel(header) === normalizeLabel(field.label))
            : false;
        const textPresent = allText.includes(field.label.toLowerCase());
        const ok = headerPresent || (headers.length === 0 && textPresent);
        add({
          id: `accept-column-${entity.key}-${view.key}-${field.key}`,
          kind: "column",
          target: `column:${entity.key}.${view.key}.${field.key}`,
          pageKey: selected.page?.key,
          path: selected.page?.path,
          component: `Entity ${entity.key} table`,
          expectation: `Required column "${field.label}" for entity "${entity.key}" view "${view.key}" is rendered`,
          ok,
          expected: `Rendered column "${field.label}" in entity ${entity.key} view ${view.key} (${view.type})`,
          actual: headerPresent ? "visible header" : headers.length > 0 ? "missing header" : ok ? "label visible" : "not visible",
          message: ok
            ? undefined
            : `Required column "${field.label}" (${entity.key}.${field.key}) for view "${view.key}" (${view.type}) is missing from the rendered table/page.`,
          recommendation: `Render view column "${field.key}" (${field.label}) in entity ${entity.key} view ${view.key}.`,
          verification: `Re-capture /orgs/<orgId>/app/${entity.key} and confirm the "${field.label}" column is visible.`,
        });
      }
    }

    // Required navigation entries are rendered; obsolete entity nav links are absent.
    const allSnapshots = pageList
      .map((page) => page.snapshot)
      .filter((snapshot): snapshot is CapturePageSnapshot => !!snapshot);
    const allLinks = allSnapshots.flatMap((snapshot) => snapshot.links ?? []);
    const allRenderedText = allSnapshots.map((snapshot) => snapshotAllText(snapshot)).join("\n");
    const navItems = required.navigation;
    if (navItems.length > 0) {
      for (const item of navItems) {
        let rendered = false;
        let actual = "not visible";
        if (allLinks.length > 0) {
          const entityPattern = new RegExp(
            `(?:^|/)app/${escapeRegExp(item.entity)}/?$`
          );
          rendered = allLinks.some((link) => {
            const textMatch = link.text.toLowerCase().includes(item.label.toLowerCase());
            let path = link.href.split(/[?#]/)[0] ?? "";
            if (/^[a-z][a-z0-9+.-]*:\/\//i.test(link.href)) {
              try {
                path = new URL(link.href).pathname;
              } catch {
                // keep raw
              }
            }
            const hrefMatch = entityPattern.test(path);
            return textMatch && hrefMatch;
          });
          if (!rendered) {
            const labelOnly = allLinks.some((link) =>
              link.text.toLowerCase().includes(item.label.toLowerCase())
            );
            const hrefOnly = allLinks.some((link) => {
              let path = link.href.split(/[?#]/)[0] ?? "";
              if (/^[a-z][a-z0-9+.-]*:\/\//i.test(link.href)) {
                try {
                  path = new URL(link.href).pathname;
                } catch {
                  // keep raw
                }
              }
              return new RegExp(`(?:^|/)app/${escapeRegExp(item.entity)}/?$`).test(path);
            });
            actual = labelOnly
              ? "label present but link target missing/mismatched"
              : hrefOnly
                ? "link target present but label missing"
                : "not visible";
          }
        } else {
          rendered = allRenderedText.toLowerCase().includes(item.label.toLowerCase());
          actual = rendered ? "label visible" : "not visible";
        }
        add({
          id: `accept-nav-${safeKeyPart(item.entity)}-${safeKeyPart(item.label)}`,
          kind: "navigation",
          target: `navigation:${item.entity}`,
          component: "App navigation",
          expectation: `Required navigation entry "${item.label}" (entity ${item.entity}) is rendered`,
          ok: rendered,
          expected: `Navigation link "${item.label}" leading to /app/${item.entity}`,
          actual,
          message: rendered
            ? undefined
            : `Required navigation entry "${item.label}" (entity "${item.entity}") is missing from the rendered navigation.`,
          recommendation: `Render navigation item "${item.label}" linking to /orgs/<orgId>/app/${item.entity}.`,
          verification: `Re-capture the app and confirm navigation shows "${item.label}" linking to entity ${item.entity}.`,
        });
      }
    }
    if (allLinks.length > 0) {
      const effectiveEntityKeys = new Set(effective.entities.map((entity) => entity.key));
      const reportedStale = new Set<string>();
      for (const link of allLinks) {
        let path = link.href.split(/[?#]/)[0] ?? "";
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(link.href)) {
          try {
            path = new URL(link.href).pathname;
          } catch {
            // keep raw
          }
        }
        const match = path.match(/\/app\/([^/]+)\/?$/);
        if (!match) continue;
        const target = decodeSegment(match[1]!);
        if (effectiveEntityKeys.has(target)) continue;
        const key = `${target}\u0000${link.href}`;
        if (reportedStale.has(key)) continue;
        reportedStale.add(key);
        add({
          id: `accept-stale-nav-${safeKeyPart(target)}`,
          kind: "workflow-removal",
          target: `navigation:${target}`,
          component: "App navigation",
          expectation: `No navigation entry points to removed entity "${target}"`,
          ok: false,
          expected: `No link to removed entity ${target}`,
          actual: link.href,
          message: `Rendered navigation still links to removed entity "${target}" (${link.href}).`,
          recommendation: `Remove obsolete navigation/link UI for entity "${target}".`,
        });
      }
    }

    // Removed workflow/status UI is absent.
    const obsoleteWorkflowLabels = deriveObsoleteWorkflowLabels(previousSpec, effective);
    for (const entity of effective.entities) {
      const selected = getEntityPage(entity.key, `entity ${entity.key}`);
      if (!selected.snapshot) continue;
      const snapshot = selected.snapshot;
      const hasWorkflow = !!entity.workflow;
      const statusField = entity.fields.find(
        (field) =>
          field.key === "status" || normalizeLabel(field.label) === "status"
      );
      if (!hasWorkflow) {
        const expectedHeaders = new Set(
          expectedColumnFields(entity).map((field) => normalizeLabel(field.label))
        );
        expectedHeaders.add("name");
        for (const table of snapshot.tables ?? []) {
          for (const header of table.headers) {
            if (normalizeLabel(header) !== "status") continue;
            if (expectedHeaders.has("status")) continue;
            add({
              id: `accept-removed-status-column-${entity.key}`,
              kind: "workflow-removal",
              target: `entity:${entity.key}.status-column`,
              pageKey: selected.page?.key,
              path: selected.page?.path,
              component: `Entity ${entity.key} table`,
              expectation: `Removed workflow/status column is absent from entity "${entity.key}"`,
              ok: false,
              expected: `No Status column on entity ${entity.key} (workflow removed from App Spec)`,
              actual: "Status column rendered",
              message: `Entity "${entity.key}" still renders a Status column even though its workflow was removed from the App Spec.`,
              recommendation: `Remove the workflow status column/badges for entity "${entity.key}".`,
            });
          }
        }
        if (!statusField) {
          for (const select of snapshot.selects ?? []) {
            const label = normalizeLabel(select.label ?? select.name ?? "");
            if (label === "status") {
              add({
                id: `accept-removed-status-control-${entity.key}`,
                kind: "workflow-removal",
                target: `entity:${entity.key}.status-control`,
                pageKey: selected.page?.key,
                path: selected.page?.path,
                component: `Entity ${entity.key} form`,
                expectation: `Removed Status field/control is absent from entity "${entity.key}"`,
                ok: false,
                expected: `No Status field/control on entity ${entity.key}`,
                actual: "Status select rendered",
                message: `Entity "${entity.key}" still renders a Status form control even though no status field/workflow exists in the App Spec.`,
                recommendation: `Remove the obsolete Status control from entity "${entity.key}".`,
              });
            }
          }
          const text = snapshot.text || "";
          if (/\bstatus\b/i.test(text) && !/status/i.test(entity.name) && !/status/i.test(entity.pluralName)) {
            add({
              id: `accept-removed-status-text-${entity.key}`,
              kind: "workflow-removal",
              target: `entity:${entity.key}.status-ui`,
              pageKey: selected.page?.key,
              path: selected.page?.path,
              component: `Entity ${entity.key} page`,
              expectation: `Removed workflow/status UI is absent from entity "${entity.key}"`,
              ok: false,
              expected: `No "Status" UI on entity ${entity.key} (no status field/workflow)`,
              actual: "Status UI text rendered",
              message: `Entity "${entity.key}" page still renders "Status" UI text even though no status field/workflow exists in the App Spec.`,
              recommendation: `Remove stale Status UI from entity "${entity.key}".`,
            });
          }
        }
      }
      if (obsoleteWorkflowLabels.length > 0) {
        const snapshotText = snapshotAllText(snapshot);
        for (const label of obsoleteWorkflowLabels) {
          const re = new RegExp(
            `(^|[^a-z0-9_])${escapeRegExp(label.toLowerCase()).replace(/\\ /g, "\\s+")}([^a-z0-9_]|$)`,
            "i"
          );
          if (!re.test(snapshotText)) continue;
          add({
            id: `accept-removed-workflow-${entity.key}-${safeKeyPart(label)}`,
            kind: "workflow-removal",
            target: `entity:${entity.key}.workflow-state:${label}`,
            pageKey: selected.page?.key,
            path: selected.page?.path,
            component: `Entity ${entity.key} workflow UI`,
            expectation: `Removed workflow state "${label}" is not rendered on entity "${entity.key}"`,
            ok: false,
            expected: `No removed workflow badge "${label}"`,
            actual: label,
            message: `Entity "${entity.key}" still renders removed workflow status "${label}".`,
            recommendation: `Remove removed workflow status badges/labels ("${label}") from the UI.`,
          });
        }
      }
    }
  }

  const ok = failures.length === 0;
  const summary = ok
    ? renderedChecked
      ? `acceptance checks passed (${checks.length} checks)`
      : `acceptance spec checks passed (${checks.length} checks; rendered evidence not provided by injected capture)`
    : `acceptance checks failed (${failures.length}): ${failures
        .slice(0, 5)
        .map((failure) => failure.message)
        .join(" | ")}${failures.length > 5 ? ` | +${failures.length - 5} more` : ""}`;
  return {
    ok,
    applicable: true,
    renderedChecked,
    checks,
    failures,
    summary,
  };
}
