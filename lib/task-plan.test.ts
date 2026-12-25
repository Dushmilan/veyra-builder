import { describe, expect, test } from "vitest";
import { clampTaskContract, validateTaskContract } from "./contracts";
import {
  MAX_PLAN_TASKS,
  MAX_TASK_ACCEPTANCE_CRITERION_LENGTH,
  MAX_TASK_REUSE_COMPONENTS,
  formatTaskPromptBlock,
  inspectPlannedTasks,
  legacyTaskForContract,
  resolveImplementTasks,
  validatePlannedTasks,
  type PlannedTask,
} from "./task-plan";

function task(overrides: Partial<PlannedTask> = {}): PlannedTask {
  return {
    id: "core-theme",
    title: "Core theme",
    objective: "Apply the customer palette and shared tokens.",
    ownedPaths: ["frontend/app/globals.css"],
    affectedPages: ["dashboard"],
    reuseComponents: ["Hero"],
    acceptanceCriteria: ["Theme colors match the brief"],
    testDescriptors: [
      {
        kind: "typecheck",
        target: "frontend",
        expectation: "TypeScript compiles cleanly",
      },
    ],
    ...overrides,
  };
}

describe("bounded task decomposition", () => {
  test("validates up to 3 ordered tasks with structured test descriptors", () => {
    const input = [
      task(),
      task({ id: "setup-flow", title: "Setup flow", ownedPaths: ["frontend/app/setup/**"] }),
      task({ id: "integration", title: "Integration", ownedPaths: ["frontend/app/pricing/**"] }),
    ];
    const out = validatePlannedTasks(input);
    expect(out.map((t) => t.id)).toEqual(["core-theme", "setup-flow", "integration"]);
    expect(out[0]!.testDescriptors[0]).toEqual(input[0]!.testDescriptors[0]);
  });

  test("rejects too many tasks, duplicate ids, and excessive descriptors", () => {
    const four = [task(), task({ id: "setup-flow" }), task({ id: "integration" }), task({ id: "extra" })];
    expect(() => validatePlannedTasks(four)).toThrow(/at most 3 tasks/i);
    expect(MAX_PLAN_TASKS).toBe(3);
    expect(() => validatePlannedTasks([task(), task()])).toThrow(/duplicate task id/i);
    expect(() =>
      validatePlannedTasks([
        task({
          testDescriptors: Array.from({ length: 9 }, () => ({
            kind: "unit" as const,
            target: "x",
            expectation: "y",
          })),
        }),
      ])
    ).toThrow(/at most 8 entries/i);
  });

  test("validates descriptor kinds and required strings", () => {
    expect(() =>
      validatePlannedTasks([
        task({
          testDescriptors: [
            { kind: "unknown" as never, target: "x", expectation: "y" },
          ],
        }),
      ])
    ).toThrow(/kind: must be one of/i);
    expect(() => validatePlannedTasks([task({ ownedPaths: [] })])).toThrow(
      /ownedPaths: must contain at least one/i
    );
  });

  test("collects every task schema error in one inspection", () => {
    const inspection = inspectPlannedTasks([
      task({
        reuseComponents: Array.from(
          { length: MAX_TASK_REUSE_COMPONENTS + 1 },
          (_, index) => `Component${index}`
        ),
        acceptanceCriteria: [
          "x".repeat(MAX_TASK_ACCEPTANCE_CRITERION_LENGTH + 5),
        ],
      }),
    ]);
    expect(inspection.tasks).toBeNull();
    expect(inspection.errors).toEqual(
      expect.arrayContaining([
        `contract.tasks[0].reuseComponents: must have at most ${MAX_TASK_REUSE_COMPONENTS} entries`,
        `contract.tasks[0].acceptanceCriteria[0]: must be at most ${MAX_TASK_ACCEPTANCE_CRITERION_LENGTH} chars`,
      ])
    );
    expect(inspection.errors).toHaveLength(2);
    expect(inspection.issues.map((issue) => issue.path)).toEqual([
      "contract.tasks[0].reuseComponents",
      "contract.tasks[0].acceptanceCriteria",
    ]);
    expect(() => validatePlannedTasks([task()])).not.toThrow();
    expect(inspectPlannedTasks([task()]).issues).toEqual([]);
  });

  test("contract validation and clamp preserve in-scope task ownership", () => {
    const contract = validateTaskContract({
      objective: "Restyle and wire the pricing page",
      requirements: ["Bigger headline"],
      affectedPages: ["dashboard"],
      reuseComponents: ["Hero"],
      allowedPaths: ["frontend/**", "app-spec/**"],
      protectedPaths: [],
      exclusions: [],
      acceptanceCriteria: ["Headline is larger"],
      testRequirements: ["Hero renders"],
      tasks: [
        task({
          ownedPaths: [
            "frontend/app/globals.css",
            "backend/evil.ts",
            "frontend/**",
          ],
        }),
      ],
    });
    const clamped = clampTaskContract(contract);
    expect(clamped.tasks).toHaveLength(1);
    expect(clamped.tasks![0]!.ownedPaths).toEqual([
      "frontend/app/globals.css",
      "frontend/**",
    ]);
    expect(clamped.tasks![0]!.ownedPaths).not.toContain("backend/evil.ts");
  });

  test("clamp narrows task owned paths to allowed contract scope", () => {
    const contract = clampTaskContract(
      validateTaskContract({
        objective: "Theme work",
        requirements: [],
        affectedPages: [],
        reuseComponents: [],
        allowedPaths: ["frontend/app/globals.css"],
        protectedPaths: [],
        exclusions: [],
        acceptanceCriteria: [],
        testRequirements: [],
        tasks: [
          task({
            ownedPaths: ["frontend/app/globals.css", "frontend/app/other.tsx", "backend/x.ts"],
          }),
        ],
      })
    );
    expect(contract.tasks![0]!.ownedPaths).toEqual(["frontend/app/globals.css"]);
  });

  test("resolveImplementTasks falls back to one contract task", () => {
    const fallback = resolveImplementTasks({
      objective: "Update dashboard",
      requirements: [],
      affectedPages: ["dashboard"],
      reuseComponents: [],
      allowedPaths: ["frontend/**"],
      acceptanceCriteria: [],
      testRequirements: ["Dashboard renders"],
    });
    expect(fallback).toHaveLength(1);
    expect(fallback[0]!.id).toBe("contract");
    expect(fallback[0]!.ownedPaths).toEqual(["frontend/**"]);
    expect(fallback[0]!.testDescriptors[0]).toMatchObject({ kind: "behavior", target: "contract" });

    const decomposed = resolveImplementTasks({
      objective: "Update dashboard",
      affectedPages: [],
      reuseComponents: [],
      allowedPaths: ["frontend/**"],
      acceptanceCriteria: [],
      testRequirements: [],
      tasks: [task()],
    });
    expect(decomposed[0]!.id).toBe("core-theme");
  });

  test("formats a bounded task prompt block with descriptors", () => {
    const block = formatTaskPromptBlock(task(), 1, 3);
    expect(block).toContain("=== CURRENT TASK 2/3 (core-theme) ===");
    expect(block).toContain("Owned paths: frontend/app/globals.css");
    expect(block).toContain("Structured test descriptors");
    expect(block).toContain("=== END CURRENT TASK 2/3 ===");
    const legacy = legacyTaskForContract({
      objective: "Do a thing",
      affectedPages: [],
      reuseComponents: [],
      allowedPaths: ["frontend/**"],
      acceptanceCriteria: [],
      testRequirements: [],
    });
    expect(legacy.id).toBe("contract");
    expect(legacy.ownedPaths).toEqual(["frontend/**"]);
  });
});
