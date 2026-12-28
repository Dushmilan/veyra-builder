import type { StateRecord, StateSnapshot } from "./contracts";

export interface StateReadContext {
  organizationId: string;
  datasetIdentity: string | null;
  capturedAt?: string;
}

/**
 * Evaluator-owned read-only view of persisted application state. Connectors
 * translate domain entity ids to storage representations; scenarios never
 * contain SQL or table names.
 */
export interface StateConnector {
  readonly name: string;
  readonly version: string;
  unsupportedEntities(entities: string[]): string[];
  read(entities: string[], context: StateReadContext): Promise<StateSnapshot>;
}

function sortRecords(records: StateRecord[]): StateRecord[] {
  return [...records].sort((a, b) => {
    const entity = a.entity.localeCompare(b.entity);
    return entity !== 0 ? entity : a.id.localeCompare(b.id);
  });
}

/** Deterministic in-memory connector for contract, oracle and orchestration tests. */
export class InMemoryStateConnector implements StateConnector {
  readonly name = "in-memory-state";
  readonly version = "1";
  private readonly records: StateRecord[];

  constructor(records: StateRecord[] = []) {
    this.records = records.map((record) => ({ ...record, data: structuredClone(record.data) }));
  }

  setRecords(records: StateRecord[]): void {
    this.records.length = 0;
    for (const record of records) this.records.push({ ...record, data: structuredClone(record.data) });
  }

  unsupportedEntities(): string[] {
    return [];
  }

  async read(entities: string[], context: StateReadContext): Promise<StateSnapshot> {
    const allow = new Set(entities);
    return {
      schema: "veyra-application-state-1",
      datasetIdentity: context.datasetIdentity,
      capturedAt: context.capturedAt ?? new Date().toISOString(),
      records: sortRecords(
        this.records
          .filter((record) => allow.has(record.entity))
          .map((record) => ({ ...record, data: structuredClone(record.data) }))
      ),
    };
  }
}

export type StateSqlQuery = (
  sql: string,
  params: unknown[]
) => Promise<Array<Record<string, unknown>>>;

export interface AppRecordsConnectorOptions {
  query: StateSqlQuery;
  organizationId: string;
  /** Domain entity id -> App Spec entity key. */
  entityKeyByDomainId: Record<string, string>;
  /** Optional domain field key -> App Spec field key, per domain entity. */
  fieldKeyByDomainId?: Record<string, Record<string, string>>;
}

/**
 * Read-only App Spec v1 connector over the protected runtime's persisted
 * app_records contract. The caller must provide a read-only database session;
 * this module never writes application state.
 */
export function createAppRecordsStateConnector(options: AppRecordsConnectorOptions): StateConnector {
  const domainByAppKey = new Map<string, string>();
  for (const [domainId, appKey] of Object.entries(options.entityKeyByDomainId)) {
    domainByAppKey.set(appKey, domainId);
  }
  const supported = new Set(Object.keys(options.entityKeyByDomainId));

  return {
    name: "app-spec-app-records",
    version: "1",
    unsupportedEntities(entities: string[]): string[] {
      return entities.filter((entity) => !supported.has(entity));
    },
    async read(entities: string[], context: StateReadContext): Promise<StateSnapshot> {
      const unique = [...new Set(entities)];
      const missing = unique.filter((entity) => !supported.has(entity));
      if (missing.length > 0) {
        throw new Error(`state connector has no mapping for entities: ${missing.join(", ")}`);
      }
      if (context.organizationId !== options.organizationId) {
        throw new Error("state read context organization does not match connector configuration");
      }
      const appKeys = unique.map((entity) => options.entityKeyByDomainId[entity]!);
      const rows = await options.query(
        `SELECT id, entity_key, data, deleted_at
           FROM app_records
          WHERE organization_id = ? AND deleted_at IS NULL
            AND entity_key IN (${appKeys.map(() => "?").join(", ")})
          ORDER BY entity_key, id`,
        [options.organizationId, ...appKeys]
      );
      const records: StateRecord[] = [];
      for (const row of rows) {
        const appKey = String(row.entity_key ?? "");
        const entity = domainByAppKey.get(appKey);
        const id = row.id === undefined || row.id === null ? "" : String(row.id);
        if (!entity || !id) continue;
        const rawData = typeof row.data === "string" ? JSON.parse(row.data) : row.data;
        if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) continue;
        const fieldMap = options.fieldKeyByDomainId?.[entity];
        let data = rawData as Record<string, unknown>;
        if (fieldMap) {
          data = {};
          for (const [domainField, appField] of Object.entries(fieldMap)) {
            if (Object.prototype.hasOwnProperty.call(rawData, appField)) {
              data[domainField] = (rawData as Record<string, unknown>)[appField];
            }
          }
        }
        records.push({
          entity,
          id,
          data,
          ...(row.deleted_at ? { deletedAt: String(row.deleted_at) } : {}),
        });
      }
      return {
        schema: "veyra-application-state-1",
        datasetIdentity: context.datasetIdentity,
        capturedAt: context.capturedAt ?? new Date().toISOString(),
        records: sortRecords(records),
      };
    },
  };
}
