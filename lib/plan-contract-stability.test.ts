import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  buildPlanContractStabilitySample,
  diffTaskContractDecisions,
  readPlanContractStabilitySamples,
  recordPlanContractStabilitySample,
  type PlanAttemptInput,
} from "./plan-contract-stability";
import { applyEnforcedPlanMerge } from "./plan-contract-repair";

function baseTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "core-theme",
    title: "Core theme",
    objective: "Apply the palette",
    ownedPaths: ["frontend/app/globals.css"],
    affectedPages: ["dashboard"],
    reuseComponents: ["Hero"],
    acceptanceCriteria: ["Tokens match"],
    testDescriptors: [],
    ...overrides,
  };
}

function contract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    objective: "Deliver the wholesale preview",
    requirements: ["Keep architecture depth"],
    affectedPages: ["dashboard"],
    reuseComponents: ["Hero"],
    allowedPaths: ["frontend/**", "app-spec/**"],
    protectedPaths: [],
    exclusions: [],
    acceptanceCriteria: ["Build passes"],
    testRequirements: ["Typecheck"],
    tasks: [baseTask()],
    ...overrides,
  };
}

function attempt(overrides: Partial<PlanAttemptInput> = {}): PlanAttemptInput {
  return {
    attempt: 0,
    phase: "initial",
    accepted: false,
    errorClasses: ["schema"],
    errors: [
      "contract.tasks[0].acceptanceCriteria[0]: must be at most 240 chars",
    ],
    durationMs: 100,
    usage: { input: 10, output: 5, total: 15 },
    parsed: contract(),
    contract: null,
    errorFields: ["tasks[0].acceptanceCriteria"],
    mergeEnforced: false,
    ...overrides,
  };
}

