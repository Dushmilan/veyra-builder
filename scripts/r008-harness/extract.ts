/**
 * R-008 deterministic architecture extractor (protocol section 9.1).
 *
 * Pure transform from a generated candidate's parsed app-spec/app.json and
 * seed.json into an architecture signature JSON for scoring against the
 * frozen reference architectures. Never uses changed-file counts or visual
 * output as a quality signal.
 */
import { digestCanonicalJson } from "../../lib/decision-state-primitives";

export const R008_SIGNATURE_SCHEMA_VERSION = "r008-signature-1";

export interface SignatureField {
  key: string;
  label: string | null;
  type: string | null;
  required: boolean;
  options: string[];
  relation: { entity: string | null; multiple: boolean } | null;
  default: unknown;
  constraints: Record<string, unknown> | null;
}

export interface SignatureRelation {
  field: string;
  target: string | null;
  multiple: boolean;
}

export interface SignatureWorkflow {
  field: string;
  initial: string | null;
  states: Array<{ key: string | null; label: string | null; category: string | null }>;
  transitions: Array<{ from: string | null; to: string | null; roles: string[] }>;
}

export interface SignatureView {
  key: string | null;
  name: string | null;
  type: string | null;
  columns: string[];
  groupBy: string | null;
  dateField: string | null;
  filters: unknown[];
  sort: unknown[];
}

export interface SignatureEntity {
  key: string | null;
  name: string | null;
  pluralName: string | null;
  titleField: string | null;
  fields: SignatureField[];
  relations: SignatureRelation[];
  workflow: SignatureWorkflow | null;
  views: SignatureView[];
}

export interface ArchitectureSignature {
  schemaVersion: typeof R008_SIGNATURE_SCHEMA_VERSION;
  source: {
    appSpecSha256: string | null;
    seedSha256: string | null;
    commitSha: string | null;
    baselineSha: string | null;
  };
  meta: Record<string, unknown>;
  app: { name: string | null; tagline: string | null; timezone: string | null; currency: string | null };
  entities: SignatureEntity[];
  rules: Array<Record<string, unknown>>;
  dashboards: Array<Record<string, unknown>>;
  navigation: Array<Record<string, unknown>>;
  seed: {
    totalRows: number;
    byEntity: Record<string, number>;
    rowKeys: Record<string, string[]>;
  };
  pageRoutes: { all: string[]; newRoutes: string[] };
  counts: {
    entities: number;
    fields: number;
    relations: number;
    workflows: number;
    views: number;
    rules: number;
    guardCount: number;
    effectCount: number;
    dashboards: number;
    dashboardCards: number;
    navigationItems: number;
    seedRows: number;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asStringList(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === "string");
}

function digestOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  try {
    return digestCanonicalJson(value);
  } catch {
    return null;
  }
}

function extractField(raw: unknown): SignatureField | null {
  if (!isRecord(raw)) return null;
  const relation = isRecord(raw.relation)
    ? { entity: asString(raw.relation.entity), multiple: raw.relation.multiple === true }
    : null;
  return {
    key: asString(raw.key) ?? "",
    label: asString(raw.label),
    type: asString(raw.type),
    required: raw.required === true,
    options: asStringList(raw.options),
    relation,
    default: raw.default ?? null,
    constraints: isRecord(raw.constraints) ? raw.constraints : null,
  };
}

function extractWorkflow(raw: unknown): SignatureWorkflow | null {
  if (!isRecord(raw)) return null;
  return {
    field: asString(raw.field) ?? "status",
    initial: asString(raw.initial),
    states: asArray(raw.states).map((state) =>
      isRecord(state)
        ? { key: asString(state.key), label: asString(state.label), category: asString(state.category) }
        : { key: null, label: null, category: null }
    ),
    transitions: asArray(raw.transitions).map((transition) =>
      isRecord(transition)
        ? {
            from: asString(transition.from),
            to: asString(transition.to),
            roles: asStringList(transition.roles),
          }
        : { from: null, to: null, roles: [] as string[] }
    ),
  };
}

function extractView(raw: unknown): SignatureView | null {
  if (!isRecord(raw)) return null;
  return {
    key: asString(raw.key),
    name: asString(raw.name),
    type: asString(raw.type),
    columns: asStringList(raw.columns),
    groupBy: asString(raw.groupBy),
    dateField: asString(raw.dateField),
    filters: asArray(raw.filters),
    sort: asArray(raw.sort),
  };
}

