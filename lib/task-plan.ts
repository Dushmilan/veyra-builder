/**
 * Bounded task decomposition for the implement stage (P1).
 *
 * The planner may split one contract into at most 3 ordered tasks. Each task
 * carries its own owned paths, acceptance criteria, and bounded structured
 * test descriptors so implement turns receive a small task-scoped packet
 * instead of the whole project context. A contract without tasks resolves to
 * one task wrapping the contract itself, which preserves the single-call
 * path for legacy fixtures and the benchmark control arm.
 */

export const MAX_PLAN_TASKS = 3;
export const MAX_TASKS_TEST_DESCRIPTORS = 8;
export const MAX_TASK_ID_LENGTH = 40;
export const MAX_TASK_TITLE_LENGTH = 120;
export const MAX_TASK_OBJECTIVE_LENGTH = 600;
export const MAX_TASK_OWNED_PATHS = 12;
export const MAX_TASK_PATH_LENGTH = 200;
export const MAX_TASK_AFFECTED_PAGES = 8;
export const MAX_TASK_AFFECTED_PAGE_LENGTH = 160;
export const MAX_TASK_REUSE_COMPONENTS = 8;
export const MAX_TASK_REUSE_COMPONENT_LENGTH = 160;
export const MAX_TASK_ACCEPTANCE_CRITERIA = 8;
export const MAX_TASK_ACCEPTANCE_CRITERION_LENGTH = 240;
export const MAX_TEST_DESCRIPTOR_TARGET_LENGTH = 200;
export const MAX_TEST_DESCRIPTOR_EXPECTATION_LENGTH = 300;
export const MAX_TEST_DESCRIPTOR_COMMAND_LENGTH = 200;

export const TEST_DESCRIPTOR_KINDS = [
  "typecheck",
  "build",
  "unit",
  "component",
  "integration",
  "e2e",
  "smoke",
  "behavior",
] as const;

export type TestDescriptorKind = (typeof TEST_DESCRIPTOR_KINDS)[number];

export interface TestDescriptor {
  kind: TestDescriptorKind;
  target: string;
  expectation: string;
  command?: string;
}

export interface PlannedTask {
  id: string;
  title: string;
  objective: string;
  ownedPaths: string[];
  affectedPages: string[];
  reuseComponents: string[];
  acceptanceCriteria: string[];
  testDescriptors: TestDescriptor[];
}

export interface TaskContractLike {
  objective: string;
  requirements?: string[];
  affectedPages: string[];
  reuseComponents: string[];
  allowedPaths: string[];
  acceptanceCriteria: string[];
  testRequirements: string[];
  tasks?: PlannedTask[];
}

/** Structured validation issue: machine-readable repair cell plus legacy message. */
export interface ContractValidationIssue {
  /** Field-level repair cell, e.g. `contract.tasks[0].acceptanceCriteria`. */
  path: string;
  /** Human-readable error message (unchanged from the legacy string list). */
  message: string;
}

function pushIssue(
  issues: ContractValidationIssue[],
  path: string,
  message: string
): void {
  issues.push({ path, message });
}

function readBoundedString(
  label: string,
  path: string,
  value: unknown,
  max: number,
  issues: ContractValidationIssue[]
): string {
  if (typeof value !== "string") {
    pushIssue(issues, path, `${label}: must be a string`);
    return "";
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    pushIssue(issues, path, `${label}: must be a non-empty string`);
    return "";
  }
  if (trimmed.length > max) {
    pushIssue(issues, path, `${label}: must be at most ${max} chars`);
  }
  return trimmed;
}

function readBoundedStringArray(
  label: string,
  path: string,
  value: unknown,
  maxItems: number,
  maxLen: number,
  issues: ContractValidationIssue[]
): string[] {
  if (!Array.isArray(value)) {
    pushIssue(issues, path, `${label}: must be an array of strings`);
    return [];
  }
  if (value.length > maxItems) {
    pushIssue(issues, path, `${label}: must have at most ${maxItems} entries`);
  }
  return value.map((item, index) => {
    const itemLabel = `${label}[${index}]`;
    if (typeof item !== "string") {
      pushIssue(issues, path, `${itemLabel}: must be a string`);
      return "";
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      pushIssue(issues, path, `${itemLabel}: must be a non-empty string`);
      return "";
    }
    if (trimmed.length > maxLen) {
      pushIssue(issues, path, `${itemLabel}: must be at most ${maxLen} chars`);
    }
    return trimmed;
  });
}

