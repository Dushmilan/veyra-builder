import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  verifyDecisionState,
  type DecisionStateDocument,
  type VerificationResult,
} from "./decision-state-verifier";
import { canonicalJson } from "./decision-state-primitives";

/**
 * Minimal RFC 6902 JSON Patch processor for declarative R-005 fixtures.
 * Supports add, remove, replace, copy, move, test operations on JSON values
 * using RFC 6901 JSON Pointer paths.
 */

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

export function parseJsonPointer(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) throw new Error(`invalid JSON Pointer ${JSON.stringify(path)}`);
  return path.slice(1).split("/").map(decodePointerSegment);
}

function arrayIndex(segment: string, length: number, allowEnd: boolean): number {
  if (segment === "-") {
    if (!allowEnd) throw new Error("array '-' index only valid for add");
    return length;
  }
  if (!/^(0|[1-9][0-9]*)$/.test(segment)) {
    throw new Error(`invalid array index ${JSON.stringify(segment)}`);
  }
  const index = Number(segment);
  if (allowEnd ? index > length : index >= length) {
    throw new Error(`array index ${index} out of bounds for length ${length}`);
  }
  return index;
}

function parentContainer(root: unknown, tokens: string[]): { parent: unknown; key: string } {
  if (tokens.length === 0) throw new Error("cannot access parent of document root");
  let current: unknown = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i];
    if (Array.isArray(current)) {
      current = current[arrayIndex(token, current.length, false)];
    } else if (current !== null && typeof current === "object") {
      const record = current as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, token)) {
        throw new Error(`missing JSON Pointer path segment ${JSON.stringify(token)}`);
      }
      current = record[token];
    } else {
      throw new Error(`cannot traverse non-container at segment ${JSON.stringify(token)}`);
    }
  }
  return { parent: current, key: tokens[tokens.length - 1] };
}

export function getJsonPointer(root: unknown, path: string): unknown {
  const tokens = parseJsonPointer(path);
  let current: unknown = root;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      current = current[arrayIndex(token, current.length, false)];
    } else if (current !== null && typeof current === "object") {
      const record = current as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, token)) {
        throw new Error(`missing JSON Pointer path ${JSON.stringify(path)}`);
      }
      current = record[token];
    } else {
      throw new Error(`cannot read path ${JSON.stringify(path)}`);
    }
  }
  return current;
}

function addAt(root: unknown, path: string, value: unknown): void {
  const tokens = parseJsonPointer(path);
  if (tokens.length === 0) throw new Error("root replacement via add not supported");
  const { parent, key } = parentContainer(root, tokens);
  if (Array.isArray(parent)) {
    const index = arrayIndex(key, parent.length, true);
    parent.splice(index, 0, cloneJson(value));
  } else if (parent !== null && typeof parent === "object") {
    (parent as Record<string, unknown>)[key] = cloneJson(value);
  } else {
    throw new Error(`cannot add at non-container path ${JSON.stringify(path)}`);
  }
}

function removeAt(root: unknown, path: string): void {
  const tokens = parseJsonPointer(path);
  if (tokens.length === 0) throw new Error("cannot remove document root");
  const { parent, key } = parentContainer(root, tokens);
  if (Array.isArray(parent)) {
    const index = arrayIndex(key, parent.length, false);
    parent.splice(index, 1);
  } else if (parent !== null && typeof parent === "object") {
    const record = parent as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new Error(`remove path not found ${JSON.stringify(path)}`);
    }
    delete record[key];
  } else {
    throw new Error(`cannot remove at non-container path ${JSON.stringify(path)}`);
  }
}

function replaceAt(root: unknown, path: string, value: unknown): void {
  const tokens = parseJsonPointer(path);
  if (tokens.length === 0) throw new Error("root replacement via replace not supported");
  const { parent, key } = parentContainer(root, tokens);
  if (Array.isArray(parent)) {
    const index = arrayIndex(key, parent.length, false);
    parent[index] = cloneJson(value);
  } else if (parent !== null && typeof parent === "object") {
    const record = parent as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new Error(`replace path not found ${JSON.stringify(path)}`);
    }
    record[key] = cloneJson(value);
  } else {
    throw new Error(`cannot replace at non-container path ${JSON.stringify(path)}`);
  }
}

export interface JsonPatchOperation {
  op: "add" | "remove" | "replace" | "copy" | "move" | "test";
  path: string;
  value?: unknown;
  from?: string;
}

