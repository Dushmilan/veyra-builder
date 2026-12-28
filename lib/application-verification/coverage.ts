import type { DomainModel } from "../domain-architecture/domain-model";
import type { Scenario } from "./contracts";

export interface DomainAxisCoverage {
  covered: number;
  available: number;
  percent: number | null;
  coveredIds: string[];
  uncoveredIds: string[];
}

export interface AssertionCoverage {
  invariants: number;
  negativeConditions: number;
  permissionAssertions: number;
  relationshipAssertions: number;
  persistedStateAssertions: number;
}

export interface BusinessCoverageReport {
  schema: "veyra-application-verification-coverage-1";
  domain: string;
  scenarioCount: number;
  authoritativeScenarioCount: number;
  provisional: boolean;
  axes: {
    requirements: DomainAxisCoverage;
    capabilities: DomainAxisCoverage;
    entities: DomainAxisCoverage;
    relationships: DomainAxisCoverage;
    workflows: DomainAxisCoverage;
    roles: DomainAxisCoverage;
    rules: DomainAxisCoverage;
  };
  permissions: string[];
  assertions: AssertionCoverage;
  scenarios: Array<{
    id: string;
    version: string;
    authority: Scenario["provenance"]["authority"];
    reviewStatus: Scenario["provenance"]["reviewStatus"];
  }>;
}

function axis(availableIds: string[], covered: Set<string>): DomainAxisCoverage {
  const available = [...new Set(availableIds)].sort();
  const coveredIds = available.filter((id) => covered.has(id));
  const uncoveredIds = available.filter((id) => !covered.has(id));
  return {
    covered: coveredIds.length,
    available: available.length,
    percent: available.length === 0 ? null : Math.round((coveredIds.length / available.length) * 1000) / 10,
    coveredIds,
    uncoveredIds,
  };
}

/**
 * Business coverage is declared by scenario traceability and persisted-state
 * assertions. Browser step counts are intentionally excluded.
 */
export function computeBusinessCoverage(
  domain: DomainModel,
  scenarios: Scenario[],
  opts: { domainKey?: string } = {}
): BusinessCoverageReport {
  const requirements = new Set<string>();
  const capabilities = new Set<string>();
  const entities = new Set<string>();
  const relationships = new Set<string>();
  const workflows = new Set<string>();
  const roles = new Set<string>();
  const rules = new Set<string>();
  const permissions = new Set<string>();

  const addAssertionCoverage = (assertion: Scenario["expectedState"][number]): void => {
    entities.add(assertion.entity);
    if (assertion.kind === "relationship") {
      entities.add(assertion.targetEntity);
      relationships.add(`${assertion.entity}.${assertion.field}`);
    }
  };

  for (const scenario of scenarios) {
    scenario.traceability.requirementRefs.forEach((id) => requirements.add(id));
    (scenario.traceability.domainRefs.capabilities ?? []).forEach((id) => capabilities.add(id));
    (scenario.traceability.domainRefs.entities ?? []).forEach((id) => entities.add(id));
    (scenario.traceability.domainRefs.workflows ?? []).forEach((id) => workflows.add(id));
    (scenario.traceability.domainRefs.roles ?? []).forEach((id) => roles.add(id));
    (scenario.traceability.domainRefs.rules ?? []).forEach((id) => rules.add(id));
    scenario.actors.forEach((actor) => {
      roles.add(actor.role);
      actor.permissions.forEach((permission) => permissions.add(permission));
    });
    for (const assertion of scenario.expectedState) addAssertionCoverage(assertion);
    for (const invariant of scenario.businessInvariants ?? []) {
      addAssertionCoverage(invariant.assertion);
      (invariant.requirementRefs ?? []).forEach((id) => requirements.add(id));
    }
    for (const condition of scenario.negativeConditions ?? []) {
      (condition.requirementRefs ?? []).forEach((id) => requirements.add(id));
    }
  }

  const availableRelationships = domain.entities.flatMap((entity) =>
    entity.fields
      .filter((field) => field.type === "relation" && field.relationTo)
      .map((field) => `${entity.id}.${field.key}`)
  );

  const invariants = new Set<string>();
  const negativeConditions = new Set<string>();
  const permissionAssertions = new Set<string>();
  const relationshipAssertions = new Set<string>();
  const persistedStateAssertions = new Set<string>();
  const noteStateAssertion = (scenarioId: string, assertion: Scenario["expectedState"][number]): void => {
    persistedStateAssertions.add(`${scenarioId}:${assertion.id}`);
    if (assertion.kind === "relationship") {
      relationshipAssertions.add(`${scenarioId}:${assertion.id}`);
    }
  };
  for (const scenario of scenarios) {
    (scenario.businessInvariants ?? []).forEach((invariant) => {
      invariants.add(`${scenario.id}:${invariant.id}`);
      noteStateAssertion(scenario.id, invariant.assertion);
    });
    (scenario.negativeConditions ?? []).forEach((condition) => {
      negativeConditions.add(`${scenario.id}:${condition.id}`);
      if (condition.kind === "unauthorized_operation" || condition.kind === "cross_tenant_access") {
        permissionAssertions.add(`${scenario.id}:${condition.id}`);
      }
    });
    scenario.expectedState.forEach((assertion) => noteStateAssertion(scenario.id, assertion));
    (scenario.unchangedState ?? []).forEach((assertion) => noteStateAssertion(scenario.id, assertion));
  }

  const authoritativeScenarioCount = scenarios.filter(
    (scenario) => scenario.provenance.authority === "authoritative" && scenario.provenance.reviewStatus === "approved"
  ).length;

  return {
    schema: "veyra-application-verification-coverage-1",
    domain: opts.domainKey ?? domain.business.domain,
    scenarioCount: scenarios.length,
    authoritativeScenarioCount,
    provisional: scenarios.some(
      (scenario) => scenario.provenance.authority !== "authoritative" || scenario.provenance.reviewStatus !== "approved"
    ),
    axes: {
      requirements: axis(domain.requirements.map((item) => item.id), requirements),
      capabilities: axis(domain.capabilities.map((item) => item.id), capabilities),
      entities: axis(domain.entities.map((item) => item.id), entities),
      relationships: axis(availableRelationships, relationships),
      workflows: axis(domain.workflows.map((item) => item.id), workflows),
      roles: axis(domain.roles.map((item) => item.id), roles),
      rules: axis(domain.rules.map((item) => item.id), rules),
    },
    permissions: [...permissions].sort(),
    assertions: {
      invariants: invariants.size,
      negativeConditions: negativeConditions.size,
      permissionAssertions: permissionAssertions.size,
      relationshipAssertions: relationshipAssertions.size,
      persistedStateAssertions: persistedStateAssertions.size,
    },
    scenarios: scenarios
      .map((scenario) => ({
        id: scenario.id,
        version: scenario.version,
        authority: scenario.provenance.authority,
        reviewStatus: scenario.provenance.reviewStatus,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}