function readTestDescriptor(
  label: string,
  path: string,
  input: unknown,
  issues: ContractValidationIssue[]
): TestDescriptor {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    pushIssue(issues, path, `${label}: must be an object`);
    return { kind: TEST_DESCRIPTOR_KINDS[0], target: "", expectation: "" };
  }
  const body = input as Record<string, unknown>;
  const validKind =
    typeof body.kind === "string" &&
    (TEST_DESCRIPTOR_KINDS as readonly string[]).includes(body.kind);
  if (!validKind) {
    pushIssue(
      issues,
      path,
      `${label}.kind: must be one of ${TEST_DESCRIPTOR_KINDS.join(", ")}`
    );
  }
  const target = readBoundedString(
    `${label}.target`,
    path,
    body.target,
    MAX_TEST_DESCRIPTOR_TARGET_LENGTH,
    issues
  );
  const expectation = readBoundedString(
    `${label}.expectation`,
    path,
    body.expectation,
    MAX_TEST_DESCRIPTOR_EXPECTATION_LENGTH,
    issues
  );
  let command: string | undefined;
  if (body.command !== undefined) {
    command = readBoundedString(
      `${label}.command`,
      path,
      body.command,
      MAX_TEST_DESCRIPTOR_COMMAND_LENGTH,
      issues
    );
  }
  return {
    kind: (validKind ? body.kind : TEST_DESCRIPTOR_KINDS[0]) as TestDescriptorKind,
    target,
    expectation,
    ...(command !== undefined ? { command } : {}),
  };
}

export interface PlannedTaskInspection {
  /** Normalized tasks only when no validation errors were found. */
  tasks: PlannedTask[] | null;
  errors: string[];
  issues: ContractValidationIssue[];
}

/**
 * Validate all planned tasks and collect every error instead of stopping at
 * the first one. The prompt schema is generated from the same limits
 * (MAX_TASK_* / MAX_TASKS_* constants above) so the planner sees the exact
 * constraints enforced here.
 */
export function inspectPlannedTasks(input: unknown): PlannedTaskInspection {
  const issues: ContractValidationIssue[] = [];
  const errors = (): string[] => issues.map((issue) => issue.message);
  if (!Array.isArray(input)) {
    pushIssue(issues, "contract.tasks", "contract.tasks: must be an array");
    return { tasks: null, errors: errors(), issues };
  }
  if (input.length === 0) {
    pushIssue(issues, "contract.tasks", "contract.tasks: must contain at least one task");
  }
  if (input.length > MAX_PLAN_TASKS) {
    pushIssue(
      issues,
      "contract.tasks",
      `contract.tasks: must contain at most ${MAX_PLAN_TASKS} tasks`
    );
  }
  const seen = new Set<string>();
  const tasks: PlannedTask[] = [];
  input.forEach((raw, index) => {
    const label = `contract.tasks[${index}]`;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      pushIssue(issues, label, `${label}: must be an object`);
      return;
    }
    const body = raw as Record<string, unknown>;
    const id = readBoundedString(
      `${label}.id`,
      `${label}.id`,
      body.id,
      MAX_TASK_ID_LENGTH,
      issues
    );
    if (id.length > 0) {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
        pushIssue(
          issues,
          `${label}.id`,
          `${label}.id: must be a lowercase slug (letters, digits, - or _)`
        );
      } else if (seen.has(id)) {
        pushIssue(
          issues,
          `${label}.id`,
          `${label}.id: duplicate task id ${JSON.stringify(id)}`
        );
      } else {
        seen.add(id);
      }
    }
    const ownedPaths = readBoundedStringArray(
      `${label}.ownedPaths`,
      `${label}.ownedPaths`,
      body.ownedPaths,
      MAX_TASK_OWNED_PATHS,
      MAX_TASK_PATH_LENGTH,
      issues
    );
    if (Array.isArray(body.ownedPaths) && body.ownedPaths.length === 0) {
      pushIssue(
        issues,
        `${label}.ownedPaths`,
        `${label}.ownedPaths: must contain at least one path/pattern`
      );
    }
    const rawDescriptors = body.testDescriptors ?? [];
    if (!Array.isArray(rawDescriptors)) {
      pushIssue(
        issues,
        `${label}.testDescriptors`,
        `${label}.testDescriptors: must be an array`
      );
    } else if (rawDescriptors.length > MAX_TASKS_TEST_DESCRIPTORS) {
      pushIssue(
        issues,
        `${label}.testDescriptors`,
        `${label}.testDescriptors: must have at most ${MAX_TASKS_TEST_DESCRIPTORS} entries`
      );
    }
    const title = readBoundedString(
      `${label}.title`,
      `${label}.title`,
      body.title,
      MAX_TASK_TITLE_LENGTH,
      issues
    );
    const objective = readBoundedString(
      `${label}.objective`,
      `${label}.objective`,
      body.objective,
      MAX_TASK_OBJECTIVE_LENGTH,
      issues
    );
    const affectedPages = readBoundedStringArray(
      `${label}.affectedPages`,
      `${label}.affectedPages`,
      body.affectedPages ?? [],
      MAX_TASK_AFFECTED_PAGES,
      MAX_TASK_AFFECTED_PAGE_LENGTH,
      issues
    );
    const reuseComponents = readBoundedStringArray(
      `${label}.reuseComponents`,
      `${label}.reuseComponents`,
      body.reuseComponents ?? [],
      MAX_TASK_REUSE_COMPONENTS,
      MAX_TASK_REUSE_COMPONENT_LENGTH,
      issues
    );
    const acceptanceCriteria = readBoundedStringArray(
      `${label}.acceptanceCriteria`,
      `${label}.acceptanceCriteria`,
      body.acceptanceCriteria ?? [],
      MAX_TASK_ACCEPTANCE_CRITERIA,
      MAX_TASK_ACCEPTANCE_CRITERION_LENGTH,
      issues
    );
    const testDescriptors: TestDescriptor[] = [];
    if (Array.isArray(rawDescriptors)) {
      rawDescriptors.forEach((descriptor, dIndex) => {
        testDescriptors.push(
          readTestDescriptor(
            `${label}.testDescriptors[${dIndex}]`,
            `${label}.testDescriptors`,
            descriptor,
            issues
          )
        );
      });
    }
    tasks.push({
      id,
      title,
      objective,
      ownedPaths,
      affectedPages,
      reuseComponents,
      acceptanceCriteria,
      testDescriptors,
    });
  });
  return {
    tasks: issues.length === 0 ? tasks : null,
    errors: errors(),
    issues,
  };
}

