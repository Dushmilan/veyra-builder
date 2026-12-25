/**
 * R-008 Phase 4 arm C approval and frozen approved-spec artifact.
 *
 * Research-harness only. Implements the classification-gated blocking check
 * and the immutable approved specification with canonical R-005-style digest.
 * Research approvals are evidence only and do not satisfy R-005 operator
 * authentication.
 */
import { digestCanonicalJson, formatSha256Digest, sha256HexUtf8 } from "../../lib/decision-state-primitives";
import type { AppBlueprint } from "../../lib/customization-brief";
import {
  R008_CLASSIFICATION_VERSION,
  R008_CONTRACTS_VERSION,
  R008_PROVENANCE_VERSION,
  R008_SPEC_SCHEMA_VERSION,
  computeApprovedSpecDigest,
  sealApprovedSpec,
  verifyApprovedSpecDigest,
} from "./contracts";
import type {
  DynamicDiscoveryArtifact,
  DynamicRecommendationRecord,
  R008FrozenBusiness,
} from "./dynamic-discovery";

export interface ApprovalBlocker {
  id: string;
  title: string | null;
  decisionClass: string | null;
  status: string | null;
  reason: string;
}

export class R008ApprovalBlockedError extends Error {
  readonly blockers: ApprovalBlocker[];
  constructor(blockers: ApprovalBlocker[]) {
    super(
      `R-008 approved specification is blocked by ${blockers.length} item(s): ${blockers
        .map((b) => `${b.id} (${b.reason})`)
        .join(", ")}`
    );
    this.name = "R008ApprovalBlockedError";
    this.blockers = blockers;
  }
}

export interface ApprovedSpecInputManifest {
  briefSha256: string;
  dossierSha256: string;
  baselineCommit: string;
  baselineInventorySha256: string;
  internalContextSha256: string;
  manifestDigest?: string;
}

export interface BuildApprovedSpecInput {
  specId: string;
  approvalRecordId: string;
  business: R008FrozenBusiness;
  createdAt: string;
  approvedAt: string;
  approvedBy: "customer_oracle" | "operator";
  inputManifest: ApprovedSpecInputManifest;
  discovery: DynamicDiscoveryArtifact;
  blueprint: AppBlueprint;
  baselineDisposition?: Array<Record<string, unknown>>;
  outstandingAssumptions?: Array<Record<string, unknown>>;
  defectsOrGaps?: Array<Record<string, unknown>>;
}

function isLowImpact(record: DynamicRecommendationRecord): boolean {
  return record.classification.effectiveClass === "low_impact_reversible";
}

/**
 * Blocking predicate for arm C approval over the dynamic discovery
 * recommendation records. Low-impact adopted items, confirmed/modified/rejected
 * resolutions, and non-blocking assumptions are clear; unresolved/proposed
 * consequential or high-impact items block.
 */
export function findApprovalBlockers(
  recommendations: DynamicRecommendationRecord[]
): ApprovalBlocker[] {
  const blockers: ApprovalBlocker[] = [];
  for (const record of recommendations) {
    const cls = record.classification.effectiveClass;
    const status = record.status;
    if (isLowImpact(record)) continue;
    if (status === "confirmed" || status === "modified" || status === "rejected") continue;
    if (status === "superseded") continue;
    if (cls === "consequential_clarifiable" || cls === "high_impact_irreversible") {
      blockers.push({
        id: record.id,
        title: record.title ?? null,
        decisionClass: cls,
        status,
        reason:
          record.oracleResponse?.outcome === "unknown_requires_confirmation"
            ? "oracle_unknown_requires_confirmation"
            : "consequential_or_high_impact_not_resolved",
      });
    }
  }
  return blockers;
}

function sha256FileTextOrDigestLabel(sha: string): string {
  return sha.startsWith("sha256:") ? sha : formatSha256Digest(sha);
}

function buildManifestDigest(
  manifest: ApprovedSpecInputManifest,
  normalized: {
    briefSha256: string;
    dossierSha256: string;
    baselineInventorySha256: string;
  }
): string {
  if (manifest.manifestDigest) return manifest.manifestDigest;
  return digestCanonicalJson({
    briefSha256: normalized.briefSha256,
    dossierSha256: normalized.dossierSha256,
    baselineCommit: manifest.baselineCommit,
    baselineInventorySha256: normalized.baselineInventorySha256,
    internalContextSha256: manifest.internalContextSha256,
  });
}

