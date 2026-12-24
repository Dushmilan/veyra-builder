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

function boundedString(label: string, value: unknown, max: number): string {
  if (typeof value !== "string") throw new Error(`${label}: must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`${label}: must be a non-empty string`);
  if (trimmed.length > max) throw new Error(`${label}: must be at most ${max} chars`);
  return trimmed;
}

function boundedStringArray(
  label: string,
  value: unknown,
  maxItems: number,
  maxLen: number
): string[] {
  if (!Array.isArray(value)) throw new Error(`${label}: must be an array of strings`);
  if (value.length > maxItems) throw new Error(`${label}: must have at most ${maxItems} entries`);
  return value.map((item, index) => boundedString(`${label}[${index}]`, item, maxLen));
}

function validateTestDescriptor(label: string, input: unknown): TestDescriptor {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${label}: must be an object`);
  }
  const body = input as Record<string, unknown>;
  if (
    typeof body.kind !== "string" ||
    !(TEST_DESCRIPTOR_KINDS as readonly string[]).includes(body.kind)
  ) {
    throw new Error(`${label}.kind: must be one of ${TEST_DESCRIPTOR_KINDS.join(", ")}`);
  }
  const descriptor: TestDescriptor = {
    kind: body.kind as TestDescriptorKind,
    target: boundedString(`${label}.target`, body.target, 200),
    expectation: boundedString(`${label}.expectation`, body.expectation, 300),
  };
  if (body.command !== undefined) {
    descriptor.command = boundedString(`${label}.command`, body.command, 200);
  }
  return descriptor;
}

export function validatePlannedTasks(input: unknown): PlannedTask[] {
  if (!Array.isArray(input)) throw new Error("contract.tasks: must be an array");
  if (input.length === 0) throw new Error("contract.tasks: must contain at least one task");
  if (input.length > MAX_PLAN_TASKS) {
    throw new Error(`contract.tasks: must contain at most ${MAX_PLAN_TASKS} tasks`);
  }
  const seen = new Set<string>();
  return input.map((raw, index) => {
    const label = `contract.tasks[${index}]`;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`${label}: must be an object`);
    }
    const body = raw as Record<string, unknown>;
    const id = boundedString(`${label}.id`, body.id, 40);
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
      throw new Error(`${label}.id: must be a lowercase slug (letters, digits, - or _)`);
    }
    if (seen.has(id)) throw new Error(`${label}.id: duplicate task id ${JSON.stringify(id)}`);
    seen.add(id);
    const ownedPaths = boundedStringArray(`${label}.ownedPaths`, body.ownedPaths, 12, 200);
    if (ownedPaths.length === 0) {
      throw new Error(`${label}.ownedPaths: must contain at least one path/pattern`);
    }
    const rawDescriptors = body.testDescriptors ?? [];
    if (!Array.isArray(rawDescriptors)) {
      throw new Error(`${label}.testDescriptors: must be an array`);
    }
    if (rawDescriptors.length > MAX_TASKS_TEST_DESCRIPTORS) {
      throw new Error(
        `${label}.testDescriptors: must have at most ${MAX_TASKS_TEST_DESCRIPTORS} entries`
      );
    }
    return {
      id,
      title: boundedString(`${label}.title`, body.title, 120),
      objective: boundedString(`${label}.objective`, body.objective, 600),
      ownedPaths,
      affectedPages: boundedStringArray(`${label}.affectedPages`, body.affectedPages ?? [], 8, 160),
      reuseComponents: boundedStringArray(
        `${label}.reuseComponents`,
        body.reuseComponents ?? [],
        8,
        160
      ),
      acceptanceCriteria: boundedStringArray(
        `${label}.acceptanceCriteria`,
        body.acceptanceCriteria ?? [],
        8,
        240
      ),
      testDescriptors: rawDescriptors.map((descriptor, dIndex) =>
        validateTestDescriptor(`${label}.testDescriptors[${dIndex}]`, descriptor)
      ),
    };
  });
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
