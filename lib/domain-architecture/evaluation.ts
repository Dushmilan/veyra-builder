import {
  BASELINE_CAPABILITY_CATALOGUE,
  UI_COMPOSITION_REGISTRY,
  type BaselineCapabilityCatalogue,
  type UiCompositionRegistry,
  type CatalogueVerificationResult,
} from "./catalogue";
import type { CapabilityMapping } from "./capability-mapping";
import { validateDomainArchitectureBundle } from "./bundle";
import type { DomainCompilationResult } from "./compiler";
import type { DomainModel } from "./domain-model";
import {
  REQUIREMENT_ATTRIBUTION_RELATIONS,
  deriveTraceability,
  forwardTrace,
  traceabilityNodeIndex,
  type TraceabilityGraph,
  type TraceabilityNodeKind,
} from "./traceability";
import {
  UI_QUALITY_CONSTRAINTS,
  UI_QUALITY_DIMENSIONS,
  type UiQualityDimension,
  type UiSpec,
} from "./ui-spec";
import { isRecord, type DomainArchitectureIssue } from "./common";

/**
 * Independent evaluation of baseline capability extraction, domain fidelity,
 * capability mapping precision, domain-to-UI traceability and UI quality.
 * Evaluation inputs are evaluator-owned and never shown to generation agents.
 * Browser/workflow evidence is supplied separately (see
 * scripts/evaluate-workflows.ts); structural checks are deterministic here.
 */

export const DOMAIN_EVALUATION_SCHEMA = "veyra-domain-architecture-evaluation-1" as const;

export interface EvaluationDimensionResult {
  status: "pass" | "fail" | "not_evaluated";
  evidence: string[];
}

export interface DomainReference {
  businessName?: string;
  capabilities: Array<{ id?: string; name: string; priority?: "must" | "should" | "could" }>;
  entities: Array<{ id?: string; name: string; fields?: string[] }>;
  workflows?: Array<{ name?: string; entity?: string }>;
}

export interface ReuseJudgment {
  capabilityId: string;
  baselineCapabilityId: string;
  fits: boolean;
  note?: string;
}

export interface WorkflowEvidence {
  id?: string;
  kind?: string;
  passed: boolean;
  requirementRefs?: string[];
  evidence?: string[];
}

export interface DomainFidelityReport {
  status: "pass" | "fail" | "not_evaluated";
  score: number | null;
  capabilityRecall: number | null;
  entityRecall: number | null;
  workflowRecall: number | null;
  mustCapabilitiesMatched: boolean | null;
  evidence: string[];
}

export interface CapabilityMappingReport {
  status: "pass" | "fail" | "not_evaluated";
  reusePrecision: number | null;
  reusedPairCount: number;
  judgedPairCount: number;
  evidence: string[];
}

export interface TraceabilityReport {
  status: "pass" | "fail" | "not_evaluated";
  totalRequirements: number;
  representedRequirements: string[];
  missingRequirements: string[];
  structuralCoverage: number | null;
  validatedRequirements: string[];
  unvalidatedRequirements: string[];
  validatedCoverage: number | null;
  evidence: string[];
}

export interface UiQualityReport {
  dimensions: Record<UiQualityDimension, EvaluationDimensionResult>;
  constraints: Array<{ id: string; ok: boolean; evidence: string }>;
}

export interface DomainArchitectureEvaluationReport {
  schema: typeof DOMAIN_EVALUATION_SCHEMA;
  ok: boolean;
  structuralValidation: { ok: boolean; issues: DomainArchitectureIssue[] };
  domainFidelity: DomainFidelityReport;
  capabilityMapping: CapabilityMappingReport;
  domainToUiTraceability: TraceabilityReport;
  uiQuality: UiQualityReport;
  baselineIntegrity: EvaluationDimensionResult;
  evolutionSafety: EvaluationDimensionResult;
  traceabilityDigest: string | null;
}

