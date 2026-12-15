import { expect, test } from "vitest";
import { agentTimeoutMs, assertModelId, modelForRole } from "./models";

test("defaults per role", () => {
  expect(modelForRole("plan", {})).toBe("opencode-go/glm-5.3");
  expect(modelForRole("implement", {})).toBe("opencode-go/muse-ember-1.1-free");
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