function provenanceMapFromDiscovery(
  input: BuildApprovedSpecInput
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const recommendation of input.discovery.recommendations) {
    rows.push({
      id: recommendation.id,
      title: recommendation.title ?? null,
      kind: recommendation.statementKind,
      status: recommendation.status,
      decisionClass: recommendation.classification.effectiveClass,
      evidence: recommendation.evidence ?? [],
      oracleResponse: recommendation.oracleResponse ?? null,
      resolutionActor:
        recommendation.classification.effectiveClass === "low_impact_reversible"
          ? "agent_rule"
          : recommendation.oracleResponse
            ? "customer_oracle"
            : null,
    });
  }
  for (const question of input.discovery.questions) {
    rows.push({
      id: question.id,
      question: question.question,
      kind: question.oracleResponse?.status === "known" ? "confirmed" : "unresolved",
      decisionClass: question.decisionClass ?? null,
      oracleResponse: question.oracleResponse ?? null,
      resolutionActor: "customer_oracle",
    });
  }
  return rows;
}

function confirmedStatementsFromDiscovery(
  discovery: DynamicDiscoveryArtifact
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const recommendation of discovery.recommendations) {
    if (recommendation.status === "confirmed" || recommendation.status === "modified") {
      out.push({
        id: recommendation.id,
        statement: recommendation.statement ?? recommendation.recommendation ?? recommendation.title,
        source: recommendation.oracleResponse ? "customer_oracle" : "recommendation_resolution",
        decisionClass: recommendation.classification.effectiveClass,
      });
    }
  }
  for (const question of discovery.questions) {
    if (question.oracleResponse?.status === "known") {
      out.push({
        id: question.id,
        statement: question.oracleResponse.answer ?? "",
        source: "dossier_entry",
        matchedEntryId: question.oracleResponse.matchedEntryId ?? null,
      });
    }
  }
  return out;
}

function exclusionsFromDiscovery(
  discovery: DynamicDiscoveryArtifact
): Array<Record<string, unknown>> {
  return discovery.recommendations
    .filter((r) => r.status === "rejected")
    .map((r) => ({
      id: r.id,
      title: r.title ?? null,
      statement: r.statement ?? r.recommendation ?? null,
      reason: r.oracleResponse?.reason ?? "rejected_by_customer_oracle",
    }));
}

function deriveArchitectureSections(blueprint: AppBlueprint): {
  capabilities: Array<Record<string, unknown>>;
  entities: Array<Record<string, unknown>>;
  workflows: Array<Record<string, unknown>>;
  rules: Array<Record<string, unknown>>;
  navigation: Array<Record<string, unknown>>;
  pageArchitecture: Array<Record<string, unknown>>;
  uiCompositionDecisions: Array<Record<string, unknown>>;
} {
  const spec = blueprint.spec as unknown as Record<string, unknown>;
  const rawEntities = Array.isArray(spec.entities) ? spec.entities : [];
  const rawRules = Array.isArray(spec.rules) ? spec.rules : [];
  const rawDashboards = Array.isArray(spec.dashboards) ? spec.dashboards : [];
  const rawNavigation = Array.isArray(spec.navigation) ? spec.navigation : [];

  const entities = rawEntities
    .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
    .map((e) => ({
      key: e.key,
      name: e.name,
      fields: e.fields ?? [],
      views: e.views ?? [],
      workflow: e.workflow ?? null,
      provenance: { source: "discovery_blueprint", path: `spec.entities.${String(e.key)}` },
    }));

  const workflows = entities
    .filter((e) => e.workflow)
    .map((e) => ({
      entity: e.key,
      workflow: e.workflow,
      provenance: { source: "discovery_blueprint", path: `spec.entities.${String(e.key)}.workflow` },
    }));

  const capabilities: Array<Record<string, unknown>> = [];
  for (const entity of entities) {
    capabilities.push({
      id: `entity_${String(entity.key)}`,
      name: `Manage ${String(entity.name ?? entity.key)}`,
      kind: "entity_crud",
      provenance: { source: "discovery_blueprint", path: `spec.entities.${String(entity.key)}` },
    });
  }
  for (const [index, dashboard] of rawDashboards.entries()) {
    if (typeof dashboard === "object" && dashboard !== null) {
      const d = dashboard as Record<string, unknown>;
      capabilities.push({
        id: `dashboard_${String(d.key ?? d.name ?? index)}`,
        name: `Dashboard: ${String(d.name ?? d.key ?? index)}`,
        kind: "dashboard",
        provenance: { source: "discovery_blueprint", path: `spec.dashboards[${index}]` },
      });
    }
  }
  for (const [index, rule] of rawRules.entries()) {
    if (typeof rule === "object" && rule !== null) {
      const r = rule as Record<string, unknown>;
      capabilities.push({
        id: `rule_${String(r.key ?? r.name ?? index)}`,
        name: `Rule: ${String(r.name ?? r.key ?? index)}`,
        kind: "rule",
        provenance: { source: "discovery_blueprint", path: `spec.rules[${index}]` },
      });
    }
  }

  const rules = rawRules.filter(
    (r): r is Record<string, unknown> => typeof r === "object" && r !== null
  );
  const navigation = rawNavigation.filter(
    (n): n is Record<string, unknown> => typeof n === "object" && n !== null
  );

  const pageArchitecture = entities.map((e) => ({
    entity: e.key,
    views: Array.isArray(e.views)
      ? (e.views as Array<Record<string, unknown>>).map((v) => ({
          name: v.name,
          type: v.type,
        }))
      : [],
    provenance: { source: "discovery_blueprint", path: `spec.entities.${String(e.key)}.views` },
  }));

  const uiCompositionDecisions = rawDashboards.map((dashboard, index) => {
    const d = (dashboard && typeof dashboard === "object" ? dashboard : {}) as Record<string, unknown>;
    return {
      id: `dashboard_${String(d.key ?? d.name ?? index)}`,
      kind: "dashboard_composition",
      cards: Array.isArray(d.cards) ? d.cards : [],
      provenance: { source: "discovery_blueprint", path: `spec.dashboards[${index}]` },
    };
  });

  return {
    capabilities,
    entities,
    workflows,
    rules,
    navigation,
    pageArchitecture,
    uiCompositionDecisions,
  };
}