export function validatePlannedTasks(input: unknown): PlannedTask[] {
  const inspection = inspectPlannedTasks(input);
  if (inspection.errors.length > 0) {
    throw new Error(inspection.errors[0]);
  }
  return inspection.tasks ?? [];
}

/** Deterministic single-task fallback wrapping an undecomposed contract. */
export function legacyTaskForContract(contract: TaskContractLike): PlannedTask {
  const descriptors: TestDescriptor[] = (contract.testRequirements ?? [])
    .slice(0, MAX_TASKS_TEST_DESCRIPTORS)
    .map((requirement) => ({
      kind: "behavior" as const,
      target: "contract",
      expectation:
        requirement.length > 300 ? `${requirement.slice(0, 297)}...` : requirement,
    }));
  return {
    id: "contract",
    title: contract.objective.length > 120 ? `${contract.objective.slice(0, 117)}...` : contract.objective,
    objective:
      contract.objective.length > 600 ? `${contract.objective.slice(0, 597)}...` : contract.objective,
    ownedPaths: [...contract.allowedPaths],
    affectedPages: [...contract.affectedPages],
    reuseComponents: [...contract.reuseComponents],
    acceptanceCriteria: contract.acceptanceCriteria.slice(0, 8).map((criterion) =>
      criterion.length > 240 ? `${criterion.slice(0, 237)}...` : criterion
    ),
    testDescriptors: descriptors,
  };
}

/** Ordered tasks for an implement attempt (planner tasks or one fallback task). */
export function resolveImplementTasks(contract: TaskContractLike): PlannedTask[] {
  if (contract.tasks && contract.tasks.length > 0) return [...contract.tasks];
  return [legacyTaskForContract(contract)];
}

/**
 * Format the task tile shown in an implement prompt. Keeps planner-authored
 * task text bounded and clearly separated from task-scoped context data.
 */
export function formatTaskPromptBlock(task: PlannedTask, index: number, count: number): string {
  const lines = [
    `=== CURRENT TASK ${index + 1}/${count} (${task.id}) ===`,
    `Title: ${task.title}`,
    `Objective: ${task.objective}`,
    `Owned paths: ${task.ownedPaths.join(", ")}`,
  ];
  if (task.affectedPages.length > 0) lines.push(`Affected pages: ${task.affectedPages.join(", ")}`);
  if (task.reuseComponents.length > 0) {
    lines.push(`Reuse components: ${task.reuseComponents.join(", ")}`);
  }
  if (task.acceptanceCriteria.length > 0) {
    lines.push("Acceptance criteria:");
    for (const criterion of task.acceptanceCriteria) lines.push(`- ${criterion}`);
  }
  lines.push(
    `Structured test descriptors (data): ${JSON.stringify(task.testDescriptors)}`,
    `Implement only this task's objective within its owned paths and the contract's allowedPaths.`,
    `=== END CURRENT TASK ${index + 1}/${count} ===`,
  );
  return lines.join("\n");
}
