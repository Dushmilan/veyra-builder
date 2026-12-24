import { canonicalJson, hashJson, type RepairAuthStatus } from "./agent-trace";

/**
 * Deterministic structural diff for App Blueprints plus repair authorization
 * checking (observability Phase 2).
 *
 * Repairs replace the full blueprint (the harness has no merge/authorization
 * layer), so the trace contract records exactly what changed between the
 * audited blueprint and the repair output and whether those changes fall
 * within the reported fidelity findings (or are required dependent cleanups
 * of references to a removed entity/field).
 */

export interface DependencyRef {
  /** Canonical blueprint path of the referencing node. */
  from: string;
  kind: string;
  /** `entity:<key>` or `field:<entity>.<field>`. */
  target: string;
}

export interface BlueprintDiff {
  beforeSha256: string;
  afterSha256: string;
  changedPaths: string[];
  added: string[];
  removed: string[];
  modified: string[];
  dependencyRefs: {
    before: DependencyRef[];
    after: DependencyRef[];
    added: DependencyRef[];
    removed: DependencyRef[];
  };
  danglingRefs: {
    before: DependencyRef[];
    after: DependencyRef[];
    introduced: DependencyRef[];
    resolved: DependencyRef[];
  };
}

export interface RepairFindingRef {
  id?: string;
  path: string;
}

export interface RepairAuthorizationCheck {
  status: RepairAuthStatus;
  authorizedPaths: string[];
  dependentPaths: string[];
  unauthorizedPaths: string[];
  notes: string[];
}

type PathToken = string | number | { key: string };

interface DiffAccumulator {
  added: string[];
  removed: string[];
  modified: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keyOf(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const key = value.key;
  return typeof key === "string" && key.length > 0 ? key : null;
}

function arrayItemPath(basePath: string, item: unknown, index: number): string {
  const key = keyOf(item);
  return key !== null ? `${basePath}[key=${key}]` : `${basePath}[${index}]`;
}

function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values)).sort();
}

function refKey(ref: DependencyRef): string {
  return `${ref.from}|${ref.kind}|${ref.target}`;
}

function sortRefs(refs: DependencyRef[]): DependencyRef[] {
  const seen = new Map<string, DependencyRef>();
  for (const ref of refs) {
    const key = refKey(ref);
    if (!seen.has(key)) seen.set(key, ref);
  }
  return Array.from(seen.values()).sort((a, b) => {
    if (a.from !== b.from) return a.from < b.from ? -1 : 1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    if (a.target !== b.target) return a.target < b.target ? -1 : 1;
    return 0;
  });
}

function isKeyedArray(items: unknown[]): boolean {
  return items.length === 0 || items.every((item) => keyOf(item) !== null);
}

function diffKeyedArrays(
  before: unknown[],
  after: unknown[],
  path: string,
  acc: DiffAccumulator
): void {
  const beforeMap = new Map<string, unknown>();
  const afterMap = new Map<string, unknown>();
  const order: string[] = [];
  const seenOrder = new Set<string>();
  const collect = (item: unknown, target: Map<string, unknown>) => {
    const key = keyOf(item);
    if (key === null) return;
    if (!target.has(key)) target.set(key, item);
    if (!seenOrder.has(key)) {
      seenOrder.add(key);
      order.push(key);
    }
  };
  for (const item of before) collect(item, beforeMap);
  for (const item of after) collect(item, afterMap);
  for (const key of order) {
    const childPath = `${path}[key=${key}]`;
    const inBefore = beforeMap.has(key);
    const inAfter = afterMap.has(key);
    if (inBefore && !inAfter) acc.removed.push(childPath);
    else if (!inBefore && inAfter) acc.added.push(childPath);
    else diffValue(beforeMap.get(key), afterMap.get(key), childPath, acc);
  }
}

