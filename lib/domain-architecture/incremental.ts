import type { DomainArchitectureIssue } from "./common";
import { stableDomainJson } from "./common";
import {
  BASELINE_CAPABILITY_CATALOGUE,
  UI_COMPOSITION_REGISTRY,
  type BaselineCapabilityCatalogue,
  type UiCompositionRegistry,
} from "./catalogue";
import {
  validateDomainArchitectureBundle,
  type DomainArchitectureBundle,
} from "./bundle";
import {
  compileDomainApplication,
  toGeneralKey,
  type DomainCompilationResult,
} from "./compiler";
import type { DomainModel } from "./domain-model";
import type { UiSpec } from "./ui-spec";

/**
 * Phase 6 — incremental regeneration impact analysis.
 *
 * Uses domain ownership, capability mapping, UI references and compilation
 * outputs to compute the minimal affected area for a domain change. Unchanged
 * contexts/pages/entities are explicitly listed as unaffected so regeneration
 * can preserve them instead of rebuilding the whole application.
 */

export const INCREMENTAL_REGENERATION_SCHEMA = "veyra-incremental-regeneration-1" as const;

export interface IncrementalRegenerationPlan {
  schema: typeof INCREMENTAL_REGENERATION_SCHEMA;
  changed: {
    contexts: string[];
    capabilities: string[];
    entities: string[];
    workflows: string[];
    roles: string[];
    rules: string[];
    pages: string[];
    dashboards: string[];
    navigation: string[];
    roleExperiences: string[];
    application: boolean;
    accessibility: boolean;
  };
  impacted: {
    capabilities: string[];
    entities: string[];
    workflows: string[];
    roles: string[];
    rules: string[];
    pages: string[];
    dashboards: string[];
    appSpecEntities: string[];
    appSpecViews: string[];
    appSpecDashboards: string[];
    appSpecRules: string[];
  };
  unaffected: {
    capabilities: string[];
    entities: string[];
    workflows: string[];
    roles: string[];
    rules: string[];
    pages: string[];
    dashboards: string[];
  };
  affectedRequirementRefs: string[];
  regressionRequirementRefs: string[];
  regenerationTargets: {
    pages: string[];
    entities: string[];
    dashboards: string[];
    requirements: string[];
  };
}

export interface IncrementalPlanResult {
  ok: boolean;
  issues: DomainArchitectureIssue[];
  plan: IncrementalRegenerationPlan | null;
}

export interface PlanIncrementalInput {
  previous: DomainArchitectureBundle;
  next: DomainArchitectureBundle;
  catalogue?: BaselineCapabilityCatalogue;
  registry?: UiCompositionRegistry;
}

function changedIds<T>(
  previous: T[],
  next: T[],
  keyOf: (item: T) => string = (item) => (item as { id: string }).id
): { changed: string[]; removed: T[] } {
  const prevById = new Map(previous.map((item) => [keyOf(item), item]));
  const nextById = new Map(next.map((item) => [keyOf(item), item]));
  const changed: string[] = [];
  const removed: T[] = [];
  for (const [id, prevItem] of prevById) {
    const nextItem = nextById.get(id);
    if (!nextItem) {
      changed.push(id);
      removed.push(prevItem);
    } else if (stableDomainJson(prevItem) !== stableDomainJson(nextItem)) {
      changed.push(id);
    }
  }
  for (const id of nextById.keys()) {
    if (!prevById.has(id)) changed.push(id);
  }
  return { changed: [...new Set(changed)].sort(), removed };
}

function requirementRefsOfDomainElement(
  domain: DomainModel,
  kind: string,
  id: string
): string[] {
  switch (kind) {
    case "capability":
      return domain.capabilities.find((c) => c.id === id)?.provenance.requirementRefs ?? [];
    case "entity":
      return domain.entities.find((e) => e.id === id)?.provenance.requirementRefs ?? [];
    case "workflow":
      return domain.workflows.find((w) => w.id === id)?.provenance.requirementRefs ?? [];
    case "role":
      return domain.roles.find((r) => r.id === id)?.provenance.requirementRefs ?? [];
    case "rule":
      return domain.rules.find((r) => r.id === id)?.provenance.requirementRefs ?? [];
    default:
      return [];
  }
}

