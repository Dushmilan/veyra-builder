import { describe, expect, test } from "vitest";
import type { TaskContract } from "./contracts";
import { inspectTaskContract } from "./contracts";
import {
  applyEnforcedPlanMerge,
  cellCoveredByRequired,
  normalizeRepairCellPath,
  normalizeRepairCellPaths,
  TASK_FIELD_KEYS,
  TOP_LEVEL_FIELD_KEYS,
} from "./plan-contract-repair";
import {
  CONTRACT_DECISION_FIELDS,
  TASK_DECISION_FIELDS,
} from "./plan-contract-stability";
import type { PlannedTask } from "./task-plan";

type AssertTrue<T extends true> = true;

// Compile-time locks: new contract/task fields must be added to the repair
// vocabulary and the H-08 decision-path vocabulary together.
type _TopLevelVocabularyMatches = AssertTrue<
  [
    Exclude<keyof TaskContract, (typeof TOP_LEVEL_FIELD_KEYS)[number]>,
    Exclude<(typeof TOP_LEVEL_FIELD_KEYS)[number], keyof TaskContract>,
  ] extends [never, never]
    ? true
    : false
>;
type _TaskVocabularyMatches = AssertTrue<
  [
    Exclude<keyof PlannedTask, (typeof TASK_FIELD_KEYS)[number]>,
    Exclude<(typeof TASK_FIELD_KEYS)[number], keyof PlannedTask>,
  ] extends [never, never]
    ? true
    : false
>;
type _DecisionTopLevelMatches = AssertTrue<
  [
    Exclude<Exclude<keyof TaskContract, "tasks">, (typeof CONTRACT_DECISION_FIELDS)[number]>,
    Exclude<
      (typeof CONTRACT_DECISION_FIELDS)[number],
      Exclude<keyof TaskContract, "tasks">
    >,
  ] extends [never, never]
    ? true
    : false
>;
type _DecisionTaskMatches = AssertTrue<
  [
    Exclude<keyof PlannedTask, (typeof TASK_DECISION_FIELDS)[number]>,
    Exclude<(typeof TASK_DECISION_FIELDS)[number], keyof PlannedTask>,
  ] extends [never, never]
    ? true
    : false
>;

function contract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    objective: "Original objective",
    requirements: ["Keep architecture depth"],
    affectedPages: ["dashboard"],
    reuseComponents: ["Hero"],
    allowedPaths: ["frontend/**", "app-spec/**"],
    protectedPaths: [],
    exclusions: [],
    acceptanceCriteria: ["Build passes"],
    testRequirements: ["Typecheck"],
    tasks: [
      {
        id: "core-theme",
        title: "Core theme",
        objective: "Apply the palette",
        ownedPaths: ["frontend/app/globals.css"],
        affectedPages: ["dashboard"],
        reuseComponents: ["Hero"],
        acceptanceCriteria: ["Tokens match"],
        testDescriptors: [],
      },
    ],
    ...overrides,
  };
}