export interface EvaluateDomainArchitectureInput {
  domain: DomainModel;
  capabilityMapping: CapabilityMapping;
  uiSpec: UiSpec;
  catalogue?: BaselineCapabilityCatalogue;
  registry?: UiCompositionRegistry;
  compilation?: DomainCompilationResult | null;
  traceability?: TraceabilityGraph | null;
  referenceDomain?: DomainReference;
  reuseJudgments?: ReuseJudgment[];
  workflowEvidence?: WorkflowEvidence[];
  uiBehaviorEvidence?: Partial<
    Record<UiQualityDimension, { passed: boolean; evidence: string[] }>
  >;
  backlogEvidence?: { passed: boolean; evidence: string[] };
  catalogueVerification?: Pick<CatalogueVerificationResult, "ok" | "issues">;
  thresholds?: {
    domainFidelity?: number;
    reusePrecision?: number;
    traceabilityCoverage?: number;
  };
}

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "are",
  "was",
  "must",
  "can",
  "all",
  "per",
  "not",
  "but",
  "its",
  "their",
]);

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function tokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !STOPWORDS.has(token));
}

function namesMatch(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const na = tokens(a);
  const nb = tokens(b);
  if (na.length === 0 || nb.length === 0) return a.trim().toLowerCase() === b.trim().toLowerCase();
  if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
  if (na.join(" ") === nb.join(" ")) return true;
  const sa = new Set(na);
  const sb = new Set(nb);
  let intersection = 0;
  for (const token of sa) if (sb.has(token)) intersection += 1;
  const union = sa.size + sb.size - intersection;
  if (union > 0 && intersection / union >= 0.6) return true;
  const joinedA = na.join(" ");
  const joinedB = nb.join(" ");
  return joinedA.length >= 4 && joinedB.length >= 4 && (joinedA.includes(joinedB) || joinedB.includes(joinedA));
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function evaluateDomainFidelity(
  input: EvaluateDomainArchitectureInput,
  domain: DomainModel,
  threshold: number
): DomainFidelityReport {
  const reference = input.referenceDomain;
  if (!reference) {
    return {
      status: "not_evaluated",
      score: null,
      capabilityRecall: null,
      entityRecall: null,
      workflowRecall: null,
      mustCapabilitiesMatched: null,
      evidence: ["no independent reference domain supplied"],
    };
  }
  const evidence: string[] = [];
  const refCapabilities = asArray<NonNullable<DomainReference["capabilities"]>[number]>(
    reference.capabilities
  );
  let matchedCaps = 0;
  let mustCapsMatched = 0;
  let mustCapsTotal = 0;
  for (const refCap of refCapabilities) {
    const matched = domain.capabilities.some(
      (cap) =>
        (refCap.id && cap.id === refCap.id) ||
        namesMatch(refCap.name, cap.name) ||
        namesMatch(refCap.name, cap.description)
    );
    if (matched) matchedCaps += 1;
    if (refCap.priority === "must" || refCap.priority === undefined) {
      mustCapsTotal += 1;
      if (matched) mustCapsMatched += 1;
    }
    if (!matched) evidence.push(`unmatched reference capability: ${refCap.name}`);
  }
  const refEntities = asArray<NonNullable<DomainReference["entities"]>[number]>(
    reference.entities
  );
  let matchedEntities = 0;
  for (const refEntity of refEntities) {
    const matched = domain.entities.some(
      (entity) =>
        (refEntity.id && entity.id === refEntity.id) ||
        namesMatch(refEntity.name, entity.name) ||
        namesMatch(refEntity.name, entity.id)
    );
    if (matched) matchedEntities += 1;
    else evidence.push(`unmatched reference entity: ${refEntity.name}`);
  }
  const refWorkflows = asArray<NonNullable<DomainReference["workflows"]>[number]>(
    reference.workflows
  );
  let matchedWorkflows = 0;
  for (const refWorkflow of refWorkflows) {
    const matched = domain.workflows.some(
      (workflow) =>
        (refWorkflow.name && namesMatch(refWorkflow.name, workflow.name)) ||
        (refWorkflow.entity &&
          (namesMatch(refWorkflow.entity, workflow.entity) ||
            domain.entities.some(
              (entity) =>
                entity.id === workflow.entity &&
                namesMatch(refWorkflow.entity as string, entity.name)
            )))
    );
    if (matched) matchedWorkflows += 1;
    else evidence.push(`unmatched reference workflow: ${refWorkflow.name ?? refWorkflow.entity ?? "(unnamed)"}`);
  }
  const capabilityRecall = refCapabilities.length > 0 ? matchedCaps / refCapabilities.length : null;
  const entityRecall = refEntities.length > 0 ? matchedEntities / refEntities.length : null;
  const workflowRecall = refWorkflows.length > 0 ? matchedWorkflows / refWorkflows.length : null;
  const parts = [capabilityRecall, entityRecall, workflowRecall].filter(
    (v): v is number => v !== null
  );
  const score = parts.length > 0 ? parts.reduce((a, b) => a + b, 0) / parts.length : null;
  const mustCapabilitiesMatched = mustCapsTotal > 0 ? mustCapsMatched === mustCapsTotal : null;
  evidence.unshift(
    `reference capabilities matched ${matchedCaps}/${refCapabilities.length}; entities matched ${matchedEntities}/${refEntities.length}` +
      (refWorkflows.length > 0 ? `; workflows matched ${matchedWorkflows}/${refWorkflows.length}` : "")
  );
  if (score === null) {
    return {
      status: "not_evaluated",
      score: null,
      capabilityRecall,
      entityRecall,
      workflowRecall,
      mustCapabilitiesMatched,
      evidence,
    };
  }
  const pass = (mustCapabilitiesMatched !== false) && score >= threshold;
  return {
    status: pass ? "pass" : "fail",
    score: round(score),
    capabilityRecall: capabilityRecall === null ? null : round(capabilityRecall),
    entityRecall: entityRecall === null ? null : round(entityRecall),
    workflowRecall: workflowRecall === null ? null : round(workflowRecall),
    mustCapabilitiesMatched,
    evidence,
  };
}

function evaluateCapabilityMapping(
  input: EvaluateDomainArchitectureInput,
  mapping: CapabilityMapping,
  threshold: number
): CapabilityMappingReport {
  const reusedPairs: Array<{ capabilityId: string; baselineCapabilityId: string }> = [];
  for (const entry of asArray<CapabilityMapping["mappings"][number]>(mapping?.mappings)) {
    if (!isRecord(entry)) continue;
    if (entry.disposition === "reuse" || entry.disposition === "extend") {
      for (const baselineId of asArray<string>(entry.baselineCapabilities)) {
        reusedPairs.push({ capabilityId: entry.capabilityId, baselineCapabilityId: baselineId });
      }
    }
  }
  const judgments = Array.isArray(input.reuseJudgments) ? input.reuseJudgments : null;
  if (!judgments) {
    return {
      status: "not_evaluated",
      reusePrecision: null,
      reusedPairCount: reusedPairs.length,
      judgedPairCount: 0,
      evidence: ["no evaluator reuse judgments supplied; baseline reuse precision not evaluated"],
    };
  }
  const pairKey = (capabilityId: string, baselineCapabilityId: string): string =>
    `${capabilityId}\u0000${baselineCapabilityId}`;
  const reusedSet = new Set(reusedPairs.map((p) => pairKey(p.capabilityId, p.baselineCapabilityId)));
  const evidence: string[] = [];
  let fitsCount = 0;
  let validJudgments = 0;
  const seen = new Set<string>();
  for (const judgment of judgments) {
    const key = pairKey(judgment.capabilityId, judgment.baselineCapabilityId);
    if (!reusedSet.has(key)) {
      evidence.push(
        `judgment references a pair that is not reused/extended: ${judgment.capabilityId} -> ${judgment.baselineCapabilityId}`
      );
      return {
        status: "fail",
        reusePrecision: null,
        reusedPairCount: reusedPairs.length,
        judgedPairCount: validJudgments,
        evidence,
      };
    }
    if (seen.has(key)) {
      evidence.push(
        `duplicate reuse judgment for ${judgment.capabilityId} -> ${judgment.baselineCapabilityId}`
      );
      return {
        status: "fail",
        reusePrecision: null,
        reusedPairCount: reusedPairs.length,
        judgedPairCount: validJudgments,
        evidence,
      };
    }
    seen.add(key);
    validJudgments += 1;
    if (judgment.fits) fitsCount += 1;
    else {
      evidence.push(
        `unfit reuse: ${judgment.capabilityId} -> ${judgment.baselineCapabilityId}${judgment.note ? ` (${judgment.note})` : ""}`
      );
    }
  }
  const precision = validJudgments > 0 ? fitsCount / validJudgments : null;
  if (precision === null) {
    return {
      status: "not_evaluated",
      reusePrecision: null,
      reusedPairCount: reusedPairs.length,
      judgedPairCount: 0,
      evidence: ["no reuse pairs were judged"],
    };
  }
  evidence.unshift(
    `baseline capability reuse precision ${fitsCount}/${validJudgments} = ${round(precision)} across ${reusedPairs.length} reused/extended pair(s)`
  );
  if (validJudgments < reusedPairs.length) {
    evidence.push(
      `judgments cover ${validJudgments}/${reusedPairs.length} reused/extended baseline capability pairs`
    );
  }
  const pass = precision >= threshold && validJudgments === reusedPairs.length;
  return {
    status: pass ? "pass" : "fail",
    reusePrecision: round(precision),
    reusedPairCount: reusedPairs.length,
    judgedPairCount: validJudgments,
    evidence,
  };
}

const REPRESENTING_KINDS: ReadonlySet<TraceabilityNodeKind> = new Set([
  "page",
  "dashboard",
  "section",
  "app_spec_entity",
  "app_spec_view",
  "app_spec_dashboard",
  "app_spec_rule",
  "implementation",
]);

function evaluateTraceability(
  input: EvaluateDomainArchitectureInput,
  domain: DomainModel,
  graph: TraceabilityGraph,
  threshold: number
): TraceabilityReport {
  const nodeIndex = traceabilityNodeIndex(graph);
  const totalRequirements = domain.requirements.length;
  const represented: string[] = [];
  const missing: string[] = [];
  const evidence: string[] = [];
  for (const requirement of domain.requirements) {
    const startId = `req:${requirement.id}`;
    const reachable = forwardTrace(graph, startId, {
      relations: REQUIREMENT_ATTRIBUTION_RELATIONS,
    });
    const isRepresented = reachable.some((nodeId) => {
      const node = nodeIndex.get(nodeId);
      return node !== undefined && REPRESENTING_KINDS.has(node.kind);
    });
    if (isRepresented) represented.push(requirement.id);
    else {
      missing.push(requirement.id);
      evidence.push(`requirement ${requirement.id} has no represented UI/workflow/implementation node`);
    }
  }
  const structuralCoverage =
    totalRequirements > 0 ? round((represented.length / totalRequirements) * 100) : null;
  evidence.unshift(
    `domain-to-UI structural traceability coverage ${represented.length}/${totalRequirements}` +
      (structuralCoverage === null ? "" : ` = ${structuralCoverage}%`)
  );

  let validated: string[] = [];
  let unvalidated: string[] = [];
  let validatedCoverage: number | null = null;
  let status: TraceabilityReport["status"];
  const workflowEvidence = input.workflowEvidence;
  if (!workflowEvidence) {
    unvalidated = [...represented];
    status = missing.length === 0 ? "pass" : "fail";
    evidence.push("no validated workflow/UI evidence supplied; validated coverage not evaluated");
  } else {
    const passingRefs = new Set<string>();
    const failedRefs = new Set<string>();
    for (const item of asArray<WorkflowEvidence>(workflowEvidence)) {
      if (!isRecord(item)) continue;
      for (const ref of asArray<string>(item.requirementRefs)) {
        if (item.passed) passingRefs.add(ref);
        else failedRefs.add(ref);
      }
    }
    validated = represented.filter((ref) => passingRefs.has(ref) && !failedRefs.has(ref));
    unvalidated = represented.filter((ref) => !validated.includes(ref));
    validatedCoverage =
      totalRequirements > 0 ? round((validated.length / totalRequirements) * 100) : null;
    evidence.unshift(
      `domain-to-UI validated traceability coverage ${validated.length}/${totalRequirements}` +
        (validatedCoverage === null ? "" : ` = ${validatedCoverage}%`)
    );
    if (unvalidated.length > 0) {
      evidence.push(`unvalidated represented requirements: ${unvalidated.join(", ")}`);
    }
    status =
      missing.length === 0 &&
      validatedCoverage !== null &&
      validatedCoverage >= threshold
        ? "pass"
        : "fail";
  }
  return {
    status,
    totalRequirements,
    representedRequirements: represented,
    missingRequirements: missing,
    structuralCoverage,
    validatedRequirements: validated,
    unvalidatedRequirements: unvalidated,
    validatedCoverage,
    evidence,
  };
}

function evaluateUiQuality(
  input: EvaluateDomainArchitectureInput,
  uiSpec: UiSpec,
  validationIssues: DomainArchitectureIssue[],
  registry: UiCompositionRegistry
): UiQualityReport {
  const hasValidationIssues = validationIssues.length > 0;
  const issueEvidence = validationIssues.slice(0, 10).map((i) => `${i.path}: ${i.message}`);
  const behavior = input.uiBehaviorEvidence ?? {};
  const dimension = (
    name: UiQualityDimension,
    structuralPass: boolean,
    evidence: string[]
  ): EvaluationDimensionResult => {
    const override = behavior[name];
    if (override) {
      return {
        status: override.passed ? "pass" : "fail",
        evidence: [...evidence, ...override.evidence],
      };
    }
    return {
      status: structuralPass ? "pass" : "fail",
      evidence: structuralPass ? evidence : [...evidence, ...issueEvidence].slice(0, 20),
    };
  };

  const pages = asArray<UiSpec["pages"][number]>(uiSpec?.pages);
  const dashboards = asArray<UiSpec["dashboards"][number]>(uiSpec?.dashboards);
  const navigation = asArray<UiSpec["navigation"][number]>(uiSpec?.navigation);
  const roleExperiences = asArray<UiSpec["roleExperiences"][number]>(uiSpec?.roleExperiences);
  const accessibilityRecord = isRecord(uiSpec?.accessibility) ? uiSpec.accessibility : {};
  const accessibilityRequirements = asArray<unknown>(
    (accessibilityRecord as Record<string, unknown>).requirements
  );
  const nonUnresolvedPages = pages.filter(
    (p) => isRecord(p) && p.expressibility !== "unresolved"
  );
  const domainAlignmentPass =
    !hasValidationIssues &&
    nonUnresolvedPages.every(
      (p) =>
        nonEmptyString(p.domainContext) &&
        nonEmptyString(p.purpose) &&
        asArray<unknown>(p.capabilities).length > 0
    );
  const infoArchPass =
    !hasValidationIssues &&
    navigation.length > 0 &&
    roleExperiences.every(
      (exp) =>
        isRecord(exp) &&
        (exp.landingPage !== undefined || asArray<unknown>(exp.navigation).length > 0)
    );
  const compositionPass =
    !hasValidationIssues &&
    nonUnresolvedPages.every((p) => asArray<unknown>(p.sections).length > 0);
  const customComponentsUsed = new Set<string>();
  for (const page of pages) {
    if (!isRecord(page)) continue;
    for (const section of asArray<{ component?: string }>(page.sections)) {
      if (nonEmptyString(section?.component)) customComponentsUsed.add(section.component!);
    }
  }
  for (const dashboard of dashboards) {
    if (!isRecord(dashboard)) continue;
    for (const section of asArray<{ component?: string }>(dashboard.sections)) {
      if (nonEmptyString(section?.component)) customComponentsUsed.add(section.component!);
    }
  }
  const consistencyPass = !hasValidationIssues;
  const usabilityPass =
    !hasValidationIssues &&
    nonUnresolvedPages.every(
      (p) =>
        nonEmptyString(p.purpose) &&
        asArray<unknown>(p.roles).length > 0 &&
        asArray<unknown>(p.sections).length > 0
    );
  const accessibilityPass = !hasValidationIssues && accessibilityRequirements.length > 0;

  const dimensions: Record<UiQualityDimension, EvaluationDimensionResult> = {
    domain_alignment: dimension(
      "domain_alignment",
      domainAlignmentPass,
      [`${nonUnresolvedPages.length} page(s) declare domain context, purpose, roles and capabilities`]
    ),
    information_architecture: dimension(
      "information_architecture",
      infoArchPass,
      [
        `${navigation.length} navigation item(s) resolve to pages/dashboards/entities`,
        `${roleExperiences.length} role experience(s) validated`,
      ]
    ),
    composition: dimension(
      "composition",
      compositionPass,
      [
        `${pages.length} page(s) compose registered archetypes/components`,
        `${dashboards.length} dashboard(s) composed`,
      ]
    ),
    consistency: dimension(
      "consistency",
      consistencyPass,
      [`${customComponentsUsed.size} distinct component reference(s) checked against the composition registry`]
    ),
    usability: dimension(
      "usability",
      usabilityPass,
      [`${nonUnresolvedPages.length} page(s) have purpose, roles and at least one section`]
    ),
    accessibility: dimension(
      "accessibility",
      accessibilityPass,
      [
        `${accessibilityRequirements.length} accessibility requirement(s) declared against registry rules (${registry.accessibility.length} available)`,
        "browser-level accessibility behavior requires separate evaluator evidence",
      ]
    ),
  };
  const constraints = UI_QUALITY_CONSTRAINTS.map((constraint) => ({
    id: constraint.id,
    ok: hasValidationIssues ? false : true,
    evidence: hasValidationIssues
      ? issueEvidence.slice(0, 3).join("; ") || "structural validation failed"
      : `structural validation passed (${constraint.requirement})`,
  }));
  return { dimensions, constraints };
}

function evaluateBaselineIntegrity(
  input: EvaluateDomainArchitectureInput,
  mapping: CapabilityMapping,
  catalogue: BaselineCapabilityCatalogue,
  validationIssues: DomainArchitectureIssue[]
): EvaluationDimensionResult {
  const evidence: string[] = [];
  if (validationIssues.length > 0) {
    return {
      status: "fail",
      evidence: validationIssues.slice(0, 10).map((i) => `${i.path}: ${i.message}`),
    };
  }
  if (input.catalogueVerification && !input.catalogueVerification.ok) {
    return {
      status: "fail",
      evidence: [
        ...evidence,
        ...input.catalogueVerification.issues.map((i) => `${i.path}: ${i.message}`),
      ],
    };
  }
  const protectedTouched = asArray<CapabilityMapping["mappings"][number]>(mapping?.mappings)
    .filter(isRecord)
    .filter((entry) =>
      asArray<string>(entry.baselineCapabilities).some((id) => {
        const cap = catalogue.capabilities.find((c) => c.id === id);
        return cap?.protected === true;
      })
    );
  let unapproved = 0;
  for (const entry of protectedTouched) {
    if (entry.disposition !== "reuse" && !entry.protectedApprovalRef) unapproved += 1;
  }
  if (unapproved > 0) {
    return {
      status: "fail",
      evidence: [`${unapproved} protected capability change(s) lack recorded approval references`],
    };
  }
  evidence.push(
    `${protectedTouched.length} protected baseline capability reference(s) checked; no protected capability changed without approval reference`
  );
  if (!input.catalogueVerification) {
    evidence.push("catalogue verification against the pinned baseline tree was not supplied");
  }
  return { status: "pass", evidence };
}

export function evaluateDomainArchitecture(
  input: EvaluateDomainArchitectureInput
): DomainArchitectureEvaluationReport {
  const catalogue = input.catalogue ?? BASELINE_CAPABILITY_CATALOGUE;
  const registry = input.registry ?? UI_COMPOSITION_REGISTRY;
  const validation = validateDomainArchitectureBundle(
    {
      domain: input.domain,
      capabilityMapping: input.capabilityMapping,
      uiSpec: input.uiSpec,
    },
    { catalogue, registry }
  );
  const structuralIssues = validation.issues;
  const thresholds = input.thresholds ?? {};
  const domainThreshold = thresholds.domainFidelity ?? 0.75;
  const reuseThreshold = thresholds.reusePrecision ?? 0.8;
  const coverageThreshold = thresholds.traceabilityCoverage ?? 100;

  const rawDomain: Record<string, unknown> = isRecord(input.domain) ? input.domain : {};
  const rawMapping: Record<string, unknown> = isRecord(input.capabilityMapping)
    ? input.capabilityMapping
    : {};
  const rawUiSpec: Record<string, unknown> = isRecord(input.uiSpec) ? input.uiSpec : {};
  const domain = {
    ...rawDomain,
    requirements: asArray(rawDomain.requirements),
    contexts: asArray(rawDomain.contexts),
    capabilities: asArray(rawDomain.capabilities),
    entities: asArray(rawDomain.entities),
    workflows: asArray(rawDomain.workflows),
    roles: asArray(rawDomain.roles),
    rules: asArray(rawDomain.rules),
    events: asArray(rawDomain.events),
    unresolvedDecisions: asArray(rawDomain.unresolvedDecisions),
  } as unknown as DomainModel;
  const mapping = {
    ...rawMapping,
    mappings: asArray(rawMapping.mappings),
  } as unknown as CapabilityMapping;
  const uiSpec = {
    ...rawUiSpec,
    navigation: asArray(rawUiSpec.navigation),
    dashboards: asArray(rawUiSpec.dashboards),
    pages: asArray(rawUiSpec.pages),
    roleExperiences: asArray(rawUiSpec.roleExperiences),
  } as unknown as UiSpec;

  const domainFidelity = evaluateDomainFidelity(input, domain, domainThreshold);
  const capabilityMapping = evaluateCapabilityMapping(input, mapping, reuseThreshold);

  let graph: TraceabilityGraph | null = input.traceability ?? null;
  const compilation =
    input.compilation && input.compilation.ok ? input.compilation : validation.compilation;
  if (!graph && compilation && compilation.ok) {
    graph = deriveTraceability({
      domain,
      capabilityMapping: mapping,
      uiSpec,
      compilation,
      catalogue,
    });
  }
  const domainToUiTraceability: TraceabilityReport = graph
    ? evaluateTraceability(input, domain, graph, coverageThreshold)
    : {
        status: "not_evaluated",
        totalRequirements: domain.requirements?.length ?? 0,
        representedRequirements: [],
        missingRequirements: (domain.requirements ?? []).map((r) => r.id),
        structuralCoverage: null,
        validatedRequirements: [],
        unvalidatedRequirements: [],
        validatedCoverage: null,
        evidence: ["traceability graph unavailable because structural validation failed"],
      };

  const uiQuality = evaluateUiQuality(input, uiSpec, structuralIssues, registry);
  const baselineIntegrity = evaluateBaselineIntegrity(
    input,
    mapping,
    catalogue,
    structuralIssues
  );
  const evolutionSafety: EvaluationDimensionResult = input.backlogEvidence
    ? {
        status: input.backlogEvidence.passed ? "pass" : "fail",
        evidence: input.backlogEvidence.evidence,
      }
    : { status: "not_evaluated", evidence: ["no evolution/regression evidence supplied"] };

  const failures: string[] = [];
  if (!validation.ok) failures.push("structural validation failed");
  if (domainFidelity.status === "fail") failures.push("domain fidelity failed");
  if (capabilityMapping.status === "fail") failures.push("capability mapping failed");
  if (domainToUiTraceability.status === "fail") failures.push("traceability failed");
  for (const dim of UI_QUALITY_DIMENSIONS) {
    if (uiQuality.dimensions[dim].status === "fail") failures.push(`ui quality ${dim} failed`);
  }
  if (baselineIntegrity.status === "fail") failures.push("baseline integrity failed");
  if (evolutionSafety.status === "fail") failures.push("evolution safety failed");

  return {
    schema: DOMAIN_EVALUATION_SCHEMA,
    ok: failures.length === 0,
    structuralValidation: { ok: validation.ok, issues: structuralIssues },
    domainFidelity,
    capabilityMapping,
    domainToUiTraceability,
    uiQuality,
    baselineIntegrity,
    evolutionSafety,
    traceabilityDigest: graph ? `${graph.nodes.length} nodes/${graph.edges.length} edges` : null,
  };
}


