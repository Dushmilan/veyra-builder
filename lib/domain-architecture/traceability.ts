import {
  DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
  stableDomainJson,
  validateArtifactEnvelope,
  type DomainArchitectureIssue,
} from "./common";
import type { BaselineCapabilityCatalogue } from "./catalogue";
import type { CapabilityMapping, CapabilityDisposition } from "./capability-mapping";
import { toGeneralKey, type DomainCompilationResult } from "./compiler";
import type { DomainModel } from "./domain-model";
import type { UiSpec } from "./ui-spec";

/**
 * Bidirectional traceability graph.
 *
 * Derived deterministically by the pipeline from Layer 2/3 sidecars, the
 * compilation result and evaluation evidence. Never authored by generation
 * agents. Forward traversal answers "is this requirement implemented and
 * evidenced?", backward traversal answers "why does this page exist?".
 */

export const TRACEABILITY_SCHEMA = "veyra-traceability-1" as const;
export const TRACEABILITY_VERSION = "1.0.0" as const;

export type TraceabilityNodeKind =
  | "requirement"
  | "context"
  | "domain_capability"
  | "entity"
  | "workflow"
  | "role"
  | "rule"
  | "event"
  | "unresolved_decision"
  | "mapping"
  | "baseline_capability"
  | "page"
  | "dashboard"
  | "section"
  | "component"
  | "navigation"
  | "app_spec_entity"
  | "app_spec_view"
  | "app_spec_dashboard"
  | "app_spec_rule"
  | "implementation"
  | "platform_extension"
  | "evaluation";

export interface TraceabilityNode {
  id: string;
  kind: TraceabilityNodeKind;
  label: string;
  requirementRefs?: string[];
}

export interface TraceabilityEdge {
  from: string;
  to: string;
  relation: string;
}

export interface TraceabilityEvaluation {
  id: string;
  kind: string;
  verdict: "pass" | "fail" | "not_evaluated";
  targetId?: string;
  requirementRefs?: string[];
  evidence?: string[];
}

export interface TraceabilityGraph {
  owner: "pipeline";
  schema: typeof TRACEABILITY_SCHEMA;
  traceabilityVersion: string;
  nodes: TraceabilityNode[];
  edges: TraceabilityEdge[];
}

export interface TraceabilityValidationResult {
  ok: boolean;
  issues: DomainArchitectureIssue[];
  graph: TraceabilityGraph | null;
}

export interface DeriveTraceabilityInput {
  domain: DomainModel;
  capabilityMapping: CapabilityMapping;
  uiSpec: UiSpec;
  compilation?: DomainCompilationResult | null;
  evaluations?: TraceabilityEvaluation[];
  catalogue?: BaselineCapabilityCatalogue;
}

const DISPOSITION_RELATION: Record<CapabilityDisposition, string> = {
  reuse: "reuses",
  extend: "extends",
  introduce: "introduces",
  replace: "replaces",
  exclude: "excludes",
};