/**
 * Build the frozen R-008 approved specification and seal its canonical digest.
 * Throws R008ApprovalBlockedError when a blocking item remains.
 */
export function buildApprovedSpec(input: BuildApprovedSpecInput): Record<string, unknown> {
  const blockers = findApprovalBlockers(input.discovery.recommendations);
  if (blockers.length > 0) throw new R008ApprovalBlockedError(blockers);

  const architecture = deriveArchitectureSections(input.blueprint);
  const normalizedManifest = {
    briefSha256: sha256FileTextOrDigestLabel(input.inputManifest.briefSha256),
    dossierSha256: sha256FileTextOrDigestLabel(input.inputManifest.dossierSha256),
    baselineInventorySha256: sha256FileTextOrDigestLabel(
      input.inputManifest.baselineInventorySha256
    ),
  };
  const inputManifest = {
    ...input.inputManifest,
    ...normalizedManifest,
    manifestDigest: buildManifestDigest(input.inputManifest, normalizedManifest),
  };

  const discoveryArtifact = {
    recommendationsSha256: digestCanonicalJson(input.discovery.recommendations),
    provenanceMapSha256: digestCanonicalJson(
      provenanceMapFromDiscovery(input)
    ),
    proposalArchitectureSha256: digestCanonicalJson(input.blueprint),
    policyVersions: {
      contracts: R008_CONTRACTS_VERSION,
      classification: R008_CLASSIFICATION_VERSION,
      provenance: R008_PROVENANCE_VERSION,
    },
  };

  const approvalRecord = {
    approvalRecordId: input.approvalRecordId,
    approvedBy: input.approvedBy,
    approvedAt: input.approvedAt,
    scope: "full_spec" as const,
    changeRequestId: null,
    approvedSpecDigest: "",
  };

  const specBody: Record<string, unknown> = {
    schemaVersion: R008_SPEC_SCHEMA_VERSION,
    specId: input.specId,
    version: 1,
    parentSpecId: null,
    changeRequestId: null,
    businessId: input.business.id,
    createdAt: input.createdAt,
    status: "approved_frozen",
    approvalRecordId: input.approvalRecordId,
    inputManifest,
    discoveryArtifact,
    businessProfile: {
      name: input.business.name,
      businessType: input.business.businessType,
      tagline: input.business.tagline,
      operatingModel: input.business.operatingModel ?? "",
      visualDirection: input.business.visualDirection ?? "",
    },
    confirmedStatements: confirmedStatementsFromDiscovery(input.discovery),
    capabilities: architecture.capabilities,
    entities: architecture.entities,
    workflows: architecture.workflows,
    rules: architecture.rules,
    navigation: architecture.navigation,
    pageArchitecture: architecture.pageArchitecture,
    uiCompositionDecisions: architecture.uiCompositionDecisions,
    baselineDispositions: input.baselineDisposition ?? [],
    exclusions: exclusionsFromDiscovery(input.discovery),
    outstandingAssumptions: input.outstandingAssumptions ?? [],
    provenanceMap: provenanceMapFromDiscovery(input),
    defectsOrGaps: input.defectsOrGaps ?? [],
    approvalRecord,
  };

  return sealApprovedSpec(specBody);
}

/** Sanity helper for tests/callers: digest recomputation after storage. */
export function recomputeApprovedSpecDigest(spec: Record<string, unknown>): string {
  return computeApprovedSpecDigest(spec);
}

export function assertApprovedSpecDigest(spec: Record<string, unknown>): void {
  if (!verifyApprovedSpecDigest(spec)) {
    throw new Error("R-008 approved specification digest verification failed");
  }
}

/** Utility to hash raw bytes/text into the canonical digest string form. */
export function canonicalTextDigest(text: string): string {
  return formatSha256Digest(sha256HexUtf8(text));
}
