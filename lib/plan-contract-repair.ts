/**
 * Enforced non-destructive contract repair.
 *
 * A correction reply is never accepted as a whole replacement. Only fields
 * named by the previous validation errors are read from the reply and merged
 * into the previous parsed contract. Every other field stays byte-identical
 * by construction, independent of model behaviour.
 */
export const TOP_LEVEL_FIELD_KEYS = [
  "objective",
  "requirements",
  "affectedPages",
  "reuseComponents",
  "allowedPaths",
  "protectedPaths",
  "exclusions",
  "acceptanceCriteria",
  "testRequirements",
  "appSpec",
  "tasks",
  "architectureDecisions",
  "domainArchitecture",
] as const;

export const TASK_FIELD_KEYS = [
  "id",
  "title",
  "objective",
  "ownedPaths",
  "affectedPages",
  "reuseComponents",
  "acceptanceCriteria",
  "testDescriptors",
] as const;

const TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set(TOP_LEVEL_FIELD_KEYS);

const TASK_FIELDS: ReadonlySet<string> = new Set(TASK_FIELD_KEYS);

export interface PlanMergeResult {
  /** Merged contract, or null when the base/reply is not a JSON object. */
  merged: Record<string, unknown> | null;
  appliedCells: string[];
  skippedCells: string[];
}

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Normalize a validator/target issue path (`contract.tasks[0].acceptanceCriteria`)
 * to a merge cell (`tasks[0].acceptanceCriteria`). Unknown or unaddressable
 * paths return null so they can never widen the merge.
 */
export function normalizeRepairCellPath(issuePath: string): string | null {
  const trimmed = issuePath.trim();
  const cell = trimmed.startsWith("contract.")
    ? trimmed.slice("contract.".length)
    : trimmed;
  if (TOP_LEVEL_FIELDS.has(cell)) return cell;
  // Nested validation issues inside a top-level field (e.g.
  // architectureDecisions.decisions[0].justification) are repaired at the
  // top-level cell boundary.
  const topLevelPrefix = /^([A-Za-z][A-Za-z0-9]*)[.\[]/.exec(cell);
  if (topLevelPrefix && TOP_LEVEL_FIELDS.has(topLevelPrefix[1]) && topLevelPrefix[1] !== "tasks") {
    return topLevelPrefix[1];
  }
  if (/^tasks\[\d+\]$/.test(cell)) return cell;
  const taskField = /^tasks\[(\d+)\]\.([A-Za-z]+)$/.exec(cell);
  if (taskField && TASK_FIELDS.has(taskField[2])) return cell;
  return null;
}

export function normalizeRepairCellPaths(issuePaths: readonly string[]): {
  cells: string[];
  unaddressable: string[];
} {
  const cells: string[] = [];
  const unaddressable: string[] = [];
  const seen = new Set<string>();
  for (const issuePath of issuePaths) {
    const cell = normalizeRepairCellPath(issuePath);
    if (!cell) {
      unaddressable.push(issuePath);
      continue;
    }
    if (!seen.has(cell)) {
      seen.add(cell);
      cells.push(cell);
    }
  }
  return { cells, unaddressable };
}

/**
 * True when a changed decision path is covered by at least one required cell.
 * A required `tasks` cell covers every task field; a required
 * `tasks[0]` cell covers that task's fields; a required field covers itself.
 */
export function cellCoveredByRequired(
  path: string,
  requiredCells: readonly string[]
): boolean {
  for (const cell of requiredCells) {
    if (path === cell) return true;
    if (path.startsWith(`${cell}.`) || path.startsWith(`${cell}[`)) return true;
  }
  return false;
}

/**
 * Apply only allowed cells from `reply` onto `base`. Replies may contain a
 * complete contract or just the corrected fields; every cell not listed in
 * `allowedIssuePaths` is copied from `base` unchanged.
 */
export function applyEnforcedPlanMerge(
  base: unknown,
  reply: unknown,
  allowedIssuePaths: readonly string[]
): PlanMergeResult {
  const { cells } = normalizeRepairCellPaths(allowedIssuePaths);
  if (!isPlainJsonObject(base) || !isPlainJsonObject(reply)) {
    return { merged: null, appliedCells: [], skippedCells: cells };
  }
  const merged = cloneJson(base);
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const cell of cells) {
    if (TOP_LEVEL_FIELDS.has(cell) && cell !== "tasks") {
      if (Object.prototype.hasOwnProperty.call(reply, cell)) {
        merged[cell] = cloneJson(reply[cell]);
        applied.push(cell);
      } else {
        skipped.push(cell);
      }
      continue;
    }
    if (cell === "tasks") {
      if (Object.prototype.hasOwnProperty.call(reply, "tasks")) {
        merged.tasks = cloneJson(reply.tasks);
        applied.push(cell);
      } else {
        skipped.push(cell);
      }
      continue;
    }
    const wholeTask = /^tasks\[(\d+)\]$/.exec(cell);
    if (wholeTask) {
      const index = Number(wholeTask[1]);
      if (
        Array.isArray(merged.tasks) &&
        index < merged.tasks.length &&
        Array.isArray(reply.tasks) &&
        index < reply.tasks.length
      ) {
        merged.tasks[index] = cloneJson(reply.tasks[index]);
        applied.push(cell);
      } else {
        skipped.push(cell);
      }
      continue;
    }
    const taskField = /^tasks\[(\d+)\]\.([A-Za-z]+)$/.exec(cell);
    if (taskField) {
      const index = Number(taskField[1]);
      const field = taskField[2];
      const baseTask = Array.isArray(merged.tasks) ? merged.tasks[index] : undefined;
      const replyTask = Array.isArray(reply.tasks) ? reply.tasks[index] : undefined;
      if (
        isPlainJsonObject(baseTask) &&
        isPlainJsonObject(replyTask) &&
        Object.prototype.hasOwnProperty.call(replyTask, field)
      ) {
        baseTask[field] = cloneJson(replyTask[field]);
        applied.push(cell);
      } else {
        skipped.push(cell);
      }
      continue;
    }
    skipped.push(cell);
  }
  return { merged, appliedCells: applied, skippedCells: skipped };
}
