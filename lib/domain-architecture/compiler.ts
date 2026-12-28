import {
  APP_SPEC_LIMITS,
  validateAppSpec,
  type AppConfig,
  type AppDashboard,
  type AppDashboardCard,
  type AppEntity,
  type AppField,
  type AppNavigationItem,
  type AppRule,
  type AppSpec,
  type AppTheme,
  type AppView,
  type AppWorkflow,
  type AppWorkflowTransition,
  type AppRole,
} from "../app-spec";
import { isRecord, type DomainArchitectureIssue } from "./common";
import {
  UI_COMPOSITION_REGISTRY,
  type BaselineCapabilityCatalogue,
  type UiCompositionRegistry,
} from "./catalogue";
import {
  validateCapabilityMapping,
  type CapabilityMapping,
  type ImplementationDestination,
} from "./capability-mapping";
import { validateDomainModel, type DomainModel, type DomainWorkflow } from "./domain-model";
import {
  validateUiSpec,
  type UiExpressibility,
  type UiSpec,
} from "./ui-spec";

/**
 * Deterministic Layer 2 → Layer 3 compiler.
 *
 * Compiles App Spec v1-expressible domain parts (entities, fields, workflows,
 * views, dashboards, navigation, rules) and emits explicit custom-frontend
 * requirements, platform-extension decisions and unresolved items for
 * everything else. Every declared domain requirement must receive at least one
 * implementation destination; unsupported semantics are never silently dropped.
 */

export const DOMAIN_COMPILATION_SCHEMA = "veyra-domain-compilation-1" as const;

export interface CompilationAssignment {
  requirementRef: string;
  destinations: ImplementationDestination[];
  refs: string[];
}

export interface CustomFrontendRequirement {
  id: string;
  kind:
    | "page"
    | "dashboard"
    | "capability"
    | "role"
    | "rule"
    | "workflow"
    | "navigation"
    | "event";
  sourceId: string;
  capabilityId?: string;
  requirementRefs: string[];
  description: string;
  reason?: string;
  semanticDefinition?: Record<string, unknown>;
}

export interface PlatformExtensionRequirement {
  id: string;
  sourceId: string;
  description: string;
  requirementRefs: string[];
}

export interface UnresolvedRequirement {
  id: string;
  sourceId: string;
  question: string;
  requirementRefs: string[];
  affects: string[];
}

export interface WorkflowCompilationDecision {
  workflowId: string;
  entityId: string;
  destination: "app_spec" | "custom_frontend";
  appSpecEntityKey?: string;
  reason?: string;
}

export interface RuleCompilationDecision {
  ruleId: string;
  destination: "app_spec" | "custom_frontend";
  appSpecRuleKey?: string;
}

export interface DomainCompilationResult {
  schema: typeof DOMAIN_COMPILATION_SCHEMA;
  ok: boolean;
  issues: DomainArchitectureIssue[];
  appSpec: AppSpec | null;
  appConfig: AppConfig;
  entityKeyByDomainId: Record<string, string>;
  customFrontend: CustomFrontendRequirement[];
  platformExtensions: PlatformExtensionRequirement[];
  unresolved: UnresolvedRequirement[];
  assignments: CompilationAssignment[];
  unassignedRequirements: string[];
  workflowDecisions: WorkflowCompilationDecision[];
  ruleDecisions: RuleCompilationDecision[];
  compiledPageIds: string[];
  compiledDashboardIds: string[];
}

export interface CompileDomainApplicationInput {
  domain: DomainModel;
  capabilityMapping: CapabilityMapping;
  uiSpec: UiSpec;
  catalogue: BaselineCapabilityCatalogue;
  registry?: UiCompositionRegistry;
  appConfig?: Partial<AppConfig>;
  theme?: AppTheme;
}

function toEntityKey(domainId: string): string {
  let key = domainId
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(key)) key = `e_${key}`;
  if (key.length > 64) key = key.slice(0, 64);
  return key;
}