export function planIncrementalRegeneration(
  input: PlanIncrementalInput
): IncrementalPlanResult {
  const catalogue = input.catalogue ?? BASELINE_CAPABILITY_CATALOGUE;
  const registry = input.registry ?? UI_COMPOSITION_REGISTRY;
  const previousCheck = validateDomainArchitectureBundle(input.previous, {
    catalogue,
    registry,
  });
  const nextCheck = validateDomainArchitectureBundle(input.next, { catalogue, registry });
  const issues: DomainArchitectureIssue[] = [
    ...previousCheck.issues.map((i) => ({ ...i, path: `previous.${i.path}` })),
    ...nextCheck.issues.map((i) => ({ ...i, path: `next.${i.path}` })),
  ];
  if (!previousCheck.ok || !nextCheck.ok || !previousCheck.bundle || !nextCheck.bundle) {
    return { ok: false, issues, plan: null };
  }
  const previous = previousCheck.bundle;
  const next = nextCheck.bundle;
  const prevDomain = previous.domain;
  const nextDomain = next.domain;
  const prevUi = previous.uiSpec;
  const nextUi = next.uiSpec;

  const contexts = changedIds(prevDomain.contexts, nextDomain.contexts);
  const capabilities = changedIds(prevDomain.capabilities, nextDomain.capabilities);
  const entities = changedIds(prevDomain.entities, nextDomain.entities);
  const workflows = changedIds(prevDomain.workflows, nextDomain.workflows);
  const roles = changedIds(prevDomain.roles, nextDomain.roles);
  const rules = changedIds(prevDomain.rules, nextDomain.rules);
  const pages = changedIds(prevUi.pages, nextUi.pages);
  const dashboards = changedIds(prevUi.dashboards ?? [], nextUi.dashboards ?? []);
  const navigation = changedIds(prevUi.navigation, nextUi.navigation);
  const roleExperiences = changedIds(
    prevUi.roleExperiences,
    nextUi.roleExperiences,
    (exp) => exp.role
  );

  // mapping changes by capabilityId (mapping entry id may stay stable while fields change)
  const prevMappingByCap = new Map(
    previous.capabilityMapping.mappings.map((m) => [m.capabilityId, m])
  );
  const nextMappingByCap = new Map(
    next.capabilityMapping.mappings.map((m) => [m.capabilityId, m])
  );
  const mappingChangedCaps = new Set<string>();
  for (const [capId, nextEntry] of nextMappingByCap) {
    const prevEntry = prevMappingByCap.get(capId);
    if (!prevEntry || stableDomainJson(prevEntry) !== stableDomainJson(nextEntry)) {
      mappingChangedCaps.add(capId);
    }
  }
  for (const capId of prevMappingByCap.keys()) {
    if (!nextMappingByCap.has(capId)) mappingChangedCaps.add(capId);
  }

  const changedContexts = new Set(contexts.changed);
  const changedCaps = new Set([...capabilities.changed, ...mappingChangedCaps]);
  const changedEntities = new Set(entities.changed);
  const changedWorkflows = new Set(workflows.changed);
  const changedRoles = new Set(roles.changed);
  const changedRules = new Set(rules.changed);
  const changedPages = new Set(pages.changed);
  const changedDashboards = new Set(dashboards.changed);
  const markLandingTarget = (id: string): void => {
    if ((nextUi.dashboards ?? []).some((d) => d.id === id)) changedDashboards.add(id);
    else changedPages.add(id);
  };

  // context propagation
  for (const cap of nextDomain.capabilities) {
    if (changedContexts.has(cap.context)) changedCaps.add(cap.id);
  }
  for (const entity of nextDomain.entities) {
    if (changedContexts.has(entity.context) || changedContexts.has(entity.ownership.ownerContext)) {
      changedEntities.add(entity.id);
    }
  }
  for (const wf of nextDomain.workflows) {
    if (changedContexts.has(wf.context)) changedWorkflows.add(wf.id);
  }
  for (const rule of nextDomain.rules) {
    if (rule.context && changedContexts.has(rule.context)) changedRules.add(rule.id);
  }

  // capability -> workflows/rules (their entities propagate below)
  for (const wf of nextDomain.workflows) {
    if (wf.capabilities.some((capId) => changedCaps.has(capId))) changedWorkflows.add(wf.id);
  }
  for (const rule of nextDomain.rules) {
    if (rule.capability && changedCaps.has(rule.capability)) changedRules.add(rule.id);
  }

  // workflow and rule changes impact their entity before entity closure
  for (const wfId of changedWorkflows) {
    const wf = nextDomain.workflows.find((w) => w.id === wfId);
    if (wf) changedEntities.add(wf.entity);
  }
  for (const ruleId of changedRules) {
    const rule = nextDomain.rules.find((r) => r.id === ruleId);
    if (rule?.entity) changedEntities.add(rule.entity);
  }

  // entity -> workflows/rules/pages/dashboards, then capability/role -> UI
  for (const wf of nextDomain.workflows) {
    if (changedEntities.has(wf.entity)) changedWorkflows.add(wf.id);
  }
  for (const rule of nextDomain.rules) {
    if (rule.entity && changedEntities.has(rule.entity)) changedRules.add(rule.id);
  }
  for (const page of nextUi.pages) {
    if (page.entity && changedEntities.has(page.entity)) changedPages.add(page.id);
    if (page.capabilities.some((capId) => changedCaps.has(capId))) changedPages.add(page.id);
    if (page.roles.some((roleId) => changedRoles.has(roleId))) changedPages.add(page.id);
    if (page.sections.some((s) => (s.roles ?? []).some((roleId) => changedRoles.has(roleId)))) {
      changedPages.add(page.id);
    }
  }
  for (const dashboard of nextUi.dashboards ?? []) {
    if (dashboard.capabilities.some((capId) => changedCaps.has(capId))) {
      changedDashboards.add(dashboard.id);
    }
    if (dashboard.roles.some((roleId) => changedRoles.has(roleId))) {
      changedDashboards.add(dashboard.id);
    }
    if (
      dashboard.sections.some(
        (s) =>
          (s.card && changedEntities.has(s.card.entity)) ||
          (s.entity && changedEntities.has(s.entity))
      )
    ) {
      changedDashboards.add(dashboard.id);
    }
  }

  // role changes -> role experiences
  for (const roleId of changedRoles) {
    const experience = nextUi.roleExperiences.find((exp) => exp.role === roleId);
    if (experience) {
      if (experience.landingPage) markLandingTarget(experience.landingPage);
      for (const navId of experience.navigation) {
        const nav = nextUi.navigation.find((n) => n.id === navId);
        if (nav?.target.type === "page") changedPages.add(nav.target.id);
        if (nav?.target.type === "dashboard") changedDashboards.add(nav.target.id);
      }
    }
  }

  // navigation changes -> target pages/dashboards
  for (const nav of nextUi.navigation) {
    if (navigation.changed.includes(nav.id)) {
      if (nav.target.type === "page") changedPages.add(nav.target.id);
      if (nav.target.type === "dashboard") changedDashboards.add(nav.target.id);
    }
  }
  // role experience changes -> landing pages
  for (const roleId of roleExperiences.changed) {
    const experience = nextUi.roleExperiences.find((exp) => exp.role === roleId);
    if (experience?.landingPage) markLandingTarget(experience.landingPage);
  }

  // Filter impacted to existing next ids (removed ids only appear in changed)
  const nextCapIds = new Set(nextDomain.capabilities.map((c) => c.id));
  const nextEntityIds = new Set(nextDomain.entities.map((e) => e.id));
  const nextWorkflowIds = new Set(nextDomain.workflows.map((w) => w.id));
  const nextRoleIds = new Set(nextDomain.roles.map((r) => r.id));
  const nextRuleIds = new Set(nextDomain.rules.map((r) => r.id));
  const nextPageIds = new Set(nextUi.pages.map((p) => p.id));
  const nextDashboardIds = new Set((nextUi.dashboards ?? []).map((d) => d.id));

  const impacted = {
    capabilities: [...changedCaps].filter((id) => nextCapIds.has(id)).sort(),
    entities: [...changedEntities].filter((id) => nextEntityIds.has(id)).sort(),
    workflows: [...changedWorkflows].filter((id) => nextWorkflowIds.has(id)).sort(),
    roles: [...changedRoles].filter((id) => nextRoleIds.has(id)).sort(),
    rules: [...changedRules].filter((id) => nextRuleIds.has(id)).sort(),
    pages: [...changedPages].filter((id) => nextPageIds.has(id)).sort(),
    dashboards: [...changedDashboards].filter((id) => nextDashboardIds.has(id)).sort(),
    appSpecEntities: [] as string[],
    appSpecViews: [] as string[],
    appSpecDashboards: [] as string[],
    appSpecRules: [] as string[],
  };

  // compile next to map App Spec artifacts
  const compilation: DomainCompilationResult = compileDomainApplication({
    domain: nextDomain,
    capabilityMapping: next.capabilityMapping,
    uiSpec: nextUi,
    catalogue,
    registry,
  });
  if (compilation.ok) {
    impacted.appSpecEntities = impacted.entities
      .map((id) => compilation.entityKeyByDomainId[id])
      .filter((key): key is string => typeof key === "string")
      .sort();
    const entityKeyByDomain = compilation.entityKeyByDomainId;
    for (const entityId of impacted.entities) {
      const key = entityKeyByDomain[entityId];
      if (!key) continue;
      const appEntity = compilation.appSpec?.entities.find((e) => e.key === key);
      for (const view of appEntity?.views ?? []) {
        impacted.appSpecViews.push(`${key}/${view.key}`);
      }
    }
    impacted.appSpecViews = [...new Set(impacted.appSpecViews)].sort();
    impacted.appSpecDashboards = [
      ...new Set(
        impacted.dashboards
          .filter((id) => compilation.compiledDashboardIds.includes(id))
          .map((id) => toGeneralKey(id))
      ),
    ].sort();
    for (const decision of compilation.ruleDecisions) {
      if (
        decision.destination === "app_spec" &&
        decision.appSpecRuleKey &&
        impacted.rules.includes(decision.ruleId)
      ) {
        impacted.appSpecRules.push(decision.appSpecRuleKey);
      }
    }
    impacted.appSpecRules = [...new Set(impacted.appSpecRules)].sort();
  }

  // affected requirements
  const requirementRefs = new Set<string>();
  const addElementRefs = (domain: DomainModel, kind: string, id: string): void => {
    for (const ref of requirementRefsOfDomainElement(domain, kind, id)) requirementRefs.add(ref);
  };
  for (const id of changedCaps) {
    addElementRefs(prevDomain, "capability", id);
    addElementRefs(nextDomain, "capability", id);
    const entry = nextMappingByCap.get(id) ?? prevMappingByCap.get(id);
    for (const ref of entry?.requirementRefs ?? []) requirementRefs.add(ref);
  }
  for (const id of changedEntities) {
    addElementRefs(prevDomain, "entity", id);
    addElementRefs(nextDomain, "entity", id);
  }
  for (const id of changedWorkflows) {
    addElementRefs(prevDomain, "workflow", id);
    addElementRefs(nextDomain, "workflow", id);
  }
  for (const id of changedRoles) {
    addElementRefs(prevDomain, "role", id);
    addElementRefs(nextDomain, "role", id);
  }
  for (const id of changedRules) {
    addElementRefs(prevDomain, "rule", id);
    addElementRefs(nextDomain, "rule", id);
  }
  for (const id of changedPages) {
    const page = nextUi.pages.find((p) => p.id === id) ?? prevUi.pages.find((p) => p.id === id);
    for (const ref of page?.requirementRefs ?? []) requirementRefs.add(ref);
  }
  for (const id of changedDashboards) {
    const dashboard =
      (nextUi.dashboards ?? []).find((d) => d.id === id) ??
      (prevUi.dashboards ?? []).find((d) => d.id === id);
    for (const ref of dashboard?.requirementRefs ?? []) requirementRefs.add(ref);
  }
  if (changedContexts.size > 0) {
    for (const capId of impacted.capabilities) addElementRefs(nextDomain, "capability", capId);
    for (const entityId of impacted.entities) addElementRefs(nextDomain, "entity", entityId);
  }
  const affectedRequirementRefs = [...requirementRefs].sort();

  const diff = <T extends { id: string }>(all: T[], impactedIds: Set<string>): string[] =>
    all
      .map((item) => item.id)
      .filter((id) => !impactedIds.has(id))
      .sort();
  const impactedCapSet = new Set(impacted.capabilities);
  const impactedEntitySet = new Set(impacted.entities);
  const impactedWorkflowSet = new Set(impacted.workflows);
  const impactedRoleSet = new Set(impacted.roles);
  const impactedRuleSet = new Set(impacted.rules);
  const impactedPageSet = new Set(impacted.pages);
  const impactedDashboardSet = new Set(impacted.dashboards);

  const plan: IncrementalRegenerationPlan = {
    schema: INCREMENTAL_REGENERATION_SCHEMA,
    changed: {
      contexts: contexts.changed,
      capabilities: capabilities.changed,
      entities: entities.changed,
      workflows: workflows.changed,
      roles: roles.changed,
      rules: rules.changed,
      pages: pages.changed,
      dashboards: dashboards.changed,
      navigation: navigation.changed,
      roleExperiences: roleExperiences.changed,
      application:
        stableDomainJson(prevUi.application) !== stableDomainJson(nextUi.application),
      accessibility:
        stableDomainJson(prevUi.accessibility) !== stableDomainJson(nextUi.accessibility),
    },
    impacted,
    unaffected: {
      capabilities: diff(nextDomain.capabilities, impactedCapSet),
      entities: diff(nextDomain.entities, impactedEntitySet),
      workflows: diff(nextDomain.workflows, impactedWorkflowSet),
      roles: diff(nextDomain.roles, impactedRoleSet),
      rules: diff(nextDomain.rules, impactedRuleSet),
      pages: diff(nextUi.pages, impactedPageSet),
      dashboards: diff(nextUi.dashboards ?? [], impactedDashboardSet),
    },
    affectedRequirementRefs,
    regressionRequirementRefs: affectedRequirementRefs,
    regenerationTargets: {
      pages: impacted.pages,
      entities: impacted.entities,
      dashboards: impacted.dashboards,
      requirements: affectedRequirementRefs,
    },
  };
  return { ok: true, issues: [], plan };
}