export function applyJsonPatch<T>(input: T, patch: readonly JsonPatchOperation[]): T {
  const root = cloneJson(input) as unknown;
  for (const operation of patch) {
    switch (operation.op) {
      case "add":
        addAt(root, operation.path, operation.value);
        break;
      case "remove":
        removeAt(root, operation.path);
        break;
      case "replace":
        replaceAt(root, operation.path, operation.value);
        break;
      case "copy": {
        if (!operation.from) throw new Error("copy operation requires from");
        const value = getJsonPointer(root, operation.from);
        addAt(root, operation.path, value);
        break;
      }
      case "move": {
        if (!operation.from) throw new Error("move operation requires from");
        const value = cloneJson(getJsonPointer(root, operation.from));
        removeAt(root, operation.from);
        addAt(root, operation.path, value);
        break;
      }
      case "test": {
        const actual = getJsonPointer(root, operation.path);
        if (canonicalJson(actual) !== canonicalJson(operation.value)) {
          throw new Error(`test operation failed at ${operation.path}`);
        }
        break;
      }
      default:
        throw new Error(`unsupported JSON Patch op ${JSON.stringify((operation as { op?: unknown }).op)}`);
    }
  }
  return root as T;
}

export interface R005FixtureCase {
  id: string;
  source: string;
  description: string;
  clauses: string[];
  patch: JsonPatchOperation[];
  expected: {
    verdict: "admit" | "refuse";
    state: "verified_complete" | "invalid" | "unrecorded";
    admitted: boolean;
    primaryReason: string | null;
    requiredReasonClasses: string[];
    notes?: string;
  };
}

export interface R005FixtureFile {
  fixtureVersion: string;
  base: string;
  patchFormat: string;
  synthetic: boolean;
  cases: R005FixtureCase[];
}

export interface R005FixtureCaseOutcome {
  id: string;
  expected: R005FixtureCase["expected"];
  result: VerificationResult;
  passed: boolean;
  problems: string[];
  extraReasonClasses: string[];
}

export interface R005FixtureConformanceSummary {
  fixtureCount: number;
  passed: number;
  failed: number;
  outcomes: R005FixtureCaseOutcome[];
}

export function loadR005Fixtures(rootDir: string = process.cwd()): {
  base: DecisionStateDocument;
  cases: R005FixtureCase[];
} {
  const dir = join(rootDir, "docs/experiments/R-005-fixtures");
  const base = JSON.parse(readFileSync(join(dir, "base.json"), "utf8")) as DecisionStateDocument;
  const caseFile = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8")) as {
    cases: R005FixtureCase[];
  };
  return { base, cases: caseFile.cases };
}

export function runR005FixtureConformance(rootDir: string = process.cwd()): R005FixtureConformanceSummary {
  const { base, cases } = loadR005Fixtures(rootDir);
  const outcomes: R005FixtureCaseOutcome[] = [];
  for (const fixtureCase of cases) {
    const document = applyJsonPatch(base, fixtureCase.patch);
    const result = verifyDecisionState(document, {
      mode: "fixture",
      fixtureBaseline: base,
    });
    const problems: string[] = [];
    const expected = fixtureCase.expected;
    if (result.verdict !== expected.verdict) {
      problems.push(`verdict expected ${expected.verdict} got ${result.verdict}`);
    }
    if (result.state !== expected.state) {
      problems.push(`state expected ${expected.state} got ${result.state}`);
    }
    if (result.admitted !== expected.admitted) {
      problems.push(`admitted expected ${expected.admitted} got ${result.admitted}`);
    }
    if (result.primaryReason !== expected.primaryReason) {
      problems.push(`primaryReason expected ${expected.primaryReason} got ${result.primaryReason}`);
    }
    for (const required of expected.requiredReasonClasses) {
      if (!result.reasonClasses.includes(required as never)) {
        problems.push(`missing required reason ${required}`);
      }
    }
    const extraReasonClasses = result.reasonClasses.filter(
      (reason) => !expected.requiredReasonClasses.includes(reason),
    );
    if (expected.verdict === "admit" && result.reasonClasses.length > 0) {
      problems.push(`admit case emitted reasons ${result.reasonClasses.join(",")}`);
    }
    outcomes.push({
      id: fixtureCase.id,
      expected,
      result,
      passed: problems.length === 0,
      problems,
      extraReasonClasses,
    });
  }
  return {
    fixtureCount: cases.length,
    passed: outcomes.filter((o) => o.passed).length,
    failed: outcomes.filter((o) => !o.passed).length,
    outcomes,
  };
}