export function toGeneralKey(id: string): string {
  let key = id.replace(/[^A-Za-z0-9_.-]+/g, "-");
  if (!/^[A-Za-z0-9_]/.test(key)) key = `k_${key}`;
  if (key.length > 64) key = key.slice(0, 64);
  return key;
}

function failedCompilationResult(
  issues: DomainArchitectureIssue[],
  input: CompileDomainApplicationInput,
  domain: DomainModel | null,
  entityKeyByDomainId: Record<string, string> = {}
): DomainCompilationResult {
  const rawDomain = isRecord(input.domain) ? input.domain : null;
  const rawRequirements =
    rawDomain && Array.isArray(rawDomain.requirements) ? rawDomain.requirements : [];
  const unassignedRequirements = domain
    ? domain.requirements.map((req) => req.id)
    : rawRequirements
        .map((req) => (isRecord(req) && typeof req.id === "string" ? req.id : null))
        .filter((id): id is string => id !== null);
  return {
    schema: DOMAIN_COMPILATION_SCHEMA,
    ok: false,
    issues,
    appSpec: null,
    appConfig: {
      name: input.appConfig?.name ?? "Application",
      tagline: input.appConfig?.tagline ?? "",
      timezone: input.appConfig?.timezone ?? "UTC",
      currency: input.appConfig?.currency ?? "USD",
      ...(input.theme ?? input.appConfig?.theme
        ? { theme: input.theme ?? input.appConfig?.theme }
        : {}),
    },
    entityKeyByDomainId,
    customFrontend: [],
    platformExtensions: [],
    unresolved: [],
    assignments: [],
    unassignedRequirements,
    workflowDecisions: [],
    ruleDecisions: [],
    compiledPageIds: [],
    compiledDashboardIds: [],
  };
}

function destinationForExpressibility(
  expressibility: UiExpressibility
): ImplementationDestination {
  switch (expressibility) {
    case "app_spec":
      return "app_spec";
    case "custom_frontend":
      return "custom_frontend";
    case "platform_unsupported":
      return "platform_extension";
    case "unresolved":
      return "unresolved";
  }
}

const WORKFLOW_TO_APP_CATEGORY = {
  not_started: "not_started",
  active: "active",
  done: "done",
  cancelled: "cancelled",
} as const;

const APP_ROLE_VALUES: readonly AppRole[] = [
  "owner",
  "admin",
  "manager",
  "employee",
  "external_collaborator",
];