describe("enforced non-destructive plan repair", () => {
  test("normalizes issue paths to addressable merge cells only", () => {
    expect(normalizeRepairCellPath("contract.objective")).toBe("objective");
    expect(normalizeRepairCellPath("objective")).toBe("objective");
    expect(normalizeRepairCellPath("contract.tasks[0].acceptanceCriteria")).toBe(
      "tasks[0].acceptanceCriteria"
    );
    expect(normalizeRepairCellPath("contract.tasks[2]")).toBe("tasks[2]");
    expect(normalizeRepairCellPath("contract.tasks")).toBe("tasks");
    expect(normalizeRepairCellPath("contract.notAField")).toBeNull();
    expect(normalizeRepairCellPath("contract.tasks[0].notAField")).toBeNull();
    expect(normalizeRepairCellPath("contract.tasks[0].acceptanceCriteria[1]")).toBeNull();
    expect(normalizeRepairCellPaths(["contract.objective", "contract.bogus"])).toEqual({
      cells: ["objective"],
      unaddressable: ["contract.bogus"],
    });
  });

  test("only allowed cells are read from the reply; every other field stays identical", () => {
    const base = contract();
    const baseSnapshot = JSON.stringify(base);
    const reply = contract({
      objective: "HIJACKED objective",
      affectedPages: ["open_orders"],
      allowedPaths: ["frontend/**"],
      tasks: [
        {
          ...(contract().tasks as Record<string, unknown>[])[0],
          title: "HIJACKED title",
          acceptanceCriteria: ["Repaired criterion"],
          reuseComponents: ["Repaired"],
        },
      ],
    });

    const result = applyEnforcedPlanMerge(base, reply, [
      "contract.tasks[0].acceptanceCriteria",
    ]);
    expect(result.merged).not.toBeNull();
    expect(result.appliedCells).toEqual(["tasks[0].acceptanceCriteria"]);
    expect(result.skippedCells).toEqual([]);

    const merged = result.merged!;
    expect(merged.objective).toBe("Original objective");
    expect(merged.affectedPages).toEqual(["dashboard"]);
    expect(merged.allowedPaths).toEqual(["frontend/**", "app-spec/**"]);
    const task = (merged.tasks as Record<string, unknown>[])[0]!;
    expect(task.title).toBe("Core theme");
    expect(task.reuseComponents).toEqual(["Hero"]);
    expect(task.acceptanceCriteria).toEqual(["Repaired criterion"]);
    // Inputs are not mutated.
    expect(JSON.stringify(base)).toBe(baseSnapshot);
  });

  test("applies multiple top-level and task cells independently", () => {
    const base = contract();
    const reply = contract({
      affectedPages: ["dashboard", "/orgs/[orgId]/app"],
      tasks: [
        {
          ...(contract().tasks as Record<string, unknown>[])[0],
          affectedPages: ["dashboard", "/orgs/[orgId]/app/setup"],
          acceptanceCriteria: ["Fixed"],
        },
      ],
    });
    const result = applyEnforcedPlanMerge(base, reply, [
      "contract.affectedPages",
      "contract.tasks[0].affectedPages",
      "contract.tasks[0].acceptanceCriteria",
    ]);
    expect(result.merged!.affectedPages).toEqual(["dashboard", "/orgs/[orgId]/app"]);
    const task = (result.merged!.tasks as Record<string, unknown>[])[0]!;
    expect(task.affectedPages).toEqual(["dashboard", "/orgs/[orgId]/app/setup"]);
    expect(task.acceptanceCriteria).toEqual(["Fixed"]);
    expect(result.merged!.objective).toBe("Original objective");
  });

  test("supports whole tasks replacement only when the tasks cell is the error", () => {
    const base = contract();
    const twoTasks = [
      ...(contract().tasks as Record<string, unknown>[]),
      {
        ...(contract().tasks as Record<string, unknown>[])[0],
        id: "second",
        title: "Second",
      },
    ];
    const reply = contract({ tasks: twoTasks });
    const result = applyEnforcedPlanMerge(base, reply, ["contract.tasks"]);
    expect(result.appliedCells).toEqual(["tasks"]);
    expect((result.merged!.tasks as unknown[]).length).toBe(2);

    const wrongCell = applyEnforcedPlanMerge(base, reply, [
      "contract.tasks[0].title",
    ]);
    expect((wrongCell.merged!.tasks as unknown[]).length).toBe(1);
    expect((wrongCell.merged!.tasks as Record<string, unknown>[])[0]!.title).toBe(
      "Core theme"
    );
  });

  test("missing allowed fields are skipped and non-object inputs cannot merge", () => {
    const base = contract();
    const partialReply = { tasks: [{ acceptanceCriteria: ["Only patch"] }] };
    const partial = applyEnforcedPlanMerge(base, partialReply, [
      "contract.tasks[0].acceptanceCriteria",
    ]);
    expect(partial.merged).not.toBeNull();
    expect(
      (partial.merged!.tasks as Record<string, unknown>[])[0]!.acceptanceCriteria
    ).toEqual(["Only patch"]);
    expect((partial.merged!.tasks as Record<string, unknown>[])[0]!.id).toBe("core-theme");

    const missing = applyEnforcedPlanMerge(base, { objective: "Changed" }, [
      "contract.affectedPages",
    ]);
    expect(missing.merged!.affectedPages).toEqual(["dashboard"]);
    expect(missing.skippedCells).toEqual(["affectedPages"]);

    expect(applyEnforcedPlanMerge(base, null, ["objective"]).merged).toBeNull();
    expect(applyEnforcedPlanMerge([], contract(), ["objective"]).merged).toBeNull();
  });

  test("cell covering treats required parent cells as covering descendants", () => {
    expect(cellCoveredByRequired("tasks[0].acceptanceCriteria", ["tasks[0].acceptanceCriteria"])).toBe(
      true
    );
    expect(cellCoveredByRequired("tasks[0].id", ["tasks[0]"])).toBe(true);
    expect(cellCoveredByRequired("tasks[1].id", ["tasks"])).toBe(true);
    expect(cellCoveredByRequired("objective", ["tasks"])).toBe(false);
    expect(cellCoveredByRequired("tasks[10].id", ["tasks[1]"])).toBe(false);
  });

  test("repair and decision vocabularies match the contract field sets", () => {
    expect([...CONTRACT_DECISION_FIELDS]).toEqual(
      TOP_LEVEL_FIELD_KEYS.filter((key) => key !== "tasks")
    );
    expect([...TASK_DECISION_FIELDS]).toEqual([...TASK_FIELD_KEYS]);
  });

  test("every current validation issue path normalizes to a repair cell", () => {
    const validTask = (contract().tasks as Record<string, unknown>[])[0]!;
    const baseTask = { ...validTask };
    const cases: Array<Record<string, unknown>> = [
      { objective: 1 },
      { requirements: "not-an-array" },
      { affectedPages: [1] },
      { reuseComponents: "not-an-array" },
      { allowedPaths: [1] },
      { protectedPaths: "not-an-array" },
      { exclusions: [1] },
      { acceptanceCriteria: "not-an-array" },
      { testRequirements: [1] },
      { appSpec: { invalid: true } },
      { tasks: "not-an-array" },
      { tasks: [] },
      {
        tasks: [0, 1, 2, 3].map((index) => ({
          ...baseTask,
          id: `task-${index}`,
        })),
      },
      { tasks: [null] },
      { tasks: [{ ...baseTask, id: "BAD ID" }] },
      { tasks: [{ ...baseTask, ownedPaths: "not-an-array" }] },
      { tasks: [{ ...baseTask, ownedPaths: [] }] },
      { tasks: [{ ...baseTask, testDescriptors: "not-an-array" }] },
      { tasks: [{ ...baseTask, testDescriptors: [{ kind: "bogus" }] }] },
      { tasks: [{ ...baseTask, title: 1 }] },
      { tasks: [{ ...baseTask, objective: 1 }] },
      { tasks: [{ ...baseTask, affectedPages: [1] }] },
      { tasks: [{ ...baseTask, reuseComponents: [1] }] },
      { tasks: [{ ...baseTask, acceptanceCriteria: [1] }] },
    ];
    const seenCells = new Set<string>();
    for (const override of cases) {
      const inspection = inspectTaskContract(contract(override));
      expect(inspection.errors.length).toBeGreaterThan(0);
      for (const issue of inspection.issues) {
        const cell = normalizeRepairCellPath(issue.path);
        expect(cell, `unmapped issue path ${issue.path}`).not.toBeNull();
        if (cell) seenCells.add(cell);
      }
    }
    expect([...seenCells].sort()).toEqual(
      [
        "affectedPages",
        "allowedPaths",
        "acceptanceCriteria",
        "appSpec",
        "exclusions",
        "objective",
        "protectedPaths",
        "requirements",
        "reuseComponents",
        "tasks",
        "tasks[0]",
        "tasks[0].acceptanceCriteria",
        "tasks[0].affectedPages",
        "tasks[0].id",
        "tasks[0].objective",
        "tasks[0].ownedPaths",
        "tasks[0].reuseComponents",
        "tasks[0].testDescriptors",
        "tasks[0].title",
        "testRequirements",
      ].sort()
    );
    expect(normalizeRepairCellPath("contract.tasks[0].affectedPages")).toBe(
      "tasks[0].affectedPages"
    );
    expect(normalizeRepairCellPath("contract.affectedPages")).toBe("affectedPages");
  });

  test("coarse cells permit whole-container replacement by design", () => {
    const base = contract({ appSpec: { version: "old" } });
    const reply = contract({ appSpec: { version: "new", extra: true } });
    const appSpecMerge = applyEnforcedPlanMerge(base, reply, ["contract.appSpec"]).merged!;
    expect(appSpecMerge.appSpec).toEqual({ version: "new", extra: true });

    const task = (contract().tasks as Record<string, unknown>[])[0]!;
    const base2 = contract({
      tasks: [{ ...task, acceptanceCriteria: ["x".repeat(260), "Keep me"] }],
    });
    const reply2 = contract({
      tasks: [{ ...task, acceptanceCriteria: ["Fixed", "Changed too"] }],
    });
    const criteriaMerge = applyEnforcedPlanMerge(base2, reply2, [
      "contract.tasks[0].acceptanceCriteria",
    ]).merged!;
    expect(
      (criteriaMerge.tasks as Record<string, unknown>[])[0]!.acceptanceCriteria
    ).toEqual(["Fixed", "Changed too"]);
  });
});