function diffUnkeyedArrays(
  before: unknown[],
  after: unknown[],
  path: string,
  acc: DiffAccumulator
): void {
  const n = before.length;
  const m = after.length;
  if (n * m > 4_000_000) {
    const paired = Math.min(n, m);
    for (let k = 0; k < paired; k += 1) {
      diffValue(before[k], after[k], `${path}[${k}]`, acc);
    }
    for (let k = paired; k < n; k += 1) acc.removed.push(`${path}[${k}]`);
    for (let k = paired; k < m; k += 1) acc.added.push(`${path}[${k}]`);
    return;
  }
  const beforeKeys = before.map((item) => canonicalJson(item));
  const afterKeys = after.map((item) => canonicalJson(item));
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] =
        beforeKeys[i] === afterKeys[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const anchors: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (beforeKeys[i] === afterKeys[j]) {
      anchors.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  anchors.push([n, m]);

  let beforeStart = 0;
  let afterStart = 0;
  for (const [beforeAnchor, afterAnchor] of anchors) {
    const beforeLen = beforeAnchor - beforeStart;
    const afterLen = afterAnchor - afterStart;
    const paired = Math.min(beforeLen, afterLen);
    for (let k = 0; k < paired; k += 1) {
      diffValue(
        before[beforeStart + k],
        after[afterStart + k],
        `${path}[${afterStart + k}]`,
        acc
      );
    }
    for (let k = paired; k < beforeLen; k += 1) {
      acc.removed.push(`${path}[${beforeStart + k}]`);
    }
    for (let k = paired; k < afterLen; k += 1) {
      acc.added.push(`${path}[${afterStart + k}]`);
    }
    beforeStart = beforeAnchor + 1;
    afterStart = afterAnchor + 1;
  }
}

function diffValue(before: unknown, after: unknown, path: string, acc: DiffAccumulator): void {
  if (Object.is(before, after)) return;
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of Array.from(keys).sort()) {
      const childPath = path ? `${path}.${key}` : key;
      const inBefore = Object.prototype.hasOwnProperty.call(before, key);
      const inAfter = Object.prototype.hasOwnProperty.call(after, key);
      if (inBefore && !inAfter) acc.removed.push(childPath);
      else if (!inBefore && inAfter) acc.added.push(childPath);
      else diffValue(before[key], after[key], childPath, acc);
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const keyed =
      (before.length > 0 || after.length > 0) &&
      isKeyedArray(before) &&
      isKeyedArray(after) &&
      (before.some((item) => keyOf(item) !== null) || after.some((item) => keyOf(item) !== null));
    if (keyed) diffKeyedArrays(before, after, path, acc);
    else diffUnkeyedArrays(before, after, path, acc);
    return;
  }
  const beforeStructural = isPlainObject(before) || Array.isArray(before);
  const afterStructural = isPlainObject(after) || Array.isArray(after);
  if (beforeStructural || afterStructural) {
    acc.modified.push(path || "$");
    return;
  }
  if (!Object.is(before, after)) acc.modified.push(path || "$");
}

