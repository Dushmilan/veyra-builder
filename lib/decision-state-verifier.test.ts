import { describe, expect, test } from "vitest";
import { runR005FixtureConformance } from "./r005-fixture-runner";

describe("R-006 M4 — R-005 fixture conformance", () => {
  test("executes all 45 R-005 fixture cases with expected verdict/state/primary and required reasons", () => {
    const summary = runR005FixtureConformance();
    const failures = summary.outcomes
      .filter((o) => !o.passed)
      .map((o) => `${o.id}: ${o.problems.join("; ")}`);
    if (failures.length > 0) console.error("FIXTURE FAILURES:\n" + failures.join("\n"));
    expect(summary.fixtureCount).toBe(45);
    expect(summary.passed).toBe(45);
    expect(summary.failed).toBe(0);
  });
});