export function deriveTraceability(input: DeriveTraceabilityInput): TraceabilityGraph {
  const nodes = new Map<string, TraceabilityNode>();
  const edges: TraceabilityEdge[] = [];
  const edgeSeen = new Set<string>();
  const addNode = (node: TraceabilityNode): void => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
  };
  const addEdge = (from: string, to: string, relation: string): void => {
    const key = `${from}\u0000${to}\u0000${relation}`;
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    edges.push({ from, to, relation });
  };
  const ensureNode = (id: string): boolean => nodes.has(id);

  const { domain, capabilityMapping, uiSpec } = input;

  // requirement nodes + edges to domain elements
  for (const req of domain.requirements) {
    addNode({
      id: `req:${req.id}`,
      kind: "requirement",
      label: req.statement,
      requirementRefs: [req.id],
    });
  }
  const reqEdge = (reqRef: string, target: string, relation: string): void => {
    const from = `req:${reqRef}`;
    if (!nodes.has(from)) return;
    addEdge(from, target, relation);
  };

  for (const ctx of domain.contexts) {
    addNode({ id: `context:${ctx.id}`, kind: "context", label: ctx.name });
  }
  for (const cap of domain.capabilities) {
    addNode({
      id: `capability:${cap.id}`,
      kind: "domain_capability",
      label: cap.name,
      requirementRefs: cap.provenance.requirementRefs,
    });
    addEdge(`capability:${cap.id}`, `context:${cap.context}`, "in_context");
    for (const ref of cap.provenance.requirementRefs) {
      reqEdge(ref, `capability:${cap.id}`, "specified_as");
    }
  }
  for (const entity of domain.entities) {
    addNode({
      id: `entity:${entity.id}`,
      kind: "entity",
      label: entity.name,
      requirementRefs: entity.provenance.requirementRefs,
    });
    addEdge(`entity:${entity.id}`, `context:${entity.context}`, "in_context");
    addEdge(`entity:${entity.id}`, `context:${entity.ownership.ownerContext}`, "owned_by");
    for (const ctxId of entity.ownership.readableBy) {
      addEdge(`entity:${entity.id}`, `context:${ctxId}`, "readable_by");
    }
    for (const ctxId of entity.ownership.writableBy) {
      addEdge(`entity:${entity.id}`, `context:${ctxId}`, "writable_by");
    }
    for (const wfId of entity.ownership.createdByWorkflows) {
      addEdge(`entity:${entity.id}`, `workflow:${wfId}`, "created_by");
    }
    for (const wfId of entity.ownership.transitionedByWorkflows) {
      addEdge(`entity:${entity.id}`, `workflow:${wfId}`, "transitioned_by");
    }
    for (const ref of entity.provenance.requirementRefs) {
      reqEdge(ref, `entity:${entity.id}`, "specified_as");
    }
  }
  for (const wf of domain.workflows) {
    addNode({
      id: `workflow:${wf.id}`,
      kind: "workflow",
      label: wf.name,
      requirementRefs: wf.provenance.requirementRefs,
    });
    addEdge(`workflow:${wf.id}`, `entity:${wf.entity}`, "governs");
    addEdge(`workflow:${wf.id}`, `context:${wf.context}`, "in_context");
    for (const capId of wf.capabilities) {
      addEdge(`workflow:${wf.id}`, `capability:${capId}`, "supports");
    }
    const transitionRoles = new Set<string>();
    for (const t of wf.transitions) {
      for (const roleId of t.roles ?? []) transitionRoles.add(roleId);
    }
    for (const roleId of transitionRoles) {
      addEdge(`workflow:${wf.id}`, `role:${roleId}`, "restricted_to");
    }
    for (const ref of wf.provenance.requirementRefs) {
      reqEdge(ref, `workflow:${wf.id}`, "specified_as");
    }
  }
  for (const role of domain.roles) {
    addNode({
      id: `role:${role.id}`,
      kind: "role",
      label: role.name,
      requirementRefs: role.provenance.requirementRefs,
    });
    for (const capId of role.capabilities) {
      addEdge(`role:${role.id}`, `capability:${capId}`, "authorized_for");
    }
    for (const ref of role.provenance.requirementRefs) {
      reqEdge(ref, `role:${role.id}`, "specified_as");
    }
  }
  for (const rule of domain.rules) {
    addNode({
      id: `rule:${rule.id}`,
      kind: "rule",
      label: rule.name,
      requirementRefs: rule.provenance.requirementRefs,
    });
    if (rule.entity) addEdge(`rule:${rule.id}`, `entity:${rule.entity}`, "constrains");
    if (rule.context) addEdge(`rule:${rule.id}`, `context:${rule.context}`, "in_context");
    if (rule.capability) addEdge(`rule:${rule.id}`, `capability:${rule.capability}`, "supports");
    for (const ref of rule.provenance.requirementRefs) {
      reqEdge(ref, `rule:${rule.id}`, "specified_as");
    }
  }
  for (const event of domain.events ?? []) {
    addNode({
      id: `event:${event.id}`,
      kind: "event",
      label: event.name,
      requirementRefs: event.provenance.requirementRefs,
    });
    if (event.entity) addEdge(`event:${event.id}`, `entity:${event.entity}`, "about");
    if (event.context) addEdge(`event:${event.id}`, `context:${event.context}`, "in_context");
    for (const ref of event.provenance.requirementRefs) {
      reqEdge(ref, `event:${event.id}`, "specified_as");
    }
  }

  // unresolved decisions (domain-defined)
  for (const decision of domain.unresolvedDecisions ?? []) {
    const nodeId = `unresolved:${decision.id}`;
    addNode({
      id: nodeId,
      kind: "unresolved_decision",
      label: decision.question,
      requirementRefs: decision.requirementRefs,
    });
    for (const aff of decision.affects) {
      addEdge(aff, nodeId, "depends_on_decision");
    }
    for (const ref of decision.requirementRefs ?? []) {
      reqEdge(ref, nodeId, "pending_decision");
    }
  }

  // capability mapping
  for (const entry of capabilityMapping.mappings) {
    const mappingNode = `mapping:${entry.id}`;
    addNode({
      id: mappingNode,
      kind: "mapping",
      label: `${entry.capabilityId} -> ${entry.disposition}`,
      requirementRefs: entry.requirementRefs,
    });
    addEdge(`capability:${entry.capabilityId}`, mappingNode, "mapped_by");
    for (const baselineId of entry.baselineCapabilities) {
      const nodeId = `baseline:${baselineId}`;
      if (!nodes.has(nodeId)) {
        const catalogueCap = input.catalogue?.capabilities.find((c) => c.id === baselineId);
        addNode({
          id: nodeId,
          kind: "baseline_capability",
          label: catalogueCap?.name ?? baselineId,
        });
      }
      addEdge(mappingNode, nodeId, DISPOSITION_RELATION[entry.disposition]);
    }
    for (const ref of entry.requirementRefs) {
      reqEdge(ref, mappingNode, "mapped_by");
    }
  }

  // UI pages, dashboards, sections, components, navigation
  for (const page of uiSpec.pages) {
    addNode({
      id: `page:${page.id}`,
      kind: "page",
      label: page.purpose.slice(0, 120) || page.id,
      requirementRefs: page.requirementRefs,
    });
    addEdge(`page:${page.id}`, `context:${page.domainContext}`, "in_context");
    for (const roleId of page.roles) addEdge(`page:${page.id}`, `role:${roleId}`, "visible_to");
    for (const capId of page.capabilities) addEdge(`capability:${capId}`, `page:${page.id}`, "realized_in");
    for (const ref of page.requirementRefs) reqEdge(ref, `page:${page.id}`, "represented_in");
    for (const section of page.sections) {
      const sectionId = `section:${page.id}/${section.id}`;
      addNode({
        id: sectionId,
        kind: "section",
        label: section.title ?? section.component,
        requirementRefs: page.requirementRefs,
      });
      addEdge(`page:${page.id}`, sectionId, "contains");
      const compId = `component:${section.component}`;
      addNode({ id: compId, kind: "component", label: section.component });
      addEdge(sectionId, compId, "uses_component");
      if (section.capability) addEdge(sectionId, `capability:${section.capability}`, "serves");
      const sectionEntity = section.entity ?? page.entity;
      if (sectionEntity) addEdge(sectionId, `entity:${sectionEntity}`, "reads_entity");
      for (const roleId of section.roles ?? []) addEdge(sectionId, `role:${roleId}`, "visible_to");
    }
  }
  for (const dashboard of uiSpec.dashboards) {
    addNode({
      id: `dashboard:${dashboard.id}`,
      kind: "dashboard",
      label: dashboard.name,
      requirementRefs: dashboard.requirementRefs,
    });
    for (const roleId of dashboard.roles) {
      addEdge(`dashboard:${dashboard.id}`, `role:${roleId}`, "visible_to");
    }
    for (const capId of dashboard.capabilities) {
      addEdge(`capability:${capId}`, `dashboard:${dashboard.id}`, "realized_in");
    }
    for (const ref of dashboard.requirementRefs) {
      reqEdge(ref, `dashboard:${dashboard.id}`, "represented_in");
    }
    for (const section of dashboard.sections) {
      const sectionId = `section:${dashboard.id}/${section.id}`;
      addNode({
        id: sectionId,
        kind: "section",
        label: section.title ?? section.component,
        requirementRefs: dashboard.requirementRefs,
      });
      addEdge(`dashboard:${dashboard.id}`, sectionId, "contains");
      const compId = `component:${section.component}`;
      addNode({ id: compId, kind: "component", label: section.component });
      addEdge(sectionId, compId, "uses_component");
      if (section.capability) addEdge(sectionId, `capability:${section.capability}`, "serves");
      if (section.card) addEdge(sectionId, `entity:${section.card.entity}`, "reads_entity");
      else if (section.entity) addEdge(sectionId, `entity:${section.entity}`, "reads_entity");
      for (const roleId of section.roles ?? []) addEdge(sectionId, `role:${roleId}`, "visible_to");
    }
  }
  for (const nav of uiSpec.navigation) {
    const navId = `nav:${nav.id}`;
    addNode({ id: navId, kind: "navigation", label: nav.label });
    if (nav.target.type === "page") addEdge(navId, `page:${nav.target.id}`, "targets");
    if (nav.target.type === "dashboard") addEdge(navId, `dashboard:${nav.target.id}`, "targets");
    if (nav.target.type === "entity") addEdge(navId, `entity:${nav.target.id}`, "targets");
    if (nav.capability) addEdge(`capability:${nav.capability}`, navId, "navigates_to");
  }
  for (const experience of uiSpec.roleExperiences) {
    if (experience.landingPage) {
      const landingKind = uiSpec.dashboards.some((d) => d.id === experience.landingPage)
        ? "dashboard"
        : "page";
      addEdge(`role:${experience.role}`, `${landingKind}:${experience.landingPage}`, "lands_on");
    }
    for (const navId of experience.navigation) {
      addEdge(`role:${experience.role}`, `nav:${navId}`, "sees_navigation");
    }
  }

  // compilation results
  const compilation = input.compilation;
  if (compilation) {
    for (const entity of domain.entities) {
      const key = compilation.entityKeyByDomainId[entity.id];
      if (key) {
        addNode({ id: `app_spec_entity:${key}`, kind: "app_spec_entity", label: key });
        addEdge(`entity:${entity.id}`, `app_spec_entity:${key}`, "compiled_to");
      }
    }
    if (compilation.appSpec) {
      for (const entity of compilation.appSpec.entities) {
        for (const view of entity.views) {
          const viewId = `app_spec_view:${entity.key}/${view.key}`;
          addNode({ id: viewId, kind: "app_spec_view", label: `${entity.key}:${view.key}` });
          addEdge(`app_spec_entity:${entity.key}`, viewId, "contains");
        }
      }
      for (const dashboard of compilation.appSpec.dashboards) {
        addNode({
          id: `app_spec_dashboard:${dashboard.key}`,
          kind: "app_spec_dashboard",
          label: dashboard.name,
        });
      }
      for (const rule of compilation.appSpec.rules) {
        addNode({ id: `app_spec_rule:${rule.key}`, kind: "app_spec_rule", label: rule.name ?? rule.key });
      }
    }
    for (const workflow of compilation.workflowDecisions) {
      if (workflow.destination === "app_spec" && workflow.appSpecEntityKey) {
        addEdge(
          `workflow:${workflow.workflowId}`,
          `app_spec_entity:${workflow.appSpecEntityKey}`,
          "compiled_to"
        );
      }
    }
    for (const rule of compilation.ruleDecisions) {
      if (rule.destination === "app_spec" && rule.appSpecRuleKey) {
        addEdge(`rule:${rule.ruleId}`, `app_spec_rule:${rule.appSpecRuleKey}`, "compiled_to");
      }
    }
    for (const pageId of compilation.compiledPageIds) {
      const page = uiSpec.pages.find((p) => p.id === pageId);
      if (page?.entity) {
        const key = compilation.entityKeyByDomainId[page.entity];
        if (key) addEdge(`page:${pageId}`, `app_spec_entity:${key}`, "compiled_to");
      }
    }
    for (const dashboardId of compilation.compiledDashboardIds) {
      const dashboard = uiSpec.dashboards.find((d) => d.id === dashboardId);
      if (dashboard) {
        addEdge(
          `dashboard:${dashboardId}`,
          `app_spec_dashboard:${toGeneralKey(String(dashboardId))}`,
          "compiled_to"
        );
      }
    }
    for (const req of compilation.customFrontend) {
      const implId = `impl:${req.id}`;
      addNode({
        id: implId,
        kind: "implementation",
        label: req.id,
        requirementRefs: req.requirementRefs,
      });
      const sourceIdByKind: Record<string, string> = {
        page: `page:${req.sourceId}`,
        dashboard: `dashboard:${req.sourceId}`,
        capability: `capability:${req.sourceId}`,
        role: `role:${req.sourceId}`,
        rule: `rule:${req.sourceId}`,
        workflow: `workflow:${req.sourceId}`,
        navigation: `nav:${req.sourceId}`,
        event: `event:${req.sourceId}`,
      };
      const sourceNode = sourceIdByKind[req.kind];
      if (sourceNode && ensureNode(sourceNode)) {
        addEdge(sourceNode, implId, "implemented_as");
      }
      for (const ref of req.requirementRefs) {
        reqEdge(ref, implId, "implemented_as");
      }
    }
    for (const req of compilation.platformExtensions) {
      const extId = `platform:${req.id}`;
      addNode({
        id: extId,
        kind: "platform_extension",
        label: req.id,
        requirementRefs: req.requirementRefs,
      });
      for (const ref of req.requirementRefs) {
        reqEdge(ref, extId, "requires_extension");
      }
    }
    for (const req of compilation.unresolved) {
      const unresolvedId = `unresolved_item:${req.id}`;
      addNode({
        id: unresolvedId,
        kind: "unresolved_decision",
        label: req.question,
        requirementRefs: req.requirementRefs,
      });
      const sourceKind = req.id.split(":")[0];
      const sourceIdByKind: Record<string, string> = {
        page: `page:${req.sourceId}`,
        dashboard: `dashboard:${req.sourceId}`,
        capability: `capability:${req.sourceId}`,
      };
      const sourceNode = sourceIdByKind[sourceKind];
      if (sourceNode && ensureNode(sourceNode)) {
        addEdge(sourceNode, unresolvedId, "blocked_by");
      }
      for (const ref of req.requirementRefs) {
        reqEdge(ref, unresolvedId, "pending_decision");
      }
    }
  }

  // evaluation evidence
  for (const evaluation of input.evaluations ?? []) {
    const evalId = `eval:${evaluation.id}`;
    addNode({
      id: evalId,
      kind: "evaluation",
      label: `${evaluation.kind}:${evaluation.verdict}`,
      requirementRefs: evaluation.requirementRefs,
    });
    if (evaluation.targetId && ensureNode(evaluation.targetId)) {
      addEdge(evaluation.targetId, evalId, "evaluated_by");
    }
    for (const ref of evaluation.requirementRefs ?? []) {
      reqEdge(ref, evalId, "evaluated_by");
    }
  }

  return {
    owner: DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
    schema: TRACEABILITY_SCHEMA,
    traceabilityVersion: TRACEABILITY_VERSION,
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: edges.sort(
      (a, b) =>
        a.from.localeCompare(b.from) ||
        a.relation.localeCompare(b.relation) ||
        a.to.localeCompare(b.to)
    ),
  };
}

