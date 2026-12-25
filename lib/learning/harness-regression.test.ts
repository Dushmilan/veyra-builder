import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyFailure } from "./classify";
import { classifyStagnation, emptyProgressSignals, evaluateProgress, resolveProgressPolicy } from "./progress";
import { buildContractBoundaryReport, reportFromError, resolveDiscoveryRepairPolicy } from "./contract-errors";

interface RegressionCase {
  id: string;
  source: string;
  message: string;
  domain: string;
  code: string;
  agentAttributable: boolean;
}

const fixture = JSON.parse(
  readFileSync(join(__dirname, "fixtures", "harness-regression-cases.json"), "utf8")
) as { schema: string; cases: RegressionCase[] };

describe("harness regression fixtures (R-008 and benchmark stagnation evidence)", () => {
  test("fixture file is well-formed and uniquely identified", () => {
    expect(fixture.schema).toBe("veyra-harness-regression-cases-1");
    expect(fixture.cases.length).toBeGreaterThanOrEqual(10);
    const ids = fixture.cases.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of fixture.cases) {
      expect(entry.source).toBeTruthy();
      expect(entry.message).toBeTruthy();
    }
  });

  test("every observed failure class maps deterministically and only agent behaviour is attributable", () => {
    for (const entry of fixture.cases) {
      const result = classifyFailure(entry.message);
      expect(result.domain, entry.id).toBe(entry.domain);
      expect(result.code, entry.id).toBe(entry.code);
      expect(result.agentAttributable, entry.id).toBe(entry.agentAttributable);
    }
  });

  test("stagnation evidence is classified as no-mutation progress and guides a bounded recovery", () => {
    const signals = { ...emptyProgressSignals(), toolCalls: 61, readCalls: 61, searchCalls: 0, editToolCalls: 0 };
    const checkpoint = evaluateProgress(signals, resolveProgressPolicy("implement", {}));
    expect(checkpoint.stuck).toBe(true);
    expect(checkpoint.phase).toBe("blocked");
    const classification = classifyStagnation("tool_calls", signals);
    expect(classification.interpretedAs).toBe("no_mutation_progress");
    expect(classification.recovery).toBe("replan_with_contract_scope_and_edit_early");
  });

  test("invalid blueprint evidence produces structured repair diagnostics without weakening rejection", () => {
    const message = fixture.cases.find((entry) => entry.id === "r008-04-bk-01-invalid-groupby")!.message;
    const report = reportFromError("blueprint_contract", new Error(message));
    expect(report.kind).toBe("blueprint_contract");
    expect(report.ok).toBe(false);
    expect(report.repairable).toBe(true);
    expect(report.issues.some((issue) => issue.message.includes("workflow/select"))).toBe(true);
    expect(resolveDiscoveryRepairPolicy({}).allowRetry).toBe(false);
    const forbidden = buildContractBoundaryReport("task_contract", [
      "contract.allowedPaths: protected path is not allowed",
    ]);
    expect(forbidden.repairable).toBe(false);
  });
});