/** Extract cross-reference dependencies from a blueprint (generic, never throws on shape). */
export function collectDependencyRefs(blueprint: unknown): DependencyRef[] {
  const refs: DependencyRef[] = [];
  if (!isPlainObject(blueprint)) return refs;
  const spec = isPlainObject(blueprint.spec) ? blueprint.spec : null;
  if (spec) {
    if (Array.isArray(spec.entities)) {
      spec.entities.forEach((entity, entityIndex) => {
        if (!isPlainObject(entity)) return;
        const entityPath = arrayItemPath("spec.entities", entity, entityIndex);
        if (!Array.isArray(entity.fields)) return;
        entity.fields.forEach((field, fieldIndex) => {
          if (!isPlainObject(field)) return;
          const relation = isPlainObject(field.relation) ? field.relation : null;
          if (relation && typeof relation.entity === "string" && relation.entity.length > 0) {
            const fieldPath = arrayItemPath(`${entityPath}.fields`, field, fieldIndex);
            refs.push({
              from: fieldPath,
              kind: "relation",
              target: `entity:${relation.entity}`,
            });
          }
        });
      });
    }
    if (Array.isArray(spec.navigation)) {
      spec.navigation.forEach((item, index) => {
        if (!isPlainObject(item)) return;
        if (typeof item.entity === "string" && item.entity.length > 0) {
          refs.push({
            from: `spec.navigation[${index}]`,
            kind: "navigation",
            target: `entity:${item.entity}`,
          });
        }
      });
    }
    if (Array.isArray(spec.rules)) {
      spec.rules.forEach((rule, ruleIndex) => {
        if (!isPlainObject(rule)) return;
        const rulePath = arrayItemPath("spec.rules", rule, ruleIndex);
        if (isPlainObject(rule.trigger)) {
          const triggerEntity = rule.trigger.entity;
          if (typeof triggerEntity === "string" && triggerEntity.length > 0) {
            refs.push({
              from: rulePath,
              kind: "rule_trigger",
              target: `entity:${triggerEntity}`,
            });
          }
        }
        if (Array.isArray(rule.effects)) {
          rule.effects.forEach((effect, effectIndex) => {
            if (!isPlainObject(effect)) return;
            if (
              effect.type === "createRecord" &&
              typeof effect.entity === "string" &&
              effect.entity.length > 0
            ) {
              refs.push({
                from: `${rulePath}.effects[${effectIndex}]`,
                kind: "rule_effect",
                target: `entity:${effect.entity}`,
              });
            }
          });
        }
      });
    }
    if (Array.isArray(spec.dashboards)) {
      spec.dashboards.forEach((dashboard, dashboardIndex) => {
        if (!isPlainObject(dashboard)) return;
        const dashboardPath = arrayItemPath("spec.dashboards", dashboard, dashboardIndex);
        if (!Array.isArray(dashboard.cards)) return;
        dashboard.cards.forEach((card, cardIndex) => {
          if (!isPlainObject(card)) return;
          if (typeof card.entity === "string" && card.entity.length > 0) {
            refs.push({
              from: arrayItemPath(`${dashboardPath}.cards`, card, cardIndex),
              kind: "dashboard_card",
              target: `entity:${card.entity}`,
            });
          }
        });
      });
    }
  }
  const setupForm = isPlainObject(blueprint.setupForm) ? blueprint.setupForm : null;
  if (setupForm && Array.isArray(setupForm.sections)) {
    setupForm.sections.forEach((section, sectionIndex) => {
      if (!isPlainObject(section) || !Array.isArray(section.questions)) return;
      const sectionPath = arrayItemPath("setupForm.sections", section, sectionIndex);
      section.questions.forEach((question, questionIndex) => {
        if (!isPlainObject(question)) return;
        const questionPath = arrayItemPath(`${sectionPath}.questions`, question, questionIndex);
        if (
          question.type === "table" &&
          typeof question.entity === "string" &&
          question.entity.length > 0
        ) {
          refs.push({
            from: questionPath,
            kind: "setup_entity",
            target: `entity:${question.entity}`,
          });
          if (Array.isArray(question.columns)) {
            question.columns.forEach((column, columnIndex) => {
              if (
                !isPlainObject(column) ||
                typeof column.field !== "string" ||
                column.field.length === 0
              ) {
                return;
              }
              refs.push({
                from: arrayItemPath(`${questionPath}.columns`, column, columnIndex),
                kind: "setup_column",
                target: `field:${question.entity}.${column.field}`,
              });
            });
          }
        }
        if (
          isPlainObject(question.bind) &&
          typeof question.bind.entity === "string" &&
          typeof question.bind.field === "string" &&
          question.bind.entity.length > 0 &&
          question.bind.field.length > 0
        ) {
          refs.push({
            from: questionPath,
            kind: "setup_bind",
            target: `field:${question.bind.entity}.${question.bind.field}`,
          });
        }
      });
    });
  }
  return sortRefs(refs);
}

interface DefinedBlueprint {
  entities: Set<string>;
  fields: Map<string, Set<string>>;
}

function collectDefined(blueprint: unknown): DefinedBlueprint {
  const entities = new Set<string>();
  const fields = new Map<string, Set<string>>();
  const spec =
    isPlainObject(blueprint) && isPlainObject(blueprint.spec) ? blueprint.spec : null;
  const entityList = spec && Array.isArray(spec.entities) ? spec.entities : [];
  for (const entity of entityList) {
    if (!isPlainObject(entity) || typeof entity.key !== "string") continue;
    entities.add(entity.key);
    const fieldSet = new Set<string>();
    if (Array.isArray(entity.fields)) {
      for (const field of entity.fields) {
        if (isPlainObject(field) && typeof field.key === "string") fieldSet.add(field.key);
      }
    }
    fields.set(entity.key, fieldSet);
  }
  return { entities, fields };
}

function isRefDangling(ref: DependencyRef, defined: DefinedBlueprint): boolean {
  if (ref.target.startsWith("entity:")) {
    return !defined.entities.has(ref.target.slice("entity:".length));
  }
  if (ref.target.startsWith("field:")) {
    const rest = ref.target.slice("field:".length);
    const dot = rest.indexOf(".");
    if (dot <= 0 || dot === rest.length - 1) return true;
    const entityKey = rest.slice(0, dot);
    const fieldKey = rest.slice(dot + 1);
    if (!defined.entities.has(entityKey)) return true;
    const fields = defined.fields.get(entityKey);
    return !fields || !fields.has(fieldKey);
  }
  return false;
}

/**
 * Deterministic structural diff of two blueprints. Keyed arrays (elements with
 * a string `key`) are matched by key and reported with `[key=<key>]` paths so
 * insertions/removals don't cascade across siblings; unkeyed arrays use an LCS
 * alignment. Also reports dependency references added/removed and dangling
 * references before/after.
 */