export function validateTraceabilityGraph(input: unknown): TraceabilityValidationResult {
  const issues: DomainArchitectureIssue[] = [];
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      issues: [{ path: "traceability", message: "traceability: must be an object" }],
      graph: null,
    };
  }
  const record = input as Record<string, unknown>;
  validateArtifactEnvelope(
    record,
    {
      path: "traceability",
      schema: TRACEABILITY_SCHEMA,
      owner: DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
    },
    issues
  );
  if (record.traceabilityVersion !== TRACEABILITY_VERSION) {
    issues.push({
      path: "traceability.traceabilityVersion",
      message: `traceability.traceabilityVersion: must be "${TRACEABILITY_VERSION}"`,
    });
  }
  const nodes = Array.isArray(record.nodes) ? record.nodes : null;
  const edges = Array.isArray(record.edges) ? record.edges : null;
  if (!nodes) issues.push({ path: "traceability.nodes", message: "traceability.nodes: must be an array" });
  if (!edges) issues.push({ path: "traceability.edges", message: "traceability.edges: must be an array" });
  const nodeIds = new Set<string>();
  if (nodes) {
    nodes.forEach((node, index) => {
      if (typeof node !== "object" || node === null || Array.isArray(node)) {
        issues.push({ path: `traceability.nodes[${index}]`, message: "node must be an object" });
        return;
      }
      const n = node as Record<string, unknown>;
      if (typeof n.id !== "string" || n.id.length === 0) {
        issues.push({ path: `traceability.nodes[${index}].id`, message: "node id must be a non-empty string" });
      } else if (nodeIds.has(n.id)) {
        issues.push({ path: `traceability.nodes[${index}].id`, message: `duplicate node id ${n.id}` });
      } else {
        nodeIds.add(n.id);
      }
      if (typeof n.kind !== "string" || typeof n.label !== "string") {
        issues.push({
          path: `traceability.nodes[${index}]`,
          message: "node must have string kind and label",
        });
      }
    });
  }
  if (edges) {
    edges.forEach((edge, index) => {
      if (typeof edge !== "object" || edge === null || Array.isArray(edge)) {
        issues.push({ path: `traceability.edges[${index}]`, message: "edge must be an object" });
        return;
      }
      const e = edge as Record<string, unknown>;
      for (const field of ["from", "to", "relation"]) {
        if (typeof e[field] !== "string" || (e[field] as string).length === 0) {
          issues.push({
            path: `traceability.edges[${index}].${field}`,
            message: `edge ${field} must be a non-empty string`,
          });
        }
      }
      if (typeof e.from === "string" && nodeIds.size > 0 && !nodeIds.has(e.from)) {
        issues.push({
          path: `traceability.edges[${index}].from`,
          message: `edge references unknown node ${e.from}`,
        });
      }
      if (typeof e.to === "string" && nodeIds.size > 0 && !nodeIds.has(e.to)) {
        issues.push({
          path: `traceability.edges[${index}].to`,
          message: `edge references unknown node ${e.to}`,
        });
      }
    });
  }
  if (issues.length > 0) return { ok: false, issues, graph: null };
  return {
    ok: true,
    issues: [],
    graph: {
      owner: DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
      schema: TRACEABILITY_SCHEMA,
      traceabilityVersion: TRACEABILITY_VERSION,
      nodes: nodes as TraceabilityNode[],
      edges: edges as TraceabilityEdge[],
    },
  };
}

