import { getDb, runMigrations } from "./db";
import { validateAppSpec, type AppSpec } from "./app-spec";
import {
  diagnoseSetupDataMapping,
  evaluateSeedRowsForCreate,
  formatSeedDiagnostics,
  projectSeedRowsForSpec,
} from "./app-seed";

/**
 * Builder-side customization brief domain: the canonical App Spec v1
 * blueprint (plus the generated customer setup form), immutable brief
 * revisions, and deterministic seed-row derivation.
 *
 * Kept self-contained on purpose: the spec-contract agent owns
 * lib/app-spec.ts, so basic shape validation lives here until integration.
 */

export const SPEC_VERSION = 1 as const;

export const FIELD_TYPES = [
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
export type FieldType = (typeof FIELD_TYPES)[number];

export const SETUP_SCALAR_TYPES = [
  "text",
  "long_text",
  "number",
  "boolean",
  "date",
  "select",
] as const;
export type SetupScalarType = (typeof SETUP_SCALAR_TYPES)[number];

export interface SetupScalarQuestion {
  key: string;
  label: string;
  type: SetupScalarType;
  required?: boolean;
  default?: unknown;
  options?: string[];
  help?: string;
  /** Optional hook to seed one scalar config field on an entity. */
  bind?: { entity: string; field: string };
}

export interface SetupTableColumn {
  key: string;
  label: string;
  /** Target entity field for this column. */
  field: string;
  type: FieldType;
  required?: boolean;
  options?: string[];
}

export interface SetupTableQuestion {
  key: string;
  label: string;
  type: "table";
  entity: string;
  required?: boolean;
  help?: string;
  columns: SetupTableColumn[];
}

export type SetupQuestion = SetupScalarQuestion | SetupTableQuestion;

export interface SetupFormSection {
  key: string;
  title: string;
  description?: string;
  questions: SetupQuestion[];
}

export interface SetupForm {
  sections: SetupFormSection[];
}

export interface AppBlueprint {
  spec: AppSpec;
  setupForm: SetupForm;
}

export type SetupData = Record<string, unknown>;

export interface SeedRow {
  /** Canonical spec entity key. */
  entity: string;
  /** Deterministic key within the entity (pipeline combines with slug for UUIDs). */
  key: string;
  data: Record<string, unknown>;
}

export interface BriefRevision {
  id: number;
  organizationId: number;
  revision: number;
  businessDescription: string;
  visualDirection: string;
  blueprint: AppBlueprint;
  setupData: SetupData;
  seedRows: SeedRow[];
  createdAt: string;
}

export interface BriefRevisionDbRow {
  id: number;
  organization_id: number;
  revision: number;
  business_description: string;
  visual_direction: string;
  blueprint_json: string;
  setup_data_json: string;
  seed_json: string;
  created_at: string;
}

export interface SaveBriefRevisionInput {
  organizationId: number;
  businessDescription?: string;
  visualDirection?: string;
  blueprint: AppBlueprint;
  setupData?: SetupData;
  seedRows?: SeedRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validate the basic blueprint shape and return a normalized copy (missing
 * optional top-level spec arrays default to []). Throws a clear Error whose
 * message lists every shape problem found.
 */
export function assertValidBlueprint(value: unknown): AppBlueprint {
  const errors: string[] = [];
  if (!isRecord(value)) {
    throw new Error("invalid blueprint: expected a JSON object");
  }
  const specRaw = value.spec;
  const setupRaw = value.setupForm;

  if (!isRecord(specRaw)) {
    errors.push("blueprint.spec must be an object");
  } else {
    if (specRaw.specVersion !== SPEC_VERSION) {
      errors.push(
        `blueprint.spec.specVersion must be ${SPEC_VERSION} (got ${JSON.stringify(specRaw.specVersion)})`
      );
    }
    if (!isRecord(specRaw.app)) {
      errors.push("blueprint.spec.app must be an object");
    } else {
      if (typeof specRaw.app.name !== "string" || specRaw.app.name.trim() === "") {
        errors.push("blueprint.spec.app.name must be a non-empty string");
      }
      for (const field of ["tagline", "timezone", "currency"] as const) {
        if (specRaw.app[field] !== undefined && typeof specRaw.app[field] !== "string") {
          errors.push(`blueprint.spec.app.${field} must be a string`);
        }
      }
    }
    if (!Array.isArray(specRaw.entities)) {
      errors.push("blueprint.spec.entities must be an array");
    } else {
      const entityKeys = new Set<string>();
      specRaw.entities.forEach((entity, index) => {
        const where = `blueprint.spec.entities[${index}]`;
        if (!isRecord(entity)) {
          errors.push(`${where} must be an object`);
          return;
        }
        if (!isNonEmptyString(entity.key)) {
          errors.push(`${where}.key must be a non-empty string`);
        } else if (entityKeys.has(entity.key)) {
          errors.push(`${where}.key duplicates entity key ${JSON.stringify(entity.key)}`);
        } else {
          entityKeys.add(entity.key);
        }
        if (!Array.isArray(entity.fields)) {
          errors.push(`${where}.fields must be an array`);
        } else {
          const fieldKeys = new Set<string>();
          entity.fields.forEach((field, fi) => {
            const fwhere = `${where}.fields[${fi}]`;
            if (!isRecord(field)) {
              errors.push(`${fwhere} must be an object`);
              return;
            }
            if (!isNonEmptyString(field.key)) {
              errors.push(`${fwhere}.key must be a non-empty string`);
            } else if (fieldKeys.has(field.key)) {
              errors.push(
                `${fwhere}.key duplicates field key ${JSON.stringify(field.key)} in entity ${JSON.stringify(entity.key)}`
              );
            } else {
              fieldKeys.add(field.key);
            }
            if (
              typeof field.type !== "string" ||
              !(FIELD_TYPES as readonly string[]).includes(field.type)
            ) {
              errors.push(`${fwhere}.type must be one of ${FIELD_TYPES.join(", ")}`);
            }
          });
        }
      });
    }
  }

  if (!isRecord(setupRaw)) {
    errors.push("blueprint.setupForm must be an object");
  } else if (!Array.isArray(setupRaw.sections)) {
    errors.push("blueprint.setupForm.sections must be an array");
  } else {
    const questionKeys = new Set<string>();
    setupRaw.sections.forEach((section, si) => {
      const swhere = `blueprint.setupForm.sections[${si}]`;
      if (!isRecord(section)) {
        errors.push(`${swhere} must be an object`);
        return;
      }
      if (!isNonEmptyString(section.key)) errors.push(`${swhere}.key must be a non-empty string`);
      if (typeof section.title !== "string") errors.push(`${swhere}.title must be a string`);
      if (!Array.isArray(section.questions)) {
        errors.push(`${swhere}.questions must be an array`);
        return;
      }
      section.questions.forEach((question, qi) => {
        const qwhere = `${swhere}.questions[${qi}]`;
        if (!isRecord(question)) {
          errors.push(`${qwhere} must be an object`);
          return;
        }
        if (!isNonEmptyString(question.key)) {
          errors.push(`${qwhere}.key must be a non-empty string`);
        } else if (questionKeys.has(question.key)) {
          errors.push(`${qwhere}.key duplicates question key ${JSON.stringify(question.key)}`);
        } else {
          questionKeys.add(question.key);
        }
        if (typeof question.label !== "string") errors.push(`${qwhere}.label must be a string`);
        if (typeof question.type !== "string") {
          errors.push(`${qwhere}.type must be a string`);
          return;
        }
        if (question.type === "table") {
          if (!isNonEmptyString(question.entity)) {
            errors.push(`${qwhere}.entity must be a non-empty string`);
          }
          if (!Array.isArray(question.columns)) {
            errors.push(`${qwhere}.columns must be an array`);
          } else {
            const colKeys = new Set<string>();
            question.columns.forEach((col, ci) => {
              const cwhere = `${qwhere}.columns[${ci}]`;
              if (!isRecord(col)) {
                errors.push(`${cwhere} must be an object`);
                return;
              }
              if (!isNonEmptyString(col.key)) errors.push(`${cwhere}.key must be a non-empty string`);
              else if (colKeys.has(col.key)) {
                errors.push(`${cwhere}.key duplicates column key ${JSON.stringify(col.key)}`);
              } else {
                colKeys.add(col.key);
              }
              if (typeof col.label !== "string") errors.push(`${cwhere}.label must be a string`);
              if (!isNonEmptyString(col.field)) errors.push(`${cwhere}.field must be a non-empty string`);
              if (
                typeof col.type !== "string" ||
                !(FIELD_TYPES as readonly string[]).includes(col.type)
              ) {
                errors.push(`${cwhere}.type must be one of ${FIELD_TYPES.join(", ")}`);
              }
            });
          }
        } else if (!(SETUP_SCALAR_TYPES as readonly string[]).includes(question.type)) {
          errors.push(`${qwhere}.type must be one of ${SETUP_SCALAR_TYPES.join(", ")} or table`);
        } else if (question.type === "select") {
          if (question.options !== undefined && !Array.isArray(question.options)) {
            errors.push(`${qwhere}.options must be an array`);
          }
        }
        if (question.bind !== undefined) {
          if (
            !isRecord(question.bind) ||
            !isNonEmptyString(question.bind.entity) ||
            !isNonEmptyString(question.bind.field)
          ) {
            errors.push(`${qwhere}.bind must be { entity, field }`);
          }
        }
      });
    });
  }

  if (errors.length > 0) {
    throw new Error(`invalid blueprint: ${errors.join("; ")}`);
  }

  const spec = specRaw as Record<string, unknown>;
  const setup = setupRaw as Record<string, unknown>;
  const rawApp = spec.app as Record<string, unknown>;
  const normalizedSpec = {
    ...spec,
    specVersion: SPEC_VERSION,
    app: {
      name: rawApp.name as string,
      tagline: (rawApp.tagline as string | undefined) ?? "",
      timezone: (rawApp.timezone as string | undefined) ?? "UTC",
      currency: (rawApp.currency as string | undefined) ?? "USD",
      ...(rawApp.theme !== undefined ? { theme: rawApp.theme } : {}),
    },
    entities: spec.entities as unknown as AppSpec["entities"],
    rules: Array.isArray(spec.rules) ? (spec.rules as AppSpec["rules"]) : [],
    dashboards: Array.isArray(spec.dashboards)
      ? (spec.dashboards as AppSpec["dashboards"])
      : [],
    navigation: Array.isArray(spec.navigation)
      ? (spec.navigation as AppSpec["navigation"])
      : [],
  };
  const validated = validateAppSpec(normalizedSpec);
  if (!validated.ok) {
    const details = validated.errors
      .slice(0, 20)
      .map((e) => `blueprint.spec${e.path ? `.${e.path.replace(/^\./, "")}` : ""}: ${e.message}`)
      .join("; ");
    throw new Error(`invalid blueprint: ${details}`);
  }
  const normalized: AppBlueprint = {
    spec: validated.spec,
    setupForm: {
      sections: setup.sections as SetupFormSection[],
    },
  };
  return normalized;
}

/** Non-throwing variant of assertValidBlueprint: returns [] when valid. */
export function blueprintShapeErrors(value: unknown): string[] {
  try {
    assertValidBlueprint(value);
    return [];
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return message
      .replace(/^invalid blueprint:\s*/, "")
      .split("; ")
      .filter(Boolean);
  }
}

function parseJsonColumn<T>(raw: string, column: string, id: number): T {
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    throw new Error(
      `customization brief revision ${id} has invalid ${column}: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export function parseBriefRow(row: BriefRevisionDbRow): BriefRevision {
  const blueprint = assertValidBlueprint(
    parseJsonColumn<unknown>(row.blueprint_json, "blueprint_json", row.id)
  );
  const setupData = parseJsonColumn<unknown>(row.setup_data_json, "setup_data_json", row.id);
  if (!isRecord(setupData)) {
    throw new Error(`customization brief revision ${row.id} has invalid setup_data_json: expected object`);
  }
  const seedRows = parseJsonColumn<unknown>(row.seed_json, "seed_json", row.id);
  if (!Array.isArray(seedRows)) {
    throw new Error(`customization brief revision ${row.id} has invalid seed_json: expected array`);
  }
  return {
    id: row.id,
    organizationId: row.organization_id,
    revision: row.revision,
    businessDescription: row.business_description,
    visualDirection: row.visual_direction ?? "",
    blueprint,
    setupData,
    seedRows: seedRows as SeedRow[],
    createdAt: row.created_at,
  };
}

function latestRow(organizationId: number): BriefRevisionDbRow | undefined {
  return getDb()
    .prepare(
      "SELECT id, organization_id, revision, business_description, visual_direction, blueprint_json, setup_data_json, seed_json, created_at FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision DESC LIMIT 1"
    )
    .get(organizationId) as BriefRevisionDbRow | undefined;
}

export function getBriefRevision(id: number): BriefRevision | null {
  runMigrations();
  const row = getDb()
    .prepare(
      "SELECT id, organization_id, revision, business_description, visual_direction, blueprint_json, setup_data_json, seed_json, created_at FROM customization_brief_revisions WHERE id = ?"
    )
    .get(id) as BriefRevisionDbRow | undefined;
  return row ? parseBriefRow(row) : null;
}

export function getLatestBriefRevision(organizationId: number): BriefRevision | null {
  runMigrations();
  const row = latestRow(organizationId);
  return row ? parseBriefRow(row) : null;
}

/** Revision history, newest revision first. */
export function listBriefRevisions(organizationId: number): BriefRevision[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      "SELECT id, organization_id, revision, business_description, visual_direction, blueprint_json, setup_data_json, seed_json, created_at FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision DESC"
    )
    .all(organizationId) as BriefRevisionDbRow[];
  return rows.map(parseBriefRow);
}

function assertSeedRows(value: unknown): SeedRow[] {
  if (!Array.isArray(value)) throw new Error("invalid seedRows: expected an array");
  value.forEach((row, i) => {
    if (!isRecord(row)) throw new Error(`invalid seedRows[${i}]: expected an object`);
    if (!isNonEmptyString(row.entity)) {
      throw new Error(`invalid seedRows[${i}].entity: expected a non-empty string`);
    }
    if (!isNonEmptyString(row.key)) {
      throw new Error(`invalid seedRows[${i}].key: expected a non-empty string`);
    }
    if (!isRecord(row.data)) throw new Error(`invalid seedRows[${i}].data: expected an object`);
  });
  return value as SeedRow[];
}

/**
 * Normalize brief seed rows from the single source of truth: project onto
 * the blueprint spec, apply create rules/defaults, and fail closed with
 * actionable row diagnostics. Used by both setup-time row derivation and
 * explicit revision saves so brief `seedRows` already contain derived fields.
 */
function normalizeBriefSeedRows(spec: AppSpec, rows: SeedRow[]): SeedRow[] {
  const projected = projectSeedRowsForSpec(rows, spec);
  const evaluated = evaluateSeedRowsForCreate(spec, projected, {
    allowUnresolvedRelations: true,
  });
  if (evaluated.issues.length > 0) {
    const details = evaluated.issues
      .slice(0, 20)
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join("; ");
    throw new Error(`invalid seedRows for blueprint spec: ${details}`);
  }
  return evaluated.rows.map((row) => ({
    entity: row.entity,
    key: row.key,
    data: row.data,
  }));
}

/**
 * Append a new immutable brief revision for an org. The revision number is
 * computed as MAX(revision)+1 inside a single transaction. Omitted optional
 * fields inherit from the latest revision (so saving blueprint edits never
 * drops previously entered setup data); when setupData is supplied without
 * seedRows, seed rows are derived deterministically from the blueprint.
 */
export function saveBriefRevision(input: SaveBriefRevisionInput): BriefRevision {
  runMigrations();
  const blueprint = assertValidBlueprint(input.blueprint);
  const db = getDb();
  const tx = db.transaction(() => {
    const org = db.prepare("SELECT id FROM organizations WHERE id = ?").get(input.organizationId) as
      | { id: number }
      | undefined;
    if (!org) throw new Error(`unknown organization id ${input.organizationId}`);
    const prevRaw = latestRow(input.organizationId);
    const prev = prevRaw ? parseBriefRow(prevRaw) : null;

    const businessDescription =
      input.businessDescription !== undefined
        ? input.businessDescription
        : (prev?.businessDescription ?? "");
    const visualDirection =
      input.visualDirection !== undefined
        ? input.visualDirection
        : (prev?.visualDirection ?? "");
    const setupData = input.setupData !== undefined ? input.setupData : (prev?.setupData ?? {});
    if (!isRecord(setupData)) throw new Error("invalid setupData: expected an object");
    if (input.setupData !== undefined) {
      const setupDiagnostics = diagnoseSetupDataMapping(blueprint, setupData);
      if (setupDiagnostics.length > 0) {
        throw new Error(
          `invalid setupData for blueprint: ${formatSeedDiagnostics(setupDiagnostics).join("; ")}`
        );
      }
    }
    const seedRows =
      input.seedRows !== undefined
        ? normalizeBriefSeedRows(blueprint.spec, assertSeedRows(input.seedRows))
        : input.setupData !== undefined
          ? buildSeedRows(blueprint, setupData)
          : (prev?.seedRows ?? []);

    const nextRevision = (prev?.revision ?? 0) + 1;
    const inserted = db
      .prepare(
        `INSERT INTO customization_brief_revisions
           (organization_id, revision, business_description, visual_direction, blueprint_json, setup_data_json, seed_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING id, organization_id, revision, business_description, visual_direction, blueprint_json, setup_data_json, seed_json, created_at`
      )
      .get(
        input.organizationId,
        nextRevision,
        businessDescription,
        visualDirection,
        JSON.stringify(blueprint),
        JSON.stringify(setupData),
        JSON.stringify(seedRows)
      ) as BriefRevisionDbRow;
    if (input.businessDescription !== undefined) {
      db.prepare(
        "UPDATE customization_projects SET business_description = ? WHERE organization_id = ?"
      ).run(businessDescription, input.organizationId);
    }
    return parseBriefRow(inserted);
  });
  return tx();
}

function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

function coerceColumnValue(type: FieldType, value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (type === "number" || type === "currency") {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed === "") return undefined;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : value;
    }
    return value;
  }
  if (type === "boolean") {
    if (typeof value === "string") {
      const lower = value.trim().toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes") return true;
      if (lower === "false" || lower === "0" || lower === "no") return false;
      if (lower === "") return undefined;
    }
    return value;
  }
  if (type === "multi_select" && typeof value === "string") {
    const parts = value
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    return parts;
  }
  return value;
}

function coerceScalar(type: SetupScalarType, value: unknown): unknown {
  if (type === "number") {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed === "") return undefined;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : value;
    }
    return value;
  }
  if (type === "boolean") {
    if (typeof value === "string") {
      const lower = value.trim().toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes") return true;
      if (lower === "false" || lower === "0" || lower === "no") return false;
      if (lower === "") return undefined;
    }
    return value;
  }
  return value;
}

/**
 * Deterministically map setup-form answers to seed rows:
 * - table questions map each non-empty row via `column.key -> column.field`
 *   on the question's entity, keyed `<questionKey>-<rowIndex+1>`;
 * - scalar questions with `bind` act as defaults for the bound field: when
 *   the entity has table rows the value fills that field on rows that omit
 *   it; with no table rows a standalone row keyed by the question is seeded
 *   only when the bound field satisfies the entity's required fields (never
 *   emit an invalid partial row for an entity with other required fields);
 * - unbound scalars are ignored (they are app config, not seed data).
 * Duplicate `(entity, key)` pairs are dropped (first wins).
 */
export function buildSeedRows(blueprint: AppBlueprint, setupData: SetupData): SeedRow[] {
  const blueprintShape = assertValidBlueprint(blueprint);
  const rows: SeedRow[] = [];
  const seen = new Set<string>();
  const add = (row: SeedRow): void => {
    const id = `${row.entity}\u0000${row.key}`;
    if (seen.has(id)) return;
    seen.add(id);
    rows.push(row);
  };
  const data = isRecord(setupData) ? setupData : {};

  const requiredByEntity = new Map<string, Set<string>>();
  for (const entity of blueprintShape.spec.entities) {
    requiredByEntity.set(
      entity.key,
      new Set(entity.fields.filter((field) => field.required).map((field) => field.key))
    );
  }
  const boundDefaults = new Map<string, Array<{ field: string; value: unknown }>>();
  const boundValueByQuestion = new Map<string, unknown>();
  const tableRowsByQuestion = new Map<
    SetupTableQuestion,
    Array<{ index: number; data: Record<string, unknown> }>
  >();
  const entitiesWithTableRows = new Set<string>();
  const questions = blueprintShape.setupForm.sections.flatMap((section) => section.questions);

  // Pre-pass: collect bound scalar defaults and map non-empty table rows so
  // defaults can be merged into table rows regardless of section order.
  for (const question of questions) {
    const answer = data[question.key];
    if (question.type === "table") {
      const mappedRows: Array<{ index: number; data: Record<string, unknown> }> = [];
      if (Array.isArray(answer)) {
        answer.forEach((rawRow, index) => {
          if (!isRecord(rawRow)) return;
          const mapped: Record<string, unknown> = {};
          for (const column of question.columns) {
            const rawValue =
              rawRow[column.key] !== undefined ? rawRow[column.key] : rawRow[column.field];
            const value = coerceColumnValue(column.type, rawValue);
            if (!isEmptyValue(value)) mapped[column.field] = value;
          }
          if (Object.keys(mapped).length === 0) return;
          mappedRows.push({ index, data: mapped });
        });
      }
      tableRowsByQuestion.set(question, mappedRows);
      if (mappedRows.length > 0) entitiesWithTableRows.add(question.entity);
    } else if (question.bind) {
      const rawAnswer = isEmptyValue(answer) ? question.default : answer;
      if (isEmptyValue(rawAnswer)) continue;
      const value = coerceScalar(question.type, rawAnswer);
      if (isEmptyValue(value)) continue;
      boundValueByQuestion.set(question.key, value);
      const entityDefaults = boundDefaults.get(question.bind.entity) ?? [];
      entityDefaults.push({ field: question.bind.field, value });
      boundDefaults.set(question.bind.entity, entityDefaults);
    }
  }

  for (const question of questions) {
    if (question.type === "table") {
      const mappedRows = tableRowsByQuestion.get(question) ?? [];
      const defaults = boundDefaults.get(question.entity) ?? [];
      for (const row of mappedRows) {
        const rowData = { ...row.data };
        for (const bound of defaults) {
          if (!(bound.field in rowData)) rowData[bound.field] = bound.value;
        }
        add({
          entity: question.entity,
          key: `${question.key}-${row.index + 1}`,
          data: rowData,
        });
      }
    } else if (question.bind) {
      if (!boundValueByQuestion.has(question.key)) continue;
      // When table rows for the entity exist, this bound value was merged
      // into them as a default; a standalone row would duplicate/conflict.
      if (entitiesWithTableRows.has(question.bind.entity)) continue;
      const required = requiredByEntity.get(question.bind.entity);
      if (
        required &&
        [...required].some((fieldKey) => fieldKey !== question.bind!.field)
      ) {
        continue;
      }
      add({
        entity: question.bind.entity,
        key: question.key,
        data: { [question.bind.field]: boundValueByQuestion.get(question.key) },
      });
    }
  }
  return normalizeBriefSeedRows(blueprintShape.spec, rows);
}