export function diffBlueprints(before: unknown, after: unknown): BlueprintDiff {
  const acc: DiffAccumulator = { added: [], removed: [], modified: [] };
  diffValue(before, after, "", acc);
  const added = uniqueSorted(acc.added);
  const removed = uniqueSorted(acc.removed);
  const modified = uniqueSorted(acc.modified);
  const changedPaths = uniqueSorted([...added, ...removed, ...modified]);

  const beforeRefs = collectDependencyRefs(before);
  const afterRefs = collectDependencyRefs(after);
  const beforeRefKeys = new Set(beforeRefs.map(refKey));
  const afterRefKeys = new Set(afterRefs.map(refKey));
  const addedRefs = afterRefs.filter((ref) => !beforeRefKeys.has(refKey(ref)));
  const removedRefs = beforeRefs.filter((ref) => !afterRefKeys.has(refKey(ref)));

  const beforeDefined = collectDefined(before);
  const afterDefined = collectDefined(after);
  const danglingBefore = beforeRefs.filter((ref) => isRefDangling(ref, beforeDefined));
  const danglingAfter = afterRefs.filter((ref) => isRefDangling(ref, afterDefined));
  const danglingBeforeKeys = new Set(danglingBefore.map(refKey));
  const danglingAfterKeys = new Set(danglingAfter.map(refKey));

  return {
    beforeSha256: hashJson(before),
    afterSha256: hashJson(after),
    changedPaths,
    added,
    removed,
    modified,
    dependencyRefs: {
      before: beforeRefs,
      after: afterRefs,
      added: addedRefs,
      removed: removedRefs,
    },
    danglingRefs: {
      before: danglingBefore,
      after: danglingAfter,
      introduced: danglingAfter.filter((ref) => !danglingBeforeKeys.has(refKey(ref))),
      resolved: danglingBefore.filter((ref) => !danglingAfterKeys.has(refKey(ref))),
    },
  };
}

function parsePathTokens(path: string): PathToken[] | null {
  const tokens: PathToken[] = [];
  let i = 0;
  while (i < path.length) {
    const ch = path[i];
    if (ch === ".") {
      i += 1;
      const start = i;
      while (i < path.length && /[A-Za-z0-9_]/.test(path[i])) i += 1;
      if (i === start) return null;
      tokens.push(path.slice(start, i));
    } else if (ch === "[") {
      const end = path.indexOf("]", i);
      if (end < 0) return null;
      const inner = path.slice(i + 1, end);
      if (/^\d+$/.test(inner)) tokens.push(Number(inner));
      else if (inner.startsWith("key=") && inner.length > 4) {
        tokens.push({ key: inner.slice(4) });
      } else return null;
      i = end + 1;
    } else {
      const start = i;
      while (i < path.length && /[A-Za-z0-9_]/.test(path[i])) i += 1;
      if (i === start) return null;
      tokens.push(path.slice(start, i));
    }
  }
  return tokens;
}

/**
 * Resolve an index-based blueprint path (as emitted by fidelity findings)
 * against the blueprint it refers to, translating keyed array indices into
 * stable `[key=<key>]` canonical paths.
 */
export function resolveCanonicalPath(root: unknown, rawPath: string): string {
  const tokens = parsePathTokens(rawPath);
  if (!tokens) return rawPath;
  let current: unknown = root;
  let resolved = true;
  const segments: string[] = [];
  for (const token of tokens) {
    if (typeof token === "string") {
      segments.push(`.${token}`);
      if (resolved) {
        if (isPlainObject(current) && Object.prototype.hasOwnProperty.call(current, token)) {
          current = current[token];
        } else {
          current = undefined;
          resolved = false;
        }
      }
    } else if (typeof token === "number") {
      if (resolved && Array.isArray(current) && token >= 0 && token < current.length) {
        const item = current[token];
        const key = keyOf(item);
        segments.push(key !== null ? `[key=${key}]` : `[${token}]`);
        current = item;
      } else {
        segments.push(`[${token}]`);
        current = undefined;
        resolved = false;
      }
    } else {
      segments.push(`[key=${token.key}]`);
      if (resolved && Array.isArray(current)) {
        const item = current.find((candidate) => keyOf(candidate) === token.key);
        if (item === undefined) {
          current = undefined;
          resolved = false;
        } else {
          current = item;
        }
      } else if (resolved) {
        current = undefined;
        resolved = false;
      }
    }
  }
  const joined = segments.join("");
  return joined.startsWith(".") ? joined.slice(1) : joined;
}