export function compileDomainApplication(
  input: CompileDomainApplicationInput
): DomainCompilationResult {
  const registry = input.registry ?? UI_COMPOSITION_REGISTRY;
  const issues: DomainArchitectureIssue[] = [];
  const domainCheck = validateDomainModel(input.domain);
  if (!domainCheck.ok || !domainCheck.domain) {
    issues.push(...domainCheck.issues);
    return failedCompilationResult(issues, input, null);
  }
  const domain = domainCheck.domain;
  const mappingCheck = validateCapabilityMapping(input.capabilityMapping, {
    domain,
    catalogue: input.catalogue,
  });
  if (!mappingCheck.ok || !mappingCheck.mapping) {
    issues.push(...mappingCheck.issues);
    return failedCompilationResult(issues, input, domain);
  }
  const mapping = mappingCheck.mapping;
  const uiCheck = validateUiSpec(input.uiSpec, {
    domain,
    registry,
    catalogue: input.catalogue,
  });
  if (!uiCheck.ok || !uiCheck.uiSpec) {
    issues.push(...uiCheck.issues);
    return failedCompilationResult(issues, input, domain);
  }
  const uiSpec = uiCheck.uiSpec;

  const emptyConfig: AppConfig = {
    name: input.appConfig?.name ?? uiSpec.application?.name ?? domain.business?.name ?? "Application",
    tagline: input.appConfig?.tagline ?? domain.business?.domain ?? "",
    timezone: input.appConfig?.timezone ?? "UTC",
    currency: input.appConfig?.currency ?? "USD",
    ...(input.theme ?? input.appConfig?.theme ? { theme: input.theme ?? input.appConfig?.theme } : {}),
  };

  const entityKeyByDomainId: Record<string, string> = {};
  const keyCollisions = new Set<string>();
  for (const entity of domain.entities) {
    const key = toEntityKey(entity.id);
    if (Object.values(entityKeyByDomainId).includes(key)) keyCollisions.add(key);
    entityKeyByDomainId[entity.id] = key;
  }
  if (keyCollisions.size > 0) {
    issues.push({
      path: "domain.entities",
      message: `domain entities map to colliding App Spec keys: ${[...keyCollisions].join(", ")}`,
    });
    return failedCompilationResult(issues, input, domain, entityKeyByDomainId);
  }

  const roleById = new Map(domain.roles.map((role) => [role.id, role]));
  const customFrontend: CustomFrontendRequirement[] = [];
  const platformExtensions: PlatformExtensionRequirement[] = [];
  const unresolved: UnresolvedRequirement[] = [];
  const workflowDecisions: WorkflowCompilationDecision[] = [];
  const ruleDecisions: RuleCompilationDecision[] = [];
  const compiledPageIds: string[] = [];
  const compiledDashboardIds: string[] = [];

  // ---- workflows per entity ----
  const workflowsByEntity = new Map<string, DomainWorkflow[]>();
  for (const workflow of domain.workflows) {
    const list = workflowsByEntity.get(workflow.entity) ?? [];
    list.push(workflow);
    workflowsByEntity.set(workflow.entity, list);
  }
  const primaryWorkflowByEntity = new Map<string, DomainWorkflow>();
  const appWorkflowByEntity = new Map<string, AppWorkflow>();
  for (const [entityId, list] of workflowsByEntity) {
    const [primary, ...rest] = list;
    if (primary) {
      primaryWorkflowByEntity.set(entityId, primary);
      const transitions: AppWorkflowTransition[] = [];
      let roleMappingFailed = false;
      for (const transition of primary.transitions) {
        if (transition.roles && transition.roles.length > 0) {
          const appRoles: AppRole[] = [];
          for (const roleId of transition.roles) {
            const role = roleById.get(roleId);
            const mapped = role?.platformRole;
            if (!mapped || !APP_ROLE_VALUES.includes(mapped)) {
              roleMappingFailed = true;
              issues.push({
                path: `domain.workflows`,
                message: `workflow ${primary.id}: transition role ${JSON.stringify(roleId)} requires an explicit platformRole mapping on the domain role`,
              });
            } else {
              appRoles.push(mapped);
            }
          }
          transitions.push({
            from: transition.from,
            to: transition.to,
            ...(appRoles.length > 0 ? { roles: [...new Set(appRoles)] } : {}),
          });
        } else {
          transitions.push({ from: transition.from, to: transition.to });
        }
      }
      if (!roleMappingFailed) {
        appWorkflowByEntity.set(entityId, {
          field: "status",
          initial: primary.initial,
          states: primary.states.map((state) => ({
            key: state.key,
            label: state.label,
            category: WORKFLOW_TO_APP_CATEGORY[state.category],
          })),
          transitions,
        });
        workflowDecisions.push({
          workflowId: primary.id,
          entityId,
          destination: "app_spec",
          appSpecEntityKey: entityKeyByDomainId[entityId],
        });
      } else {
        workflowDecisions.push({
          workflowId: primary.id,
          entityId,
          destination: "custom_frontend",
          reason: "workflow transition roles lack platformRole mapping",
        });
        customFrontend.push({
          id: `workflow:${primary.id}`,
          kind: "workflow",
          sourceId: primary.id,
          requirementRefs: primary.provenance.requirementRefs,
          description: `Implement domain workflow "${primary.name}" for entity ${entityId}.`,
          reason: "workflow transition roles lack explicit platformRole mapping",
        });
      }
      for (const extra of rest) {
        workflowDecisions.push({
          workflowId: extra.id,
          entityId,
          destination: "custom_frontend",
          reason: "App Spec v1 supports one status workflow per entity",
        });
        customFrontend.push({
          id: `workflow:${extra.id}`,
          kind: "workflow",
          sourceId: extra.id,
          requirementRefs: extra.provenance.requirementRefs,
          description: `Implement additional workflow "${extra.name}" for entity ${entityId}.`,
          reason: "App Spec v1 supports one status workflow per entity",
        });
      }
    }
  }

  // ---- pages and views ----
  const pagesById = new Map(uiSpec.pages.map((page) => [page.id, page]));
  const appViewsByEntity = new Map<string, AppView[]>();
  for (const entity of domain.entities) {
    const view: AppView = {
      key: "all",
      name: `${entity.name} records`.slice(0, 160),
      type: "table",
      columns: entity.fields
        .filter((field) => field.type !== "long_text")
        .slice(0, 8)
        .map((field) => field.key),
    };
    if (!view.columns || view.columns.length === 0) {
      view.columns = [entity.fields[0]!.key];
    }
    appViewsByEntity.set(entity.id, [view]);
  }
  for (const page of uiSpec.pages) {
    if (page.expressibility === "app_spec") {
      compiledPageIds.push(page.id);
      const entityId = page.entity as string;
      const viewKey = `page_${toGeneralKey(page.id)}`.slice(0, 64);
      const entity = domain.entities.find((e) => e.id === entityId)!;
      const defaultColumns = entity.fields
        .filter((field) => field.type !== "long_text")
        .slice(0, 8)
        .map((field) => field.key);
      const columns =
        page.view?.columns && page.view.columns.length > 0
          ? page.view.columns
          : defaultColumns.length > 0
            ? defaultColumns
            : [entity.fields[0]!.key];
      const view: AppView = {
        key: viewKey,
        name: page.purpose.slice(0, 80) || page.id,
        type: page.view?.type ?? "table",
        columns,
        ...(page.view?.groupBy ? { groupBy: page.view.groupBy } : {}),
        ...(page.view?.dateField ? { dateField: page.view.dateField } : {}),
      };
      const list = appViewsByEntity.get(entityId)!;
      list.push(view);
    } else if (page.expressibility === "custom_frontend") {
      customFrontend.push({
        id: `page:${page.id}`,
        kind: "page",
        sourceId: page.id,
        requirementRefs: [...page.requirementRefs],
        description: page.purpose,
        semanticDefinition: {
          id: page.id,
          domainContext: page.domainContext,
          purpose: page.purpose,
          roles: page.roles,
          capabilities: page.capabilities,
          archetype: page.archetype,
          sections: page.sections,
        },
      });
    } else if (page.expressibility === "platform_unsupported") {
      platformExtensions.push({
        id: `page:${page.id}`,
        sourceId: page.id,
        description: page.purpose,
        requirementRefs: [...page.requirementRefs],
      });
    } else {
      unresolved.push({
        id: `page:${page.id}`,
        sourceId: page.id,
        question: page.purpose || `Resolve page ${page.id}`,
        requirementRefs: [...page.requirementRefs],
        affects: [`page:${page.id}`],
      });
    }
  }

  // ---- dashboards ----
  const appDashboards: AppDashboard[] = [];
  for (const dashboard of uiSpec.dashboards) {
    if (dashboard.expressibility === "app_spec") {
      compiledDashboardIds.push(dashboard.id);
      const cards: AppDashboardCard[] = dashboard.sections.map((section) => {
        const card = section.card!;
        return {
          key: toGeneralKey(section.id),
          title: (section.title ?? card.type).slice(0, 160),
          type: card.type,
          entity: entityKeyByDomainId[card.entity]!,
          ...(card.aggregate ? { aggregate: card.aggregate } : {}),
          ...(card.field ? { field: card.field } : {}),
          ...(card.filter ? { filter: card.filter } : {}),
          ...(card.limit !== undefined ? { limit: card.limit } : {}),
        };
      });
      appDashboards.push({
        key: toGeneralKey(dashboard.id),
        name: dashboard.name.slice(0, 160),
        cards,
      });
    } else if (dashboard.expressibility === "custom_frontend") {
      customFrontend.push({
        id: `dashboard:${dashboard.id}`,
        kind: "dashboard",
        sourceId: dashboard.id,
        requirementRefs: [...dashboard.requirementRefs],
        description: dashboard.purpose,
        semanticDefinition: {
          id: dashboard.id,
          name: dashboard.name,
          purpose: dashboard.purpose,
          roles: dashboard.roles,
          capabilities: dashboard.capabilities,
          sections: dashboard.sections,
        },
      });
    } else if (dashboard.expressibility === "platform_unsupported") {
      platformExtensions.push({
        id: `dashboard:${dashboard.id}`,
        sourceId: dashboard.id,
        description: dashboard.purpose,
        requirementRefs: [...dashboard.requirementRefs],
      });
    } else {
      unresolved.push({
        id: `dashboard:${dashboard.id}`,
        sourceId: dashboard.id,
        question: dashboard.purpose || `Resolve dashboard ${dashboard.id}`,
        requirementRefs: [...dashboard.requirementRefs],
        affects: [`dashboard:${dashboard.id}`],
      });
    }
  }

  // ---- compile entities ----
  const appEntities: AppEntity[] = domain.entities.map((entity) => {
    const fields: AppField[] = entity.fields.map((field) => ({
      key: field.key,
      label: field.label,
      type: field.type,
      ...(field.required ? { required: true } : {}),
      ...(field.options ? { options: field.options } : {}),
      ...(field.type === "relation" && field.relationTo
        ? {
            relation: {
              entity: entityKeyByDomainId[field.relationTo]!,
              ...(field.multiple ? { multiple: true } : {}),
            },
          }
        : {}),
    }));
    const workflow = appWorkflowByEntity.get(entity.id);
    if (workflow) {
      const stateKeys = workflow.states.map((state) => state.key);
      const existing = fields.find((f) => f.key === "status");
      if (existing) {
        if (existing.type !== "select") {
          issues.push({
            path: `domain.entities`,
            message: `entity ${entity.id}: workflow requires field "status" to be a select field`,
          });
        } else {
          existing.options = [...new Set([...(existing.options ?? []), ...stateKeys])];
          // Workflow status is managed by transitions and initialized on
          // create by the App Spec runtime; requiring it in record payloads
          // makes creation impossible because direct status writes are rejected.
          delete existing.required;
        }
      } else {
        fields.push({
          key: "status",
          label: "Status",
          type: "select",
          options: stateKeys,
        });
      }
    }
    const views = appViewsByEntity.get(entity.id) ?? [];
    if (views.length > APP_SPEC_LIMITS.maxViewsPerEntity) {
      issues.push({
        path: `domain.entities`,
        message: `entity ${entity.id}: ${views.length} compiled views exceed App Spec v1 limit ${APP_SPEC_LIMITS.maxViewsPerEntity}`,
      });
    }
    const cleanViews = views.slice(0, APP_SPEC_LIMITS.maxViewsPerEntity);
    return {
      key: entityKeyByDomainId[entity.id]!,
      name: entity.name.slice(0, 160),
      pluralName: `${entity.name}s`.slice(0, 160),
      titleField: fields[0]!.key,
      fields,
      ...(workflow && fields.some((f) => f.key === "status" && f.type === "select")
        ? { workflow }
        : {}),
      views: cleanViews,
    };
  });

  // ---- compile rules ----
  const appRules: AppRule[] = [];
  const appRuleKeys = new Set<string>();
  for (const rule of domain.rules) {
    if (rule.appSpecRule && rule.entity) {
      const entityKey = entityKeyByDomainId[rule.entity];
      if (!entityKey) {
        issues.push({
          path: "domain.rules",
          message: `rule ${rule.id}: references unknown entity ${rule.entity}`,
        });
        continue;
      }
      let ruleKey = `rule_${toGeneralKey(rule.id)}`.slice(0, 64);
      if (appRuleKeys.has(ruleKey)) {
        issues.push({
          path: "domain.rules",
          message: `rule ${rule.id}: compiled App Spec rule key collision ${ruleKey}`,
        });
        continue;
      }
      appRuleKeys.add(ruleKey);
      const effects = rule.appSpecRule.effects?.map((effect) => {
        if (effect.type === "createRecord") {
          const mapped = entityKeyByDomainId[effect.entity];
          return mapped ? { ...effect, entity: mapped } : effect;
        }
        return effect;
      });
      const appRule: AppRule = {
        key: ruleKey,
        name: rule.name.slice(0, 160),
        trigger: { entity: entityKey, event: rule.appSpecRule.event },
        ...(rule.appSpecRule.guards ? { guards: rule.appSpecRule.guards } : {}),
        ...(rule.appSpecRule.conditions ? { conditions: rule.appSpecRule.conditions } : {}),
        ...(effects ? { effects } : {}),
      };
      appRules.push(appRule);
      ruleDecisions.push({ ruleId: rule.id, destination: "app_spec", appSpecRuleKey: ruleKey });
    } else {
      ruleDecisions.push({ ruleId: rule.id, destination: "custom_frontend" });
      customFrontend.push({
        id: `rule:${rule.id}`,
        kind: "rule",
        sourceId: rule.id,
        requirementRefs: rule.provenance.requirementRefs,
        description: rule.invariant
          ? `${rule.name}: ${rule.description} (invariant: ${rule.invariant})`
          : `${rule.name}: ${rule.description}`,
        reason: "rule is not declared as an App Spec rule; enforce it in domain service/frontend logic",
      });
    }
  }
  if (appRules.length > APP_SPEC_LIMITS.maxRules) {
    issues.push({
      path: "domain.rules",
      message: `compiled rules (${appRules.length}) exceed App Spec v1 limit ${APP_SPEC_LIMITS.maxRules}`,
    });
  }

  // ---- compile navigation ----
  const appNavigation: AppNavigationItem[] = [];
  for (const nav of uiSpec.navigation) {
    if (nav.target.type === "entity") {
      const key = entityKeyByDomainId[nav.target.id];
      if (key) {
        appNavigation.push({
          label: nav.label.slice(0, 160),
          entity: key,
          ...(nav.icon ? { icon: nav.icon } : {}),
        });
      }
      continue;
    }
    if (nav.target.type === "page") {
      const page = pagesById.get(nav.target.id);
      if (page && page.expressibility === "app_spec" && page.entity) {
        const key = entityKeyByDomainId[page.entity];
        if (key) {
          appNavigation.push({
            label: nav.label.slice(0, 160),
            entity: key,
            ...(nav.icon ? { icon: nav.icon } : {}),
          });
          continue;
        }
      }
      customFrontend.push({
        id: `navigation:${nav.id}`,
        kind: "navigation",
        sourceId: nav.id,
        requirementRefs: page ? [...page.requirementRefs] : [],
        description: `Render navigation entry "${nav.label}" for ${nav.target.type} ${nav.target.id}.`,
        reason:
          "App Spec v1 navigation supports entity items only; non-entity page navigation is implemented in the custom frontend shell",
      });
      continue;
    }
    // dashboard target
    const dashboard = uiSpec.dashboards.find((d) => d.id === nav.target.id);
    customFrontend.push({
      id: `navigation:${nav.id}`,
      kind: "navigation",
      sourceId: nav.id,
      requirementRefs: dashboard ? [...dashboard.requirementRefs] : [],
      description: `Render navigation entry "${nav.label}" for dashboard ${nav.target.id}.`,
      reason:
        "App Spec v1 navigation supports entity items only; dashboard navigation is implemented in the custom frontend shell",
    });
  }
  if (appNavigation.length > APP_SPEC_LIMITS.maxNavigationItems) {
    issues.push({
      path: "uiSpec.navigation",
      message: `compiled navigation items (${appNavigation.length}) exceed App Spec v1 limit ${APP_SPEC_LIMITS.maxNavigationItems}`,
    });
  }

  if (appDashboards.length > APP_SPEC_LIMITS.maxDashboards) {
    issues.push({
      path: "uiSpec.dashboards",
      message: `compiled dashboards (${appDashboards.length}) exceed App Spec v1 limit ${APP_SPEC_LIMITS.maxDashboards}`,
    });
  }

  // ---- explicit role / event / capability requirements ----
  for (const role of domain.roles) {
    customFrontend.push({
      id: `role:${role.id}`,
      kind: "role",
      sourceId: role.id,
      requirementRefs: role.provenance.requirementRefs,
      description: `Implement role-specific experience and permissions for role "${role.name}": ${role.description}`,
      reason: "App Spec v1 has fixed platform roles; domain role experiences are custom frontend",
    });
  }
  for (const event of domain.events ?? []) {
    customFrontend.push({
      id: `event:${event.id}`,
      kind: "event",
      sourceId: event.id,
      requirementRefs: event.provenance.requirementRefs,
      description: `Emit/handle domain event "${event.name}" triggered by ${event.trigger}`,
      reason: "domain events are not part of the App Spec v1 runtime and require explicit implementation",
    });
  }
  for (const entry of mapping.mappings) {
    if (entry.destination === "custom_frontend") {
      customFrontend.push({
        id: `capability:${entry.capabilityId}`,
        kind: "capability",
        sourceId: entry.capabilityId,
        capabilityId: entry.capabilityId,
        requirementRefs: [...entry.requirementRefs],
        description: entry.newCapability?.description ?? entry.rationale,
        ...(entry.newCapability ? { semanticDefinition: { ...entry.newCapability } } : {}),
      });
    } else if (entry.destination === "platform_extension") {
      platformExtensions.push({
        id: `capability:${entry.capabilityId}`,
        sourceId: entry.capabilityId,
        description: entry.rationale,
        requirementRefs: [...entry.requirementRefs],
      });
    } else if (entry.destination === "unresolved") {
      unresolved.push({
        id: `capability:${entry.capabilityId}`,
        sourceId: entry.capabilityId,
        question: entry.rationale,
        requirementRefs: [...entry.requirementRefs],
        affects: [`capability:${entry.capabilityId}`],
      });
    }
  }
  for (const decision of domain.unresolvedDecisions ?? []) {
    unresolved.push({
      id: `unresolved:${decision.id}`,
      sourceId: decision.id,
      question: decision.question,
      requirementRefs: [...(decision.requirementRefs ?? [])],
      affects: [...decision.affects],
    });
  }

  // ---- App Spec validate ----
  const appConfig: AppConfig = {
    name: emptyConfig.name,
    tagline: emptyConfig.tagline.slice(0, 160),
    timezone: emptyConfig.timezone,
    currency: emptyConfig.currency,
    ...(emptyConfig.theme ? { theme: emptyConfig.theme } : {}),
  };
  const candidateSpec: AppSpec = {
    specVersion: 1,
    app: appConfig,
    entities: appEntities,
    rules: appRules.slice(0, APP_SPEC_LIMITS.maxRules),
    dashboards: appDashboards.slice(0, APP_SPEC_LIMITS.maxDashboards),
    navigation: appNavigation.slice(0, APP_SPEC_LIMITS.maxNavigationItems),
  };
  const validated = validateAppSpec(candidateSpec);
  if (!validated.ok) {
    for (const err of validated.errors.slice(0, 30)) {
      issues.push({ path: `appSpec.${err.path}`, message: `appSpec.${err.path}: ${err.message}` });
    }
  } else if (issues.length === 0) {
    // use canonical spec
  }

  // ---- total assignment ----
  const assignmentMap = new Map<
    string,
    { destinations: Set<ImplementationDestination>; refs: Set<string> }
  >();
  const requirementById = new Map(domain.requirements.map((r) => [r.id, r]));
  for (const req of domain.requirements) {
    assignmentMap.set(req.id, { destinations: new Set(), refs: new Set() });
  }
  const addAssignment = (
    reqRef: string,
    destination: ImplementationDestination,
    ref: string
  ): void => {
    if (!requirementById.has(reqRef)) return;
    const entry = assignmentMap.get(reqRef)!;
    entry.destinations.add(destination);
    entry.refs.add(ref);
  };
  const mappingByCapability = new Map(
    mapping.mappings.map((entry) => [entry.capabilityId, entry])
  );
  for (const cap of domain.capabilities) {
    const mappingEntry = mappingByCapability.get(cap.id);
    const dest = mappingEntry?.destination ?? "unresolved";
    for (const ref of cap.provenance.requirementRefs) {
      addAssignment(ref, dest, `capability:${cap.id}`);
    }
  }
  for (const entry of mapping.mappings) {
    for (const ref of entry.requirementRefs) {
      addAssignment(ref, entry.destination, `mapping:${entry.id}`);
    }
  }
  for (const entity of domain.entities) {
    for (const ref of entity.provenance.requirementRefs) {
      addAssignment(ref, "app_spec", `entity:${entity.id}`);
    }
  }
  for (const decision of workflowDecisions) {
    const wf = domain.workflows.find((w) => w.id === decision.workflowId)!;
    for (const ref of wf.provenance.requirementRefs) {
      addAssignment(ref, decision.destination, `workflow:${wf.id}`);
    }
  }
  for (const role of domain.roles) {
    for (const ref of role.provenance.requirementRefs) {
      addAssignment(ref, "custom_frontend", `role:${role.id}`);
    }
  }
  for (const decision of ruleDecisions) {
    const rule = domain.rules.find((r) => r.id === decision.ruleId)!;
    for (const ref of rule.provenance.requirementRefs) {
      addAssignment(ref, decision.destination, `rule:${rule.id}`);
    }
  }
  for (const event of domain.events ?? []) {
    for (const ref of event.provenance.requirementRefs) {
      addAssignment(ref, "custom_frontend", `event:${event.id}`);
    }
  }
  for (const page of uiSpec.pages) {
    const dest = destinationForExpressibility(page.expressibility);
    for (const ref of page.requirementRefs) {
      addAssignment(ref, dest, `page:${page.id}`);
    }
  }
  for (const dashboard of uiSpec.dashboards) {
    const dest = destinationForExpressibility(dashboard.expressibility);
    for (const ref of dashboard.requirementRefs) {
      addAssignment(ref, dest, `dashboard:${dashboard.id}`);
    }
  }
  for (const req of customFrontend) {
    for (const ref of req.requirementRefs) {
      addAssignment(ref, "custom_frontend", req.id);
    }
  }
  for (const req of platformExtensions) {
    for (const ref of req.requirementRefs) {
      addAssignment(ref, "platform_extension", req.id);
    }
  }
  for (const req of unresolved) {
    for (const ref of req.requirementRefs) {
      addAssignment(ref, "unresolved", req.id);
    }
  }
  for (const decision of domain.unresolvedDecisions ?? []) {
    for (const ref of decision.requirementRefs ?? []) {
      addAssignment(ref, "unresolved", `unresolved:${decision.id}`);
    }
  }

  const assignments: CompilationAssignment[] = domain.requirements.map((req) => {
    const entry = assignmentMap.get(req.id)!;
    return {
      requirementRef: req.id,
      destinations: [...entry.destinations].sort(),
      refs: [...entry.refs].sort(),
    };
  });
  const unassignedRequirements = assignments
    .filter((a) => a.destinations.length === 0)
    .map((a) => a.requirementRef);
  if (unassignedRequirements.length > 0) {
    issues.push({
      path: "compilation.assignments",
      message: `domain requirements without an implementation destination: ${unassignedRequirements.join(", ")}`,
    });
  }

  return {
    schema: DOMAIN_COMPILATION_SCHEMA,
    ok: issues.length === 0 && validated.ok,
    issues,
    appSpec: issues.length === 0 && validated.ok ? validated.spec : null,
    appConfig,
    entityKeyByDomainId,
    customFrontend,
    platformExtensions,
    unresolved,
    assignments,
    unassignedRequirements,
    workflowDecisions,
    ruleDecisions,
    compiledPageIds,
    compiledDashboardIds,
  };
}
