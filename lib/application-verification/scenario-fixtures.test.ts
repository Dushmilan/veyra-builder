import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { getDomainArchitectureFixture } from "../domain-architecture/fixtures";
import { computeBusinessCoverage } from "./coverage";
import { loadBusinessDossier } from "./dossier";
import { loadScenarioSuite, validatedScenarios } from "./scenario-registry";

const SCENARIO_ROOT = resolve("verification/scenarios");
const DOSSIER_PATH = resolve("verification/dossiers/copper-kettle-wholesale.v1.json");
const NEGATIVE_CONTROL_ROOT = resolve("verification/negative-controls/copper-kettle-wholesale");
const DATASET_PATH = resolve("verification/datasets/copper-kettle-current-catalog.v1.json");

describe("shipped scenario fixtures", () => {
  it("validates the Copper Kettle dossier and scenarios against its frozen business domain", () => {
    const loaded = loadBusinessDossier(DOSSIER_PATH);
    expect(loaded.dossier.review?.status).toBe("reviewed");
    expect(loaded.dossier.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ref: "scripts/research-briefs.ts#WHOLESALE_BRIEF",
          sha256: "d53c221b1ff1c6e28204be714be1fa21be5ff8250b91706805884e95253cba47",
        }),
      ])
    );
    const dataset = JSON.parse(
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require("node:fs").readFileSync(DATASET_PATH, "utf8")
    ) as { schema: string; rows: unknown[] };
    expect(dataset.schema).toBe("veyra-verification-dataset-1");
    expect(dataset.rows).toHaveLength(7);

    const directory = resolve(SCENARIO_ROOT, "copper-kettle-wholesale");
    const structural = loadScenarioSuite(directory, { domain: loaded.domain, mode: "structural" });
    expect(structural.valid).toBe(true);
    expect(structural.duplicateIds).toEqual([]);
    expect(validatedScenarios(structural)).toHaveLength(3);
    for (const scenario of validatedScenarios(structural)) {
      expect(scenario.provenance.reviewStatus).toBe("reviewed");
      expect(scenario.provenance.reviewer).toContain("not a human domain expert");
      expect(scenario.provenance.authority).toBe("provisional");
      const refs = scenario.provenance.sourceRefs.join("\n");
      expect(refs).toContain("verification/dossiers/copper-kettle-wholesale.v1.json");
      expect(refs).toContain(`dossier-sha256:${loaded.dossierDigest}`);
      expect(refs).toContain(`domain-bundle-sha256:${loaded.domainBundleDigest}`);
      expect(refs).toContain("verification/datasets/copper-kettle-current-catalog.v1.json");
    }

    const execution = loadScenarioSuite(directory, { domain: loaded.domain, mode: "execution" });
    expect(execution.valid).toBe(true);
    const gate = loadScenarioSuite(directory, { domain: loaded.domain, mode: "gate" });
    expect(gate.valid).toBe(false);
    for (const entry of gate.scenarios) {
      expect(entry.validation.issues.map((issue) => issue.code)).toContain("SCENARIO_NOT_AUTHORITATIVE");
      expect(entry.validation.issues.map((issue) => issue.code)).not.toContain("SCENARIO_NOT_REVIEWED");
    }

    const coverage = computeBusinessCoverage(loaded.domain, validatedScenarios(structural), {
      domainKey: loaded.dossier.id,
    });
    expect(coverage.provisional).toBe(true);
    expect(coverage.authoritativeScenarioCount).toBe(0);
    expect(coverage.scenarioCount).toBe(3);
    expect(coverage.axes.requirements.covered).toBe(6);
    expect(coverage.axes.entities.covered).toBe(3);
    expect(coverage.axes.relationships.covered).toBe(2);
    expect(coverage.axes.workflows.covered).toBe(1);
    expect(coverage.axes.rules.covered).toBe(4);
    expect(coverage.permissions).toEqual(
      expect.arrayContaining(["wholesale_order.create", "wholesale_order.transition", "setup.load"])
    );
    expect(coverage.assertions.negativeConditions).toBeGreaterThanOrEqual(1);
    expect(coverage.assertions.relationshipAssertions).toBeGreaterThanOrEqual(2);
    expect(coverage.assertions.persistedStateAssertions).toBeGreaterThanOrEqual(8);

    // Negative controls are structurally valid but never discovered by the gate suite.
    const negative = loadScenarioSuite(NEGATIVE_CONTROL_ROOT, { domain: loaded.domain, mode: "execution" });
    expect(negative.valid).toBe(true);
    expect(validatedScenarios(negative)).toHaveLength(1);
    expect(negative.scenarios[0]!.scenario!.id).toBe("ck-negative-control-deliberate-wrong-status");
    expect(
      validatedScenarios(structural).map((scenario) => scenario.id)
    ).not.toContain("ck-negative-control-deliberate-wrong-status");
    expect(negative.directory).not.toBe(structural.directory);
    expect(JSON.stringify(validatedScenarios(structural))).not.toContain("NEGATIVE CONTROL");
  });

  it("keeps physiotherapy and joinery fixtures provisional until domain review", () => {
    for (const [directoryName, fixtureId] of [
      ["northwind-physiotherapy", "physiotherapy"],
      ["oak-iron-joinery", "joinery"],
    ] as const) {
      const domain = getDomainArchitectureFixture(fixtureId).domain;
      const directory = resolve(SCENARIO_ROOT, directoryName);
      const structural = loadScenarioSuite(directory, { domain, mode: "structural" });
      expect(structural.valid).toBe(true);
      expect(validatedScenarios(structural)).toHaveLength(1);
      const scenario = validatedScenarios(structural)[0]!;
      expect(scenario.provenance.reviewStatus).toBe("candidate");
      expect(scenario.provenance.authority).toBe("provisional");
      expect(scenario.unresolvedExpectations?.length).toBeGreaterThan(0);

      const execution = loadScenarioSuite(directory, { domain, mode: "execution" });
      expect(execution.valid).toBe(false);
      expect(execution.scenarios[0]!.validation.issues.map((issue) => issue.code)).toEqual(
        expect.arrayContaining(["UNRESOLVED_EXPECTATION", "SCENARIO_NOT_REVIEWED"])
      );
    }
  });
});
