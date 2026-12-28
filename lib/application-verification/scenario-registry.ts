import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DomainModel } from "../domain-architecture/domain-model";
import { canonicalJson, sha256Hex } from "../learning/util";
import type { Scenario, ScenarioValidationIssue } from "./contracts";
import { validateScenario, type ScenarioValidationMode } from "./scenario-validation";

export interface LoadedScenario {
  path: string;
  scenario: Scenario | null;
  digest: string | null;
  validation: { ok: boolean; issues: ScenarioValidationIssue[] };
}

export interface ScenarioSuite {
  directory: string;
  scenarios: LoadedScenario[];
  valid: boolean;
  digest: string;
  duplicateIds: string[];
}

export function computeScenarioSuiteDigest(entries: Array<{ id: string; version: string; digest: string }>): string {
  const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id) || a.version.localeCompare(b.version));
  return sha256Hex(canonicalJson(sorted));
}

/**
 * Load evaluator-owned JSON scenarios from a directory. No scenario is
 * imported by generation prompts. Invalid scenarios remain visible in the
 * suite report and never cause application execution.
 */
export function loadScenarioSuite(
  directory: string,
  opts: {
    domain?: DomainModel | null;
    mode?: ScenarioValidationMode;
  } = {}
): ScenarioSuite {
  const resolved = resolve(directory);
  if (!existsSync(resolved)) throw new Error(`scenario directory does not exist: ${resolved}`);
  const files = readdirSync(resolved)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const scenarios: LoadedScenario[] = [];
  const seen = new Map<string, number>();
  const duplicateIds: string[] = [];

  for (const name of files) {
    const path = join(resolved, name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      scenarios.push({
        path,
        scenario: null,
        digest: null,
        validation: {
          ok: false,
          issues: [
            {
              code: "INVALID_JSON",
              path: "$",
              message: error instanceof Error ? error.message : String(error),
            },
          ],
        },
      });
      continue;
    }
    const validation = validateScenario(parsed, { domain: opts.domain, mode: opts.mode ?? "execution" });
    if (validation.scenario) {
      const count = (seen.get(validation.scenario.id) ?? 0) + 1;
      seen.set(validation.scenario.id, count);
      if (count > 1) duplicateIds.push(validation.scenario.id);
    }
    scenarios.push({
      path,
      scenario: validation.scenario,
      digest: validation.digest,
      validation: { ok: validation.ok, issues: validation.issues },
    });
  }

  const digestEntries = scenarios
    .filter((entry) => entry.scenario && entry.digest)
    .map((entry) => ({
      id: entry.scenario!.id,
      version: entry.scenario!.version,
      digest: entry.digest!,
    }));
  const uniqueDuplicates = [...new Set(duplicateIds)];
  return {
    directory: resolved,
    scenarios,
    valid:
      scenarios.length > 0 &&
      scenarios.every((entry) => entry.validation.ok) &&
      uniqueDuplicates.length === 0,
    digest: computeScenarioSuiteDigest(digestEntries),
    duplicateIds: uniqueDuplicates,
  };
}

export function validatedScenarios(suite: ScenarioSuite): Scenario[] {
  return suite.scenarios.filter((entry) => entry.scenario && entry.validation.ok).map((entry) => entry.scenario!);
}