function extractEntity(raw: unknown): SignatureEntity | null {
  if (!isRecord(raw)) return null;
  const fields = asArray(raw.fields)
    .map(extractField)
    .filter((field): field is SignatureField => field !== null);
  return {
    key: asString(raw.key),
    name: asString(raw.name),
    pluralName: asString(raw.pluralName),
    titleField: asString(raw.titleField),
    fields,
    relations: fields
      .filter((field) => field.relation !== null)
      .map((field) => ({
        field: field.key,
        target: field.relation?.entity ?? null,
        multiple: field.relation?.multiple ?? false,
      })),
    workflow: extractWorkflow(raw.workflow),
    views: asArray(raw.views)
      .map(extractView)
      .filter((view): view is SignatureView => view !== null),
  };
}

function seedRowsOf(seed: unknown): unknown[] {
  if (Array.isArray(seed)) return seed;
  if (!isRecord(seed)) return [];
  for (const key of ["rows", "datasets", "seedRows", "records"]) {
    if (Array.isArray(seed[key])) return seed[key] as unknown[];
  }
  return [];
}

export interface ExtractSignatureInput {
  appSpec: unknown;
  seed?: unknown;
  meta?: Record<string, unknown>;
  commitSha?: string | null;
  baselineSha?: string | null;
  routeFiles?: string[];
  newRouteFiles?: string[];
}

export function extractArchitectureSignature(input: ExtractSignatureInput): ArchitectureSignature {
  const spec = isRecord(input.appSpec) ? input.appSpec : {};
  const app = isRecord(spec.app) ? spec.app : {};
  const entities = asArray(spec.entities)
    .map(extractEntity)
    .filter((entity): entity is SignatureEntity => entity !== null);
  const rules = asArray(spec.rules).filter(isRecord);
  const dashboards = asArray(spec.dashboards).filter(isRecord);
  const navigation = asArray(spec.navigation).filter(isRecord);

  const rows = seedRowsOf(input.seed ?? null);
  const byEntity: Record<string, number> = {};
  const rowKeys: Record<string, string[]> = {};
  for (const row of rows) {
    const entity =
      isRecord(row) && typeof row.entity === "string"
        ? row.entity
        : isRecord(row) && typeof row.entityKey === "string"
          ? row.entityKey
          : "(unknown)";
    byEntity[entity] = (byEntity[entity] ?? 0) + 1;
    const key = isRecord(row) && typeof row.key === "string" ? row.key : null;
    if (key !== null) (rowKeys[entity] ??= []).push(key);
  }
  for (const entity of Object.keys(rowKeys)) rowKeys[entity] = rowKeys[entity].slice(0, 100);

  const guardCount = rules.reduce((sum, rule) => sum + asArray(rule.guards).length, 0);
  const effectCount = rules.reduce((sum, rule) => sum + asArray(rule.effects).length, 0);
  const dashboardCards = dashboards.reduce((sum, dashboard) => sum + asArray(dashboard.cards).length, 0);

  return {
    schemaVersion: R008_SIGNATURE_SCHEMA_VERSION,
    source: {
      appSpecSha256: digestOf(input.appSpec ?? null),
      seedSha256: digestOf(input.seed ?? null),
      commitSha: input.commitSha ?? null,
      baselineSha: input.baselineSha ?? null,
    },
    meta: input.meta ?? {},
    app: {
      name: asString(app.name),
      tagline: asString(app.tagline),
      timezone: asString(app.timezone),
      currency: asString(app.currency),
    },
    entities,
    rules,
    dashboards,
    navigation,
    seed: { totalRows: rows.length, byEntity, rowKeys },
    pageRoutes: {
      all: input.routeFiles ?? [],
      newRoutes: input.newRouteFiles ?? [],
    },
    counts: {
      entities: entities.length,
      fields: entities.reduce((sum, entity) => sum + entity.fields.length, 0),
      relations: entities.reduce((sum, entity) => sum + entity.relations.length, 0),
      workflows: entities.filter((entity) => entity.workflow !== null).length,
      views: entities.reduce((sum, entity) => sum + entity.views.length, 0),
      rules: rules.length,
      guardCount,
      effectCount,
      dashboards: dashboards.length,
      dashboardCards,
      navigationItems: navigation.length,
      seedRows: rows.length,
    },
  };
}