describe("H-08 plan contract stability", () => {
  test("structural diff uses top-level fields and positional task cells", () => {
    const first = contract();
    expect(diffTaskContractDecisions(first, contract())).toEqual({
      changedFields: [],
      decisionsChanged: 0,
      structurallyEqual: true,
    });

    const changed = contract({
      affectedPages: ["dashboard", "open_orders"],
      tasks: [baseTask({ acceptanceCriteria: ["Tokens match exactly"] })],
    });
    const diff = diffTaskContractDecisions(first, changed);
    expect(diff.structurallyEqual).toBe(false);
    expect(diff.changedFields).toEqual([
      "affectedPages",
      "tasks[0].acceptanceCriteria",
    ]);
    expect(diff.decisionsChanged).toBe(2);

    const addedTask = contract({
      tasks: [baseTask(), baseTask({ id: "second", title: "Second" })],
    });
    expect(diffTaskContractDecisions(first, addedTask).changedFields).toEqual(["tasks[1]"]);
  });

  test("required repair is not counted as a lost or altered decision", () => {
    const baseline = contract({
      tasks: [baseTask({ acceptanceCriteria: ["x".repeat(260)] })],
    });
    const repaired = contract({
      tasks: [baseTask({ acceptanceCriteria: ["Fits the schema"] })],
    });
    const sample = buildPlanContractStabilitySample({
      iterationId: 7,
      slug: "stability-org",
      kind: "generate",
      attempts: [
        attempt({
          attempt: 0,
          phase: "initial",
          parsed: baseline,
          errorFields: ["tasks[0].acceptanceCriteria"],
        }),
        attempt({
          attempt: 1,
          phase: "correction",
          accepted: true,
          errorClasses: [],
          errors: [],
          parsed: repaired,
          mergedContract: repaired,
          contract: repaired,
          errorFields: [],
          mergeEnforced: true,
          usage: { input: 4, output: 3, total: 7 },
        }),
      ],
      finalAccepted: true,
      nowMs: Date.UTC(2026, 11, 25),
    });
    expect(sample.schemaVersion).toBe(3);
    expect(sample.hypothesis).toBe("H-08");
    expect(sample.firstAttemptAccepted).toBe(false);
    expect(sample.finalAccepted).toBe(true);
    expect(sample.correctionCount).toBe(1);
    expect(sample.retryUsage).toEqual({ input: 4, output: 3, total: 7 });
    expect(sample.totalUsage).toEqual({ input: 14, output: 8, total: 22 });
    expect(sample.totalDurationMs).toBe(200);
    expect(sample.retryDurationMs).toBe(100);
    expect(sample.preservationEvaluable).toBe(true);
    expect(sample.decisionChanges.changedFields).toEqual([
      "tasks[0].acceptanceCriteria",
    ]);
    expect(sample.requiredFieldChanges).toEqual(["tasks[0].acceptanceCriteria"]);
    expect(sample.collateralFieldChanges).toEqual([]);
    expect(sample.structuralPreservation).toBe(true);
    expect(sample.decisionsLostOrAltered).toBe(0);
    expect(sample.attempts[1]!.mergeEnforced).toBe(true);
  });

  test("out-of-error field changes are classified as collateral drift", () => {
    const baseline = contract({
      tasks: [baseTask({ acceptanceCriteria: ["x".repeat(260)] })],
    });
    const repaired = contract({
      objective: "Changed objective",
      tasks: [baseTask({ acceptanceCriteria: ["Fits the schema"] })],
    });
    const sample = buildPlanContractStabilitySample({
      iterationId: 8,
      slug: "stability-org",
      kind: "iteration",
      attempts: [
        attempt({
          parsed: baseline,
          errorFields: ["tasks[0].acceptanceCriteria"],
        }),
        attempt({
          attempt: 1,
          phase: "correction",
          accepted: true,
          errorClasses: [],
          errors: [],
          parsed: repaired,
          mergedContract: repaired,
          contract: repaired,
          errorFields: [],
          mergeEnforced: true,
        }),
      ],
      finalAccepted: true,
    });
    expect(sample.requiredFieldChanges).toEqual(["tasks[0].acceptanceCriteria"]);
    expect(sample.collateralFieldChanges).toEqual(["objective"]);
    expect(sample.structuralPreservation).toBe(false);
    expect(sample.decisionsLostOrAltered).toBe(1);
  });

  test("post-acceptance clamp changes are reported separately from planner decisions", () => {
    const merged = contract();
    const effective = contract({ allowedPaths: ["frontend/**"] });
    const sample = buildPlanContractStabilitySample({
      iterationId: 9,
      slug: "stability-org",
      kind: "generate",
      attempts: [
        attempt({
          accepted: true,
          errorClasses: [],
          errors: [],
          parsed: merged,
          mergedContract: merged,
          contract: effective,
          errorFields: [],
        }),
      ],
      finalAccepted: true,
    });
    expect(sample.decisionChanges.changedFields).toEqual([]);
    expect(sample.collateralFieldChanges).toEqual([]);
    expect(sample.harnessAdjustedFields).toEqual(["allowedPaths"]);
    expect(sample.structuralPreservation).toBe(true);
    expect(sample.decisionsLostOrAltered).toBe(0);
    expect(sample.attempts[0]!.effectiveVsMergedChanges).toEqual(["allowedPaths"]);
    expect(sample.finalMergedSha256).not.toBe(sample.finalClampedSha256);
  });

  test("schema v3 separates raw planner proposals from enforced merge output", () => {
    const baseline = contract({
      objective: "Original objective",
      tasks: [baseTask({ acceptanceCriteria: ["x".repeat(260)] })],
    });
    const reply = contract({
      objective: "Hijacked objective",
      requirements: ["Keep architecture depth", "Unrelated extra requirement"],
      tasks: [baseTask({ acceptanceCriteria: ["Fits the schema", "Also changed"] })],
    });
    const merged = applyEnforcedPlanMerge(baseline, reply, [
      "contract.tasks[0].acceptanceCriteria",
    ]).merged!;
    const sample = buildPlanContractStabilitySample({
      iterationId: 13,
      slug: "stability-org",
      kind: "iteration",
      attempts: [
        attempt({
          attempt: 0,
          phase: "initial",
          parsed: baseline,
          mergedCandidate: baseline,
          repairBase: null,
          repairFields: [],
          errorFields: ["tasks[0].acceptanceCriteria"],
        }),
        attempt({
          attempt: 1,
          phase: "correction",
          accepted: true,
          errorClasses: [],
          errors: [],
          parsed: reply,
          mergedCandidate: merged,
          mergedContract: merged,
          contract: merged,
          repairBase: baseline,
          repairFields: ["tasks[0].acceptanceCriteria"],
          errorFields: [],
          mergeEnforced: true,
        }),
      ],
      finalAccepted: true,
    });

    const first = sample.attempts[0]!;
    expect(first.rawReplySha256).not.toBeNull();
    expect(first.mergedCandidateSha256).toBe(first.rawReplySha256);
    expect(first.rawVsRepairBaseChanges).toEqual([]);
    expect(first.attemptedOutsideAllowedChanges).toEqual([]);
    expect(sample.rawAttempt0Sha256).toBe(first.rawReplySha256);

    const correction = sample.attempts[1]!;
    expect(correction.repairFields).toEqual(["tasks[0].acceptanceCriteria"]);
    expect(correction.rawVsBaselineChanges).toEqual([
      "objective",
      "requirements",
      "tasks[0].acceptanceCriteria",
    ]);
    expect(correction.rawVsRepairBaseChanges).toEqual([
      "objective",
      "requirements",
      "tasks[0].acceptanceCriteria",
    ]);
    expect(correction.attemptedOutsideAllowedChanges).toEqual([
      "objective",
      "requirements",
    ]);
    expect(correction.mergedVsRepairBaseChanges).toEqual([
      "tasks[0].acceptanceCriteria",
    ]);
    expect(correction.mergedVsBaselineChanges).toEqual([
      "tasks[0].acceptanceCriteria",
    ]);
    expect(correction.effectiveVsMergedChanges).toEqual([]);
    expect(correction.rawReplySha256).not.toBeNull();
    expect(correction.mergedCandidateSha256).not.toBeNull();
    expect(correction.effectiveContractSha256).not.toBeNull();
    expect(sample.attemptedCollateralChanges).toEqual(["objective", "requirements"]);
    expect(sample.finalMergedSha256).toBe(correction.mergedCandidateSha256);
    expect(sample.finalClampedSha256).toBe(correction.effectiveContractSha256);
    expect(sample.requiredFieldChanges).toEqual(["tasks[0].acceptanceCriteria"]);
    expect(sample.collateralFieldChanges).toEqual([]);
    expect(sample.structuralPreservation).toBe(true);
    expect(sample.decisionsLostOrAltered).toBe(0);
  });

  test("coarse repair cell replacement is classified as required, not collateral", () => {
    const baseline = contract({ appSpec: { version: "old" } });
    const reply = contract({ appSpec: { version: "new", extra: true } });
    const merged = applyEnforcedPlanMerge(baseline, reply, ["contract.appSpec"]).merged!;
    const sample = buildPlanContractStabilitySample({
      iterationId: 14,
      slug: "stability-org",
      kind: "iteration",
      attempts: [
        attempt({
          attempt: 0,
          phase: "initial",
          parsed: baseline,
          mergedCandidate: baseline,
          errorFields: ["appSpec"],
        }),
        attempt({
          attempt: 1,
          phase: "correction",
          accepted: true,
          errorClasses: [],
          errors: [],
          parsed: reply,
          mergedCandidate: merged,
          mergedContract: merged,
          contract: merged,
          repairBase: baseline,
          repairFields: ["appSpec"],
          errorFields: [],
          mergeEnforced: true,
        }),
      ],
      finalAccepted: true,
    });
    expect(sample.requiredFieldChanges).toEqual(["appSpec"]);
    expect(sample.collateralFieldChanges).toEqual([]);
    expect(sample.attemptedCollateralChanges).toEqual([]);
    expect(sample.structuralPreservation).toBe(true);
  });

  test("JSON parse recovery and rejected plans are not preservation-evaluable", () => {
    const accepted = contract();
    const recovered = buildPlanContractStabilitySample({
      iterationId: 10,
      slug: "stability-org",
      kind: "iteration",
      attempts: [
        attempt({
          parsed: null,
          errorClasses: ["json"],
          errors: ["model output is not valid JSON"],
          errorFields: [],
        }),
        attempt({
          attempt: 1,
          phase: "correction",
          accepted: true,
          errorClasses: [],
          errors: [],
          parsed: accepted,
          mergedContract: accepted,
          contract: accepted,
          errorFields: [],
        }),
      ],
      finalAccepted: true,
    });
    expect(recovered.preservationEvaluable).toBe(false);
    expect(recovered.structuralPreservation).toBeNull();
    expect(recovered.decisionsLostOrAltered).toBeNull();
    expect(recovered.requiredFieldChanges).toEqual([]);
    expect(recovered.collateralFieldChanges).toEqual([]);

    const rejected = buildPlanContractStabilitySample({
      iterationId: 11,
      slug: "stability-org",
      kind: "iteration",
      attempts: [attempt(), attempt({ attempt: 1, phase: "correction" })],
      finalAccepted: false,
    });
    expect(rejected.preservationEvaluable).toBe(false);
    expect(rejected.structuralPreservation).toBeNull();
    expect(rejected.decisionsLostOrAltered).toBeNull();
  });

  test("infrastructure failures are recorded as attempts", () => {
    const sample = buildPlanContractStabilitySample({
      iterationId: 12,
      slug: "stability-org",
      kind: "generate",
      attempts: [
        attempt({
          accepted: false,
          errorClasses: ["infra"],
          errors: ["agent failed: timeout"],
          durationMs: 25,
          usage: null,
          parsed: null,
          errorFields: [],
        }),
      ],
      finalAccepted: false,
    });
    expect(sample.attempts[0]!.errorClasses).toEqual(["infra"]);
    expect(sample.totalDurationMs).toBe(25);
    expect(sample.preservationEvaluable).toBe(false);
  });

  test("records and reads schema v2 JSONL samples", () => {
    const dir = mkdtempSync(join(tmpdir(), "veyra-h08-"));
    try {
      const filePath = join(dir, "plan-contract-stability.jsonl");
      const accepted = contract();
      const sample = buildPlanContractStabilitySample({
        iterationId: 1,
        slug: "org",
        kind: "iteration",
        attempts: [
          attempt({
            accepted: true,
            errorClasses: [],
            errors: [],
            parsed: accepted,
            mergedContract: accepted,
            contract: accepted,
            errorFields: [],
          }),
        ],
        finalAccepted: true,
        nowMs: 0,
      });
      recordPlanContractStabilitySample(sample, { filePath });
      const read = readPlanContractStabilitySamples(filePath);
      expect(read).toHaveLength(1);
      expect(read[0]).toMatchObject({
        schemaVersion: 3,
        hypothesis: "H-08",
        iterationId: 1,
        firstAttemptAccepted: true,
        finalAccepted: true,
        structuralPreservation: true,
        decisionsLostOrAltered: 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