/** True when `path` equals `prefix` or is a descendant of it (segment boundary aware). */
export function pathWithin(path: string, prefix: string): boolean {
  if (!prefix) return true;
  if (path === prefix) return true;
  if (!path.startsWith(prefix)) return false;
  const next = path[prefix.length];
  return next === "." || next === "[";
}

function targetMatchesDependent(target: string, dependentTargets: Set<string>): boolean {
  if (dependentTargets.has(target)) return true;
  if (target.startsWith("field:")) {
    const rest = target.slice("field:".length);
    const dot = rest.indexOf(".");
    if (dot > 0) {
      const entityKey = rest.slice(0, dot);
      if (dependentTargets.has(`entity:${entityKey}`)) return true;
    }
  }
  return false;
}

/**
 * Check whether a repair's changed paths are authorized by the reported
 * findings. A change is authorized when it falls within (or is a structural
 * ancestor of) a finding path, or when it is a required dependent cleanup of a
 * dependency reference targeting an entity/field that an authorized finding
 * removed.
 */
export function checkRepairAuthorization(
  before: unknown,
  after: unknown,
  diff: BlueprintDiff,
  findings: RepairFindingRef[]
): RepairAuthorizationCheck {
  const notes: string[] = [];
  const findingPaths = Array.from(
    new Set(findings.map((finding) => resolveCanonicalPath(before, finding.path)))
  );
  if (findingPaths.length === 0 && diff.changedPaths.length > 0) {
    notes.push("no fidelity findings were provided to authorize the repair changes");
  }
  if (diff.changedPaths.length === 0) {
    notes.push("repaired blueprint is structurally identical to the audited blueprint");
  }

  const beforeDefined = collectDefined(before);
  const afterDefined = collectDefined(after);

  const dependentTargets = new Set<string>();
  const authorizeRemoved = (candidate: string, target: string) => {
    const authorized = findingPaths.some(
      (findingPath) =>
        pathWithin(findingPath, candidate) || pathWithin(candidate, findingPath)
    );
    if (authorized) dependentTargets.add(target);
  };
  for (const entityKey of beforeDefined.entities) {
    if (afterDefined.entities.has(entityKey)) continue;
    const candidate = `spec.entities[key=${entityKey}]`;
    authorizeRemoved(candidate, `entity:${entityKey}`);
    // Removing an entity also retires references to its fields.
    for (const fieldKey of beforeDefined.fields.get(entityKey) ?? []) {
      authorizeRemoved(
        `${candidate}.fields[key=${fieldKey}]`,
        `field:${entityKey}.${fieldKey}`
      );
    }
  }
  for (const [entityKey, beforeFields] of beforeDefined.fields) {
    if (!afterDefined.entities.has(entityKey)) continue;
    const afterFields = afterDefined.fields.get(entityKey) ?? new Set<string>();
    for (const fieldKey of beforeFields) {
      if (afterFields.has(fieldKey)) continue;
      authorizeRemoved(
        `spec.entities[key=${entityKey}].fields[key=${fieldKey}]`,
        `field:${entityKey}.${fieldKey}`
      );
    }
  }

  const dependentSet = new Set<string>();
  for (const ref of diff.dependencyRefs.removed) {
    if (!targetMatchesDependent(ref.target, dependentTargets)) continue;
    for (const changedPath of diff.changedPaths) {
      if (pathWithin(changedPath, ref.from) || pathWithin(ref.from, changedPath)) {
        dependentSet.add(changedPath);
      }
    }
  }

  const authorizedPaths: string[] = [];
  const unauthorizedPaths: string[] = [];
  for (const changedPath of diff.changedPaths) {
    const direct = findingPaths.some(
      (findingPath) =>
        pathWithin(changedPath, findingPath) || pathWithin(findingPath, changedPath)
    );
    if (direct || dependentSet.has(changedPath)) {
      authorizedPaths.push(changedPath);
    } else {
      unauthorizedPaths.push(changedPath);
    }
  }

  if (unauthorizedPaths.length > 0) {
    notes.push(
      `${unauthorizedPaths.length} changed path(s) are outside the reported fidelity findings and their dependents`
    );
  }

  return {
    status: unauthorizedPaths.length === 0 ? "authorized" : "unauthorized",
    authorizedPaths,
    dependentPaths: Array.from(dependentSet).sort(),
    unauthorizedPaths,
    notes,
  };
}