export function traceabilityNodeIndex(graph: TraceabilityGraph): Map<string, TraceabilityNode> {
  return new Map(graph.nodes.map((node) => [node.id, node]));
}

export interface TraceOptions {
  maxDepth?: number;
  relations?: ReadonlySet<string>;
}

/** Forward reachability from a node (follows edge direction). */
export function forwardTrace(
  graph: TraceabilityGraph,
  startNodeId: string,
  opts: TraceOptions = {}
): string[] {
  const maxDepth = opts.maxDepth ?? 12;
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (opts.relations && !opts.relations.has(edge.relation)) continue;
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }
  const visited = new Set<string>([startNodeId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: startNodeId, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    for (const next of adjacency.get(current.id) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push({ id: next, depth: current.depth + 1 });
    }
  }
  return [...visited].sort();
}

/** Backward reachability to a node (follows reverse edge direction). */
export function backwardTrace(
  graph: TraceabilityGraph,
  targetNodeId: string,
  opts: TraceOptions = {}
): string[] {
  const maxDepth = opts.maxDepth ?? 12;
  const reverse = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (opts.relations && !opts.relations.has(edge.relation)) continue;
    const list = reverse.get(edge.to) ?? [];
    list.push(edge.from);
    reverse.set(edge.to, list);
  }
  const visited = new Set<string>([targetNodeId]);
  const queue: Array<{ id: string; depth: number }> = [{ id: targetNodeId, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    for (const prev of reverse.get(current.id) ?? []) {
      if (visited.has(prev)) continue;
      visited.add(prev);
      queue.push({ id: prev, depth: current.depth + 1 });
    }
  }
  return [...visited].sort();
}

