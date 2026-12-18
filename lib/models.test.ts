import { expect, test } from "vitest";
import { agentTimeoutMs, assertModelId, modelForRole, resolveStageTimeoutMs } from "./models";

test("defaults per role", () => {
  expect(modelForRole("plan", {})).toBe("opencode-go/glm-5.3");
  expect(modelForRole("implement", {})).toBe("opencode-go/deepseek-v4.1-flash");
  expect(modelForRole("review", {})).toBe("opencode-go/deepseek-v4.1-flash");
});
test("env overrides win", () => {
  const env = { BUILDER_PLANNER_MODEL: "openrouter/z-ai/glm-5.3" };
  expect(modelForRole("plan", env)).toBe("openrouter/z-ai/glm-5.3");
});
test("malformed id rejected", () => {
  expect(() => assertModelId("glm5")).toThrow(/provider\/model/);
});
test("multi-segment and variant ids accepted", () => {
  expect(() => assertModelId("openrouter/z-ai/glm-5.3")).not.toThrow();
  expect(() => assertModelId("opencode-go/glm-5.3")).not.toThrow();
  expect(() => assertModelId("opencode-go/glm-5.3#high")).not.toThrow();
});
test("degenerate ids rejected", () => {
  expect(() => assertModelId("provider/model#")).toThrow(/provider\/model/);
  expect(() => assertModelId("provider//model")).toThrow(/provider\/model/);
});

test("timeout defaults per role (implement 20m; plan/review 5m)", () => {
  expect(agentTimeoutMs("plan", {})).toBe(5 * 60_000);
  expect(agentTimeoutMs("implement", {})).toBe(20 * 60_000);
  expect(agentTimeoutMs("review", {})).toBe(5 * 60_000);
});
test("per-role timeout env overrides win over generic fallback", () => {
  const env = {
    BUILDER_AGENT_TIMEOUT_MS: "777",
    BUILDER_PLAN_TIMEOUT_MS: "111",
    BUILDER_IMPLEMENT_TIMEOUT_MS: "222",
    BUILDER_REVIEW_TIMEOUT_MS: "333",
  };
  expect(agentTimeoutMs("plan", env)).toBe(111);
  expect(agentTimeoutMs("implement", env)).toBe(222);
  expect(agentTimeoutMs("review", env)).toBe(333);
});
test("generic BUILDER_AGENT_TIMEOUT_MS is the fallback for all roles", () => {
  const env = { BUILDER_AGENT_TIMEOUT_MS: "900000" };
  expect(agentTimeoutMs("plan", env)).toBe(900_000);
  expect(agentTimeoutMs("implement", env)).toBe(900_000);
  expect(agentTimeoutMs("review", env)).toBe(900_000);
});
test("invalid or non-positive timeout env values are ignored", () => {
  expect(agentTimeoutMs("implement", { BUILDER_IMPLEMENT_TIMEOUT_MS: "0" })).toBe(20 * 60_000);
  expect(agentTimeoutMs("implement", { BUILDER_IMPLEMENT_TIMEOUT_MS: "-5" })).toBe(20 * 60_000);
  expect(agentTimeoutMs("implement", { BUILDER_IMPLEMENT_TIMEOUT_MS: "abc" })).toBe(20 * 60_000);
  expect(agentTimeoutMs("implement", { BUILDER_IMPLEMENT_TIMEOUT_MS: "Infinity" })).toBe(20 * 60_000);
  expect(agentTimeoutMs("implement", { BUILDER_IMPLEMENT_TIMEOUT_MS: "" })).toBe(20 * 60_000);
  // Invalid role-specific env falls through to the generic fallback when valid.
  expect(
    agentTimeoutMs("review", {
      BUILDER_REVIEW_TIMEOUT_MS: "nope",
      BUILDER_AGENT_TIMEOUT_MS: "444444",
    })
  ).toBe(444_444);
  // Invalid generic too falls through to the role default.
  expect(
    agentTimeoutMs("review", {
      BUILDER_REVIEW_TIMEOUT_MS: "-1",
      BUILDER_AGENT_TIMEOUT_MS: "0",
    })
  ).toBe(5 * 60_000);
});

test("resolveStageTimeoutMs: per-stage override > pipeline timeoutMs > role env/default", () => {
  const env = {
    BUILDER_PLAN_TIMEOUT_MS: "111",
    BUILDER_IMPLEMENT_TIMEOUT_MS: "222",
    BUILDER_REVIEW_TIMEOUT_MS: "333",
  };
  // No explicit pipeline context: role resolver/env wins.
  expect(resolveStageTimeoutMs("plan", {}, env)).toBe(111);
  expect(resolveStageTimeoutMs("implement", {}, env)).toBe(222);
  expect(resolveStageTimeoutMs("review", {}, env)).toBe(333);
  // Pipeline-wide timeoutMs applies coherently to every stage.
  expect(resolveStageTimeoutMs("plan", { timeoutMs: 1_800_000 }, env)).toBe(1_800_000);
  expect(resolveStageTimeoutMs("implement", { timeoutMs: 1_800_000 }, env)).toBe(1_800_000);
  expect(resolveStageTimeoutMs("review", { timeoutMs: 1_800_000 }, env)).toBe(1_800_000);
  // Per-stage override wins over the pipeline-wide fallback.
  const ctx = {
    timeoutMs: 1_800_000,
    stageTimeouts: { review: 2_400_000, plan: 600_000 },
  };
  expect(resolveStageTimeoutMs("plan", ctx, env)).toBe(600_000);
  expect(resolveStageTimeoutMs("implement", ctx, env)).toBe(1_800_000);
  expect(resolveStageTimeoutMs("review", ctx, env)).toBe(2_400_000);
  // Invalid values are ignored rather than becoming immediate timeouts.
  expect(
    resolveStageTimeoutMs("review", { timeoutMs: 0, stageTimeouts: { review: -1 } }, env)
  ).toBe(333);
});
