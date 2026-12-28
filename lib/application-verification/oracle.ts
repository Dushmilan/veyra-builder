import { canonicalJson, sha256Hex } from "../learning/util";
import type {
  AssertionResult,
  StateAssertion,
  StateRecord,
  StateSnapshot,
  UnchangedAssertion,
} from "./contracts";

export const ORACLE_VERSION = "application-domain-oracle-1";

export function stateSnapshotDigest(snapshot: StateSnapshot): string {
  return sha256Hex(canonicalJson(snapshot));
}

function shallowEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function recordMatches(record: StateRecord, match: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(match)) {
    if (key === "id") {
      if (record.id !== expected) return false;
      continue;
    }
    if (!hasOwn(record.data, key) || !shallowEqual(record.data[key], expected)) return false;
  }
  return true;
}

export function findRecords(
  snapshot: StateSnapshot,
  entity: string,
  match: Record<string, unknown> = {}
): StateRecord[] {
  return snapshot.records.filter(
    (record) => record.entity === entity && (!record.deletedAt || record.deletedAt === null) && recordMatches(record, match)
  );
}

function recordField(record: StateRecord, field: string): unknown {
  if (field === "id") return record.id;
  return record.data[field];
}

function pass(assertion: StateAssertion, detail?: unknown): AssertionResult {
  return {
    assertionId: assertion.id,
    kind: assertion.kind,
    passed: true,
    description: assertion.description,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function fail(assertion: StateAssertion, detail: unknown): AssertionResult {
  return {
    assertionId: assertion.id,
    kind: assertion.kind,
    passed: false,
    description: assertion.description,
    detail,
  };
}

function evalOne(assertion: StateAssertion, after: StateSnapshot, initial: StateSnapshot | null): AssertionResult {
  switch (assertion.kind) {
    case "entity_exists": {
      const matches = findRecords(after, assertion.entity, assertion.match);
      const expected = assertion.count ?? 1;
      const ok = matches.length >= 1 && (assertion.count === undefined || matches.length === expected);
      return ok
        ? pass(assertion, { count: matches.length })
        : fail(assertion, { expectedCount: expected, actualCount: matches.length, entity: assertion.entity });
    }
    case "entity_absent": {
      const matches = findRecords(after, assertion.entity, assertion.match);
      return matches.length === 0
        ? pass(assertion, { count: 0 })
        : fail(assertion, { expectedCount: 0, actualCount: matches.length, entity: assertion.entity });
    }
    case "record_count": {
      const matches = findRecords(after, assertion.entity, assertion.match ?? {});
      return matches.length === assertion.equals
        ? pass(assertion, { count: matches.length })
        : fail(assertion, { expectedCount: assertion.equals, actualCount: matches.length });
    }
    case "field_equals": {
      const matches = findRecords(after, assertion.entity, assertion.match);
      const ok = matches.length > 0 && matches.every((record) => shallowEqual(recordField(record, assertion.field), assertion.value));
      return ok
        ? pass(assertion, { count: matches.length, field: assertion.field })
        : fail(assertion, {
            entity: assertion.entity,
            field: assertion.field,
            expected: assertion.value,
            actual: matches.map((record) => recordField(record, assertion.field)),
            match: assertion.match,
          });
    }
    case "relationship": {
      const sources = findRecords(after, assertion.entity, assertion.match);
      const targets = findRecords(after, assertion.targetEntity, assertion.targetMatch);
      const targetIds = new Set(targets.map((target) => target.id));
      const ok =
        sources.length > 0 &&
        targets.length > 0 &&
        sources.every((source) => {
          const value = source.data[assertion.field];
          if (Array.isArray(value)) return value.some((item) => targetIds.has(String(item)));
          return value !== undefined && value !== null && targetIds.has(String(value));
        });
      return ok
        ? pass(assertion, { sources: sources.length, targets: targets.length, field: assertion.field })
        : fail(assertion, {
            entity: assertion.entity,
            field: assertion.field,
            sourceCount: sources.length,
            targetCount: targets.length,
            sourceValues: sources.map((source) => source.data[assertion.field]),
          });
    }
    case "workflow_state": {
      const matches = findRecords(after, assertion.entity, assertion.match);
      const ok = matches.length > 0 && matches.every((record) => shallowEqual(recordField(record, assertion.field), assertion.equals));
      return ok
        ? pass(assertion, { state: assertion.equals })
        : fail(assertion, {
            expected: assertion.equals,
            actual: matches.map((record) => recordField(record, assertion.field)),
          });
    }
    case "state_transition": {
      if (!initial) {
        return fail(assertion, { reason: "initial snapshot unavailable" });
      }
      const before = findRecords(initial, assertion.entity, assertion.match);
      const afterRecords = findRecords(after, assertion.entity, assertion.match);
      const fromOk = before.length > 0 && before.every((record) => shallowEqual(recordField(record, assertion.field), assertion.from));
      const toOk = afterRecords.length > 0 && afterRecords.every((record) => shallowEqual(recordField(record, assertion.field), assertion.to));
      return fromOk && toOk
        ? pass(assertion, { from: assertion.from, to: assertion.to })
        : fail(assertion, {
            expected: { from: assertion.from, to: assertion.to },
            before: before.map((record) => recordField(record, assertion.field)),
            after: afterRecords.map((record) => recordField(record, assertion.field)),
          });
    }
    case "unchanged": {
      return evaluateUnchanged(assertion, after, initial);
    }
  }
}

function evaluateUnchanged(
  assertion: UnchangedAssertion,
  after: StateSnapshot,
  initial: StateSnapshot | null
): AssertionResult {
  if (!initial) return fail(assertion, { reason: "initial snapshot unavailable" });
  const before = findRecords(initial, assertion.entity, assertion.match);
  const afterRecords = findRecords(after, assertion.entity, assertion.match);
  const normalize = (record: StateRecord): Record<string, unknown> => {
    if (!assertion.fields) return { id: record.id, data: record.data };
    const data: Record<string, unknown> = {};
    for (const field of assertion.fields) data[field] = record.data[field];
    return { id: record.id, data };
  };
  const beforeById = new Map(before.map((record) => [record.id, canonicalJson(normalize(record))]));
  const afterById = new Map(afterRecords.map((record) => [record.id, canonicalJson(normalize(record))]));
  const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
  const changed: string[] = [];
  for (const id of ids) {
    if (beforeById.get(id) !== afterById.get(id)) changed.push(id);
  }
  return changed.length === 0
    ? pass(assertion, { records: ids.size })
    : fail(assertion, { changedRecordIds: changed });
}

export interface OracleEvaluation {
  results: AssertionResult[];
  ok: boolean;
  failures: AssertionResult[];
}

export function evaluateStateAssertions(
  assertions: StateAssertion[],
  after: StateSnapshot,
  initial: StateSnapshot | null = null
): OracleEvaluation {
  const results = assertions.map((assertion) => evalOne(assertion, after, initial));
  return {
    results,
    ok: results.every((result) => result.passed),
    failures: results.filter((result) => !result.passed),
  };
}

export function changedRecords(
  before: StateSnapshot,
  after: StateSnapshot
): Array<{ entity: string; id: string; before: StateRecord | null; after: StateRecord | null }> {
  const key = (record: StateRecord): string => `${record.entity}\u0000${record.id}`;
  const beforeMap = new Map(before.records.map((record) => [key(record), record]));
  const afterMap = new Map(after.records.map((record) => [key(record), record]));
  const keys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  const changes: Array<{ entity: string; id: string; before: StateRecord | null; after: StateRecord | null }> = [];
  for (const entry of keys) {
    const prev = beforeMap.get(entry) ?? null;
    const next = afterMap.get(entry) ?? null;
    if (!prev || !next || canonicalJson(prev.data) !== canonicalJson(next.data)) {
      changes.push({ entity: prev?.entity ?? next!.entity, id: prev?.id ?? next!.id, before: prev, after: next });
    }
  }
  return changes;
}