/**
 * Relations that carry requirement attribution from a requirement to its
 * implementation/UI representation. Cross-links that create semantic cycles
 * (entity ownership links back to workflows, section reads_entity, role
 * visibility/navigation) are excluded so shared roles/entities do not leak
 * unrelated requirements into a page's requirement set.
 */
export const REQUIREMENT_ATTRIBUTION_RELATIONS: ReadonlySet<string> = new Set([
  "specified_as",
  "represented_in",
  "mapped_by",
  "pending_decision",
  "realized_in",
  "contains",
  "uses_component",
  "supports",
  "governs",
  "compiled_to",
  "implemented_as",
  "requires_extension",
  "evaluated_by",
  "targets",
  "navigates_to",
  "depends_on_decision",
]);

/** Requirement refs that upstream-trace to the given node. */
export function requirementsForNode(graph: TraceabilityGraph, nodeId: string): string[] {
  const index = traceabilityNodeIndex(graph);
  const refs = new Set<string>();
  const target = index.get(nodeId);
  if (target?.requirementRefs) {
    for (const ref of target.requirementRefs) refs.add(ref);
  }
  if (target?.kind === "requirement" && target.requirementRefs) {
    for (const ref of target.requirementRefs) refs.add(ref);
  }
  for (const node of graph.nodes) {
    if (node.kind !== "requirement" || !node.requirementRefs) continue;
    const reachable = forwardTrace(graph, node.id, {
      relations: REQUIREMENT_ATTRIBUTION_RELATIONS,
    });
    if (reachable.includes(nodeId)) {
      for (const ref of node.requirementRefs) refs.add(ref);
    }
  }
  return [...refs].sort();
}

export function traceabilityFingerprint(graph: TraceabilityGraph): string {
  return stableDomainJson({
    nodes: graph.nodes.map((n) => n.id).sort(),
    edges: graph.edges.map((e) => `${e.from}|${e.relation}|${e.to}`).sort(),
  });
}
