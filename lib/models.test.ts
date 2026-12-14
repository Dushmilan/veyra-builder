import { expect, test } from "vitest";
import { assertModelId, modelForRole } from "./models";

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
