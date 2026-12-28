import type { Scenario } from "./contracts";

export interface VerificationImpact {
  requirements?: string[];
  capabilities?: string[];
  entities?: string[];
  workflows?: string[];
  roles?: string[];
  rules?: string[];
  pages?: string[];
}

export interface RegressionSelection {
  mode: "targeted" | "full_suite";
  scenarioIds: string[];
  matchedBy: Record<string, string[]>;
  reason: string;
}

function refsForScenario(scenario: Scenario): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const add = (kind: string, values: Iterable<string>): void => {
    const set = map.get(kind) ?? new Set<string>();
    for (const value of values) set.add(value);
    map.set(kind, set);
  };
  add("requirements", scenario.traceability.requirementRefs);
  add("capabilities", scenario.traceability.domainRefs.capabilities ?? []);
  add("entities", scenario.traceability.domainRefs.entities ?? []);
  add("workflows", scenario.traceability.domainRefs.workflows ?? []);
  add("roles", [
    ...(scenario.traceability.domainRefs.roles ?? []),
    ...scenario.actors.map((actor) => actor.role),
  ]);
  add("rules", scenario.traceability.domainRefs.rules ?? []);
  for (const assertion of scenario.expectedState) {
    map.get("entities")!.add(assertion.entity);
    if (assertion.kind === "relationship") map.get("entities")!.add(assertion.targetEntity);
  }
  for (const invariant of scenario.businessInvariants ?? []) {
    map.get("entities")!.add(invariant.assertion.entity);
    if (invariant.assertion.kind === "relationship") map.get("entities")!.add(invariant.assertion.targetEntity);
  }
  return map;
}

/**
 * Select targeted regression scenarios from an impact set supplied by the
 * existing domain incrementality analysis or by failure traceability. When no
 * safe scope can be established, the caller must fall back to the full suite.
 */
export function selectRegressionScenarios(input: {
  failedScenarioId?: string | null;
  impact: VerificationImpact;
  scenarios: Scenario[];
}): RegressionSelection {
  const sorted = [...input.scenarios].sort((a, b) => a.id.localeCompare(b.id));
  const impactEntries = Object.entries(input.impact).filter(
    (entry): entry is [string, string[]] => Array.isArray(entry[1]) && entry[1].length > 0
  );
  if (impactEntries.length === 0) {
    return {
      mode: "full_suite",
      scenarioIds: sorted.map((scenario) => scenario.id),
      matchedBy: {},
      reason: "no reliable impact scope; full suite required",
    };
  }

  const selected = new Set<string>();
  if (input.failedScenarioId) selected.add(input.failedScenarioId);
  const matchedBy: Record<string, string[]> = {};
  for (const scenario of sorted) {
    const refs = refsForScenario(scenario);
    let matched = scenario.id === input.failedScenarioId;
    for (const [kind, values] of impactEntries) {
      const scenarioValues = refs.get(kind);
      if (!scenarioValues) continue;
      const overlap = values.filter((value) => scenarioValues.has(value));
      if (overlap.length > 0) {
        matched = true;
        const key = `${scenario.id}:${kind}`;
        matchedBy[key] = [...new Set([...(matchedBy[key] ?? []), ...overlap])].sort();
      }
    }
    if (matched) selected.add(scenario.id);
  }

  const known = new Set(sorted.map((scenario) => scenario.id));
  if (input.failedScenarioId && !known.has(input.failedScenarioId)) {
    return {
      mode: "full_suite",
      scenarioIds: sorted.map((scenario) => scenario.id),
      matchedBy,
      reason: "failed scenario is not present in the available suite; full suite required",
    };
  }

  return {
    mode: "targeted",
    scenarioIds: sorted.map((scenario) => scenario.id).filter((id) => selected.has(id)),
    matchedBy,
    reason: input.failedScenarioId
      ? "failing scenario plus scenarios sharing impact references"
      : "scenarios sharing impact references",
  };
}
