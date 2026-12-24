import { getDb, runMigrations } from "./db";
import { withImmediateTransaction } from "./db-transactions";
import {
  saveBriefRevision,
  type AppBlueprint,
  type SaveBriefRevisionInput,
} from "./customization-brief";
import {
  DECISION_STATE_VERSIONS,
  EQUIVALENCE_POLICY_VERSION,
  digestCanonicalJson,
  normalizeNfcText,
} from "./decision-state-primitives";
import { consequentialPaths } from "./app-spec-contract";
import {
  PD02_DEFAULT_POLICY,
  R006_POLICY_MANIFEST_VERSIONS,
  assertSupportedM1Versions,
  canonicalInputManifestDigest,
  computeDecisionDependencyProjection,
  computeDiscoveryInputProjection,
  deriveExpectedDecisionSet,
  normalizeDecisionInputs,
  policyManifestPinDigest,
  recomputeCarriedForwardDecisions,
  type CarryForwardDecisionInput,
  type DiscoveryClassificationPolicy,
  type ExpectedDecisionSet,
  type NormalizedDecisionInputs,
} from "./decision-state-model";
import {
  verifyDecisionState,
  type DecisionStateDocument,
  type VerificationResult,
} from "./decision-state-verifier";

/**
 * R-006 M2 C3: atomic canonical decision ledger + revision binding.
 *
 * The canonical ledger has one authoritative representation (header + rows +
 * conflict-group rows) bound to an immutable brief revision. Legacy
 * `spec_decisions`/`provenance_json` rows remain read-only evidence and are
 * reported as unverified; normal writes never create unverified-looking state
 * or caller-asserted `verified_complete` columns.
 */

export const CANONICAL_LEDGER_VALID_ORIGINS = new Set<string>([
  "customer_stated",
  "inferred",
  "baseline_derived",
  "platform_default",
  "unresolved",
  "legacy_unverified",
]);

export interface CanonicalResolutionInput {
  selected: string;
  resolutionContentDigest: string;
  questionPresentationDigest: string;
  evidencePresentedDigest: string;
  dependencyBindingDigest: string;
  explanation?: string;
  /** Canonical question/options shown to the operator (digest recomputed by production verifier). */
  question?: unknown;
  options?: unknown;
  /** Canonical evidence presented to the operator (digest recomputed by production verifier). */
  evidencePresented?: unknown;
}

export interface CanonicalDecisionInput {
  decisionId: string;
  path: string;
  origin: string;
  assumptionClass: string;
  conflictGroup?: string | null;
  evidenceRef?: string | null;
  storedBlockingFlag: boolean;
  resolution?: CanonicalResolutionInput | null;
  informational?: boolean;
}

export interface CanonicalConflictGroupResolutionInput {
  groupId: string;
  memberContentDigests: string[];
  groupResolutionDigest: string;
  selected: string;
}

export interface CanonicalDiscoveryArtifactInput {
  artifactDigest: string;
  artifactSchemaVersion: number;
  inputProjectionDigest?: string;
  decisionIds: string[];
  [key: string]: unknown;
}

export interface SaveDecisionLedgerInput {
  organizationId: number;
  revisionId: number;
  inputManifest: {
    digest: string;
    discoveryInputProjectionDigest: string;
    excludedFieldPolicy?: {
      policyVersion?: string;
      excludedFields?: string[];
    };
    [key: string]: unknown;
  };
  normalizedInputs: unknown;
  discoveryArtifact?: CanonicalDiscoveryArtifactInput | null;
  decisions: CanonicalDecisionInput[];
  conflictGroupResolutions?: CanonicalConflictGroupResolutionInput[];
  customerStatedEvidence?: Record<string, unknown>;
  pinnedDecisionIds?: string[];
}

export interface SaveDecisionLedgerOptions {
  /** Failure-injection hook called after ledger header insert, before rows. */
  onBeforeDecisionRows?: () => void;
  /** Failure-injection hook called before transaction commit. */
  onBeforeCommit?: () => void;
}

export interface CanonicalLedgerRecord {
  ledgerId: number;
  organizationId: number;
  revisionId: number;
  ledgerVersion: number;
  presence: "recorded";
  versions: {
    contract: string;
    schema: number;
    canonicalization: string;
    normalization: string;
    derivationRuleSet: string;
    projection: string;
    equivalencePolicyVersion: string;
  };
  policyManifest: typeof R006_POLICY_MANIFEST_VERSIONS;
  inputManifest: SaveDecisionLedgerInput["inputManifest"];
  inputManifestDigest: string;
  normalizedInputs: NormalizedDecisionInputs;
  normalizedInputsDigest: string;
  discoveryInputProjectionDigest: string;
  discoveryArtifact: CanonicalDiscoveryArtifactInput | null;
  customerStatedEvidence: Record<string, unknown>;
  expectedSet: ExpectedDecisionSet;
  expectedSetDigest: string;
  decisions: CanonicalDecisionInput[];
  conflictGroupResolutions: CanonicalConflictGroupResolutionInput[];
  ledgerDigest: string;
  storedVerificationProof: string | null;
  createdAt: string;
}

interface LedgerHeaderRow {
  id: number;
  organization_id: number;
  revision_id: number;
  ledger_version: number;
  presence: string;
  schema_version: number;
  contract_version: string;
  normalization_version: string;
  derivation_rule_set_version: string;
  projection_version: string;
  equivalence_policy_version: string;
  versions_json: string;
  policy_manifest_json: string;
  input_manifest_json: string;
  input_manifest_digest: string;
  normalized_inputs_json: string;
  normalized_inputs_digest: string;
  discovery_input_projection_digest: string;
  discovery_artifact_json: string | null;
  customer_stated_evidence_json: string;
  expected_set_json: string;
  expected_set_digest: string;
  ledger_digest: string;
  stored_verification_proof: string | null;
  created_at: string;
}

interface DecisionRow {
  decision_id: string;
  path: string;
  origin: string;
  assumption_class: string;
  conflict_group: string | null;
  evidence_ref: string | null;
  stored_blocking_flag: number;
  resolution_json: string | null;
  informational: number;
}

interface ConflictGroupRow {
  group_id: string;
  member_content_digests_json: string;
  group_resolution_digest: string;
  selected: string;
}

function versionsRecord() {
  return {
    ...DECISION_STATE_VERSIONS,
    equivalencePolicyVersion: EQUIVALENCE_POLICY_VERSION,
  };
}

function normalizeResolution(
  resolution: CanonicalResolutionInput | null | undefined,
): CanonicalResolutionInput | null {
  if (resolution === null || resolution === undefined) return null;
  if (typeof resolution !== "object" || Array.isArray(resolution)) {
    throw new Error("R005_SCHEMA_UNSUPPORTED: resolution must be an object or null");
  }
  const required = [
    "selected",
    "resolutionContentDigest",
    "questionPresentationDigest",
    "evidencePresentedDigest",
    "dependencyBindingDigest",
  ] as const;
  for (const field of required) {
    if (typeof resolution[field] !== "string" || resolution[field].trim().length === 0) {
      throw new Error(`R005_SCHEMA_UNSUPPORTED: resolution.${field} must be a non-empty string`);
    }
  }
  const out: CanonicalResolutionInput = {
    selected: normalizeNfcText(resolution.selected),
    resolutionContentDigest: resolution.resolutionContentDigest,
    questionPresentationDigest: resolution.questionPresentationDigest,
    evidencePresentedDigest: resolution.evidencePresentedDigest,
    dependencyBindingDigest: resolution.dependencyBindingDigest,
  };
  if (resolution.explanation !== undefined) {
    if (typeof resolution.explanation !== "string") {
      throw new Error("R005_SCHEMA_UNSUPPORTED: resolution.explanation must be a string");
    }
    out.explanation = normalizeNfcText(resolution.explanation);
  }
  for (const field of ["question", "options", "evidencePresented"] as const) {
    if (resolution[field] !== undefined) {
      out[field] = JSON.parse(JSON.stringify(resolution[field]));
    }
  }
  return out;
}

function validateAndCanonicalizeDecisions(
  decisions: CanonicalDecisionInput[],
): CanonicalDecisionInput[] {
  if (!Array.isArray(decisions)) {
    throw new Error("R005_SCHEMA_UNSUPPORTED: decisions must be an array");
  }
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const out: CanonicalDecisionInput[] = [];
  for (const decision of decisions) {
    if (!decision || typeof decision !== "object") {
      throw new Error("R005_SCHEMA_UNSUPPORTED: decision must be an object");
    }
    if (typeof decision.decisionId !== "string" || decision.decisionId.trim().length === 0) {
      throw new Error("R005_SCHEMA_UNSUPPORTED: decisionId required");
    }
    if (typeof decision.path !== "string" || decision.path.trim().length === 0) {
      throw new Error("R005_SCHEMA_UNSUPPORTED: path required");
    }
    if (typeof decision.origin !== "string" || !CANONICAL_LEDGER_VALID_ORIGINS.has(decision.origin)) {
      throw new Error(
        `R005_LEDGER_INTEGRITY: origin ${JSON.stringify(decision.origin)} is not a valid non-legacy-accepting canonical origin`,
      );
    }
    if (typeof decision.assumptionClass !== "string" || decision.assumptionClass.length === 0) {
      throw new Error("R005_SCHEMA_UNSUPPORTED: assumptionClass required");
    }
    if (seenIds.has(decision.decisionId)) {
      throw new Error(`R005_LEDGER_INTEGRITY: duplicate decisionId ${decision.decisionId}`);
    }
    if (seenPaths.has(decision.path)) {
      throw new Error(`R005_LEDGER_INTEGRITY: duplicate decision path ${decision.path}`);
    }
    seenIds.add(decision.decisionId);
    seenPaths.add(decision.path);
    // Caller-supplied resolver metadata is never accepted as canonical evidence.
    for (const forbidden of ["resolvedBy", "resolvedAt", "operator_confirmed"]) {
      if (Object.prototype.hasOwnProperty.call(decision, forbidden)) {
        throw new Error(`R005_LEDGER_INTEGRITY: field ${forbidden} is not canonical authorization evidence`);
      }
    }
    out.push({
      decisionId: decision.decisionId,
      path: decision.path,
      origin: decision.origin,
      assumptionClass: decision.assumptionClass,
      conflictGroup: decision.conflictGroup ?? null,
      evidenceRef: decision.evidenceRef ?? null,
      storedBlockingFlag: Boolean(decision.storedBlockingFlag),
      resolution: normalizeResolution(decision.resolution),
      informational: decision.informational === true,
    });
  }
  return out.sort((a, b) =>
    a.decisionId < b.decisionId ? -1 : a.decisionId > b.decisionId ? 1 : 0,
  );
}

function validateConflictGroups(
  groups: CanonicalConflictGroupResolutionInput[],
): CanonicalConflictGroupResolutionInput[] {
  const seen = new Set<string>();
  const out: CanonicalConflictGroupResolutionInput[] = [];
  for (const group of groups) {
    if (!group || typeof group.groupId !== "string" || group.groupId.length === 0) {
      throw new Error("R005_SCHEMA_UNSUPPORTED: conflict group groupId required");
    }
    if (seen.has(group.groupId)) {
      throw new Error(`R005_LEDGER_INTEGRITY: duplicate conflict group ${group.groupId}`);
    }
    seen.add(group.groupId);
    if (!Array.isArray(group.memberContentDigests) || !group.memberContentDigests.every((d) => typeof d === "string")) {
      throw new Error("R005_SCHEMA_UNSUPPORTED: memberContentDigests must be string[]");
    }
    if (typeof group.groupResolutionDigest !== "string" || typeof group.selected !== "string") {
      throw new Error("R005_SCHEMA_UNSUPPORTED: conflict group resolution fields required");
    }
    out.push({
      groupId: group.groupId,
      memberContentDigests: [...group.memberContentDigests],
      groupResolutionDigest: group.groupResolutionDigest,
      selected: normalizeNfcText(group.selected),
    });
  }
  return out.sort((a, b) => (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0));
}

function validateDiscoveryArtifact(
  artifact: CanonicalDiscoveryArtifactInput | null | undefined,
): CanonicalDiscoveryArtifactInput | null {
  if (artifact === null || artifact === undefined) return null;
  if (typeof artifact !== "object" || Array.isArray(artifact)) {
    throw new Error("R005_SCHEMA_UNSUPPORTED: discoveryArtifact must be an object or null");
  }
  if (typeof artifact.artifactDigest !== "string" || artifact.artifactDigest.length === 0) {
    throw new Error("R005_SCHEMA_UNSUPPORTED: discovery artifactDigest required");
  }
  if (typeof artifact.artifactSchemaVersion !== "number") {
    throw new Error("R005_SCHEMA_UNSUPPORTED: discovery artifactSchemaVersion required");
  }
  if (!Array.isArray(artifact.decisionIds) || !artifact.decisionIds.every((id) => typeof id === "string")) {
    throw new Error("R005_SCHEMA_UNSUPPORTED: discovery decisionIds must be string[]");
  }
  if (new Set(artifact.decisionIds).size !== artifact.decisionIds.length) {
    throw new Error("R005_LEDGER_INTEGRITY: duplicate pinned discovery decisionIds");
  }
  return { ...artifact, decisionIds: [...artifact.decisionIds] };
}

function policyFromManifest(
  input: SaveDecisionLedgerInput,
): DiscoveryClassificationPolicy {
  const excluded = input.inputManifest.excludedFieldPolicy;
  if (!excluded || typeof excluded !== "object" || Array.isArray(excluded)) {
    throw new Error(
      "R005_SCHEMA_UNSUPPORTED: inputManifest.excludedFieldPolicy is required",
    );
  }
  if (typeof excluded.policyVersion !== "string" || excluded.policyVersion.length === 0) {
    throw new Error(
      "R005_SCHEMA_UNSUPPORTED: inputManifest.excludedFieldPolicy.policyVersion is required",
    );
  }
  if (excluded.policyVersion !== PD02_DEFAULT_POLICY.policyVersion) {
    throw new Error(
      `R005_SCHEMA_UNSUPPORTED: unsupported excluded-field policy version ${JSON.stringify(excluded.policyVersion)}`,
    );
  }
  if (
    excluded.excludedFields !== undefined &&
    (!Array.isArray(excluded.excludedFields) ||
      !excluded.excludedFields.every((field) => typeof field === "string"))
  ) {
    throw new Error(
      "R005_SCHEMA_UNSUPPORTED: inputManifest.excludedFieldPolicy.excludedFields must be string[]",
    );
  }
  return {
    policyVersion: excluded.policyVersion,
    catalogId: PD02_DEFAULT_POLICY.catalogId,
    allowlist: PD02_DEFAULT_POLICY.allowlist,
    excludedFields: Array.isArray(excluded.excludedFields) ? [...excluded.excludedFields] : [],
  };
}

function rowToDecision(row: DecisionRow): CanonicalDecisionInput {
  return {
    decisionId: row.decision_id,
    path: row.path,
    origin: row.origin,
    assumptionClass: row.assumption_class,
    conflictGroup: row.conflict_group,
    evidenceRef: row.evidence_ref,
    storedBlockingFlag: Boolean(row.stored_blocking_flag),
    resolution: row.resolution_json
      ? (JSON.parse(row.resolution_json) as CanonicalResolutionInput)
      : null,
    informational: Boolean(row.informational),
  };
}

function rowToGroup(row: ConflictGroupRow): CanonicalConflictGroupResolutionInput {
  return {
    groupId: row.group_id,
    memberContentDigests: JSON.parse(row.member_content_digests_json) as string[],
    groupResolutionDigest: row.group_resolution_digest,
    selected: row.selected,
  };
}

function headerToRecord(
  db: ReturnType<typeof getDb>,
  header: LedgerHeaderRow,
): CanonicalLedgerRecord {
  const decisionRows = db
    .prepare(
      `SELECT decision_id, path, origin, assumption_class, conflict_group, evidence_ref,
              stored_blocking_flag, resolution_json, informational
         FROM decision_ledger_decisions WHERE ledger_id = ? ORDER BY decision_id`,
    )
    .all(header.id) as DecisionRow[];
  const groupRows = db
    .prepare(
      `SELECT group_id, member_content_digests_json, group_resolution_digest, selected
         FROM decision_ledger_conflict_groups WHERE ledger_id = ? ORDER BY group_id`,
    )
    .all(header.id) as ConflictGroupRow[];
  const versions = JSON.parse(header.versions_json) as CanonicalLedgerRecord["versions"];
  return {
    ledgerId: header.id,
    organizationId: header.organization_id,
    revisionId: header.revision_id,
    ledgerVersion: header.ledger_version,
    presence: "recorded",
    versions,
    policyManifest: JSON.parse(header.policy_manifest_json) as typeof R006_POLICY_MANIFEST_VERSIONS,
    inputManifest: JSON.parse(header.input_manifest_json) as SaveDecisionLedgerInput["inputManifest"],
    inputManifestDigest: header.input_manifest_digest,
    normalizedInputs: JSON.parse(header.normalized_inputs_json) as NormalizedDecisionInputs,
    normalizedInputsDigest: header.normalized_inputs_digest,
    discoveryInputProjectionDigest: header.discovery_input_projection_digest,
    discoveryArtifact: header.discovery_artifact_json
      ? (JSON.parse(header.discovery_artifact_json) as CanonicalDiscoveryArtifactInput)
      : null,
    customerStatedEvidence: JSON.parse(header.customer_stated_evidence_json) as Record<string, unknown>,
    expectedSet: JSON.parse(header.expected_set_json) as ExpectedDecisionSet,
    expectedSetDigest: header.expected_set_digest,
    decisions: decisionRows.map(rowToDecision),
    conflictGroupResolutions: groupRows.map(rowToGroup),
    ledgerDigest: header.ledger_digest,
    storedVerificationProof: header.stored_verification_proof,
    createdAt: header.created_at,
  };
}

export function getDecisionLedgerForRevision(
  revisionId: number,
): CanonicalLedgerRecord | null {
  runMigrations();
  const db = getDb();
  const header = db
    .prepare(
      `SELECT * FROM decision_ledgers
        WHERE revision_id = ? ORDER BY ledger_version DESC, id DESC LIMIT 1`,
    )
    .get(revisionId) as LedgerHeaderRow | undefined;
  if (!header) return null;
  return headerToRecord(db, header);
}

export function listDecisionLedgers(revisionId: number): CanonicalLedgerRecord[] {
  runMigrations();
  const db = getDb();
  const headers = db
    .prepare(
      `SELECT * FROM decision_ledgers WHERE revision_id = ? ORDER BY ledger_version ASC, id ASC`,
    )
    .all(revisionId) as LedgerHeaderRow[];
  return headers.map((header) => headerToRecord(db, header));
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function consequentialValueAtPath(blueprint: Record<string, unknown>, path: string): unknown {
  const spec = plainRecord(blueprint.spec) ? blueprint.spec : {};
  const app = plainRecord(spec.app) ? spec.app : {};
  if (path === "spec.app.currency") return app.currency;
  if (path === "spec.app.timezone") return app.timezone;
  if (path === "spec.app.theme") return app.theme;

  if (path.startsWith("spec.rules.")) {
    const ruleKey = path.slice("spec.rules.".length);
    const rules = Array.isArray(spec.rules) ? spec.rules : [];
    return rules.find((rule): rule is Record<string, unknown> => plainRecord(rule) && rule.key === ruleKey);
  }

  if (path === "spec.dashboards" || path.startsWith("spec.dashboards.")) {
    const rest = path === "spec.dashboards" ? "" : path.slice("spec.dashboards.".length);
    const [dashboardKey, maybeCards, cardKey] = rest.split(".");
    const dashboards = Array.isArray(spec.dashboards) ? spec.dashboards : [];
    const dashboard = dashboards.find(
      (entry): entry is Record<string, unknown> => plainRecord(entry) && entry.key === dashboardKey,
    );
    if (!dashboard) return undefined;
    if (rest === "") return dashboard;
    if (maybeCards === "cards" && cardKey) {
      const cards = Array.isArray(dashboard.cards) ? dashboard.cards : [];
      return cards.find(
        (card): card is Record<string, unknown> => plainRecord(card) && card.key === cardKey,
      );
    }
    return dashboard;
  }

  if (path.startsWith("setupForm.questions.")) {
    const questionKey = path.slice("setupForm.questions.".length);
    const setupForm = plainRecord(blueprint.setupForm) ? blueprint.setupForm : {};
    const sections = Array.isArray(setupForm.sections) ? setupForm.sections : [];
    for (const section of sections) {
      if (!plainRecord(section) || !Array.isArray(section.questions)) continue;
      const question = section.questions.find(
        (entry): entry is Record<string, unknown> => plainRecord(entry) && entry.key === questionKey,
      );
      if (question) return question;
    }
    return undefined;
  }

  if (path.startsWith("spec.entities.")) {
    const match = /^spec\.entities\.([^.]+)\.(.+)$/.exec(path);
    if (!match) return undefined;
    const [, entityKey, rest] = match;
    const entities = Array.isArray(spec.entities) ? spec.entities : [];
    const entity = entities.find(
      (entry): entry is Record<string, unknown> => plainRecord(entry) && entry.key === entityKey,
    );
    if (!entity) return undefined;

    if (rest === "workflow") return entity.workflow;
    if (rest === "workflow.initial") {
      const workflow = plainRecord(entity.workflow) ? entity.workflow : null;
      return workflow?.initial;
    }
    if (rest === "workflow.transitions") {
      const workflow = plainRecord(entity.workflow) ? entity.workflow : null;
      return workflow?.transitions;
    }

    const fieldsMatch = /^fields\.([^.]+)\.([^.]+)$/.exec(rest);
    if (fieldsMatch) {
      const [, fieldKey, property] = fieldsMatch;
      const fields = Array.isArray(entity.fields) ? entity.fields : [];
      const field = fields.find(
        (entry): entry is Record<string, unknown> => plainRecord(entry) && entry.key === fieldKey,
      );
      if (!field) return undefined;
      if (property === "required") return Boolean(field.required);
      if (property === "options") return Array.isArray(field.options) ? field.options : [];
      if (property === "relation") return field.relation ?? null;
      return undefined;
    }

    const viewsMatch = /^views\.([^.]+)\.filters$/.exec(rest);
    if (viewsMatch) {
      const [, viewKey] = viewsMatch;
      const views = Array.isArray(entity.views) ? entity.views : [];
      const view = views.find(
        (entry): entry is Record<string, unknown> => plainRecord(entry) && entry.key === viewKey,
      );
      return view ? (Array.isArray(view.filters) ? view.filters : []) : undefined;
    }
  }
  return undefined;
}

function flattenRevisionBlueprint(blueprint: Record<string, unknown>): Record<string, unknown> {
  const paths = consequentialPaths(blueprint as unknown as AppBlueprint);
  const flattened: Record<string, unknown> = {};
  for (const path of paths) {
    const value = consequentialValueAtPath(blueprint, path);
    if (value !== undefined) flattened[path] = value;
  }
  return flattened;
}

/**
 * PD-02/M1 canonical normalized decision inputs derived from persisted brief
 * revision content and the organization's project profile. The ledger is bound
 * to this derivation; callers cannot substitute unrelated normalized inputs.
 */
function normalizeRevisionDecisionContent(
  organizationId: number,
  content: {
    businessDescription: string;
    visualDirection: string;
    blueprint: unknown;
  },
): NormalizedDecisionInputs {
  const db = getDb();
  const project = db
    .prepare(
      "SELECT business_profile_json FROM customization_projects WHERE organization_id = ? ORDER BY id ASC LIMIT 1",
    )
    .get(organizationId) as { business_profile_json: string } | undefined;
  const organization = db
    .prepare("SELECT name FROM organizations WHERE id = ?")
    .get(organizationId) as { name: string } | undefined;

  let profileRaw: Record<string, unknown> = {};
  if (project) {
    try {
      const parsed = JSON.parse(project.business_profile_json) as unknown;
      if (plainRecord(parsed)) profileRaw = parsed;
    } catch {
      profileRaw = {};
    }
  }
  let blueprintRaw: Record<string, unknown>;
  if (typeof content.blueprint === "string") {
    try {
      const parsed = JSON.parse(content.blueprint) as unknown;
      if (!plainRecord(parsed)) throw new Error("blueprint is not an object");
      blueprintRaw = parsed;
    } catch (error) {
      throw new Error(
        `R005_SCHEMA_UNSUPPORTED: revision blueprint is invalid: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  } else if (plainRecord(content.blueprint)) {
    blueprintRaw = content.blueprint;
  } else {
    throw new Error("R005_SCHEMA_UNSUPPORTED: revision blueprint is invalid");
  }

  const blueprint = flattenRevisionBlueprint(blueprintRaw);
  return normalizeDecisionInputs({
    businessDescription: content.businessDescription ?? "",
    visualDirection: content.visualDirection ?? "",
    profile: {
      businessName:
        typeof profileRaw.businessName === "string"
          ? profileRaw.businessName
          : (organization?.name ?? ""),
      businessType:
        typeof profileRaw.businessType === "string" ? profileRaw.businessType : "services",
      tagline: typeof profileRaw.tagline === "string" ? profileRaw.tagline : "",
    },
    blueprint,
  });
}

export function deriveNormalizedDecisionInputsFromRevision(
  revisionId: number,
): NormalizedDecisionInputs {
  runMigrations();
  const db = getDb();
  const revision = db
    .prepare(
      `SELECT organization_id, business_description, visual_direction, blueprint_json
         FROM customization_brief_revisions WHERE id = ?`,
    )
    .get(revisionId) as
    | {
        organization_id: number;
        business_description: string;
        visual_direction: string;
        blueprint_json: string;
      }
    | undefined;
  if (!revision) throw new Error(`unknown brief revision ${revisionId}`);
  return normalizeRevisionDecisionContent(revision.organization_id, {
    businessDescription: revision.business_description ?? "",
    visualDirection: revision.visual_direction ?? "",
    blueprint: revision.blueprint_json,
  });
}

/** Derive canonical inputs for a not-yet-saved revision input (pre-commit use). */
export function deriveNormalizedDecisionInputsForRevisionInput(
  organizationId: number,
  revision: {
    businessDescription?: string;
    visualDirection?: string;
    blueprint: unknown;
  },
): NormalizedDecisionInputs {
  runMigrations();
  return normalizeRevisionDecisionContent(organizationId, {
    businessDescription: revision.businessDescription ?? "",
    visualDirection: revision.visualDirection ?? "",
    blueprint: revision.blueprint,
  });
}

/** Insert one append-only canonical ledger version inside an immediate tx. */
export function saveDecisionLedger(
  input: SaveDecisionLedgerInput,
  options: SaveDecisionLedgerOptions = {},
): CanonicalLedgerRecord {
  runMigrations();
  const db = getDb();
  return withImmediateTransaction(db, () => {
    const org = db
      .prepare("SELECT id FROM organizations WHERE id = ?")
      .get(input.organizationId) as { id: number } | undefined;
    if (!org) throw new Error(`unknown organization id ${input.organizationId}`);
    const revision = db
      .prepare("SELECT id, organization_id FROM customization_brief_revisions WHERE id = ?")
      .get(input.revisionId) as { id: number; organization_id: number } | undefined;
    if (!revision) throw new Error(`unknown brief revision ${input.revisionId}`);
    if (revision.organization_id !== input.organizationId) {
      throw new Error("R005_LEDGER_INTEGRITY: revision belongs to a different organization");
    }
    if (!input.inputManifest || typeof input.inputManifest !== "object") {
      throw new Error("R005_SCHEMA_UNSUPPORTED: inputManifest required");
    }
    if (typeof input.inputManifest.digest !== "string" || input.inputManifest.digest.length === 0) {
      throw new Error("R005_SCHEMA_UNSUPPORTED: inputManifest.digest required");
    }
    if (typeof input.inputManifest.discoveryInputProjectionDigest !== "string") {
      throw new Error("R005_SCHEMA_UNSUPPORTED: inputManifest.discoveryInputProjectionDigest required");
    }
    const versions = versionsRecord();
    assertSupportedM1Versions(versions);
    const normalizedInputs = deriveNormalizedDecisionInputsFromRevision(input.revisionId);
    if (input.normalizedInputs !== undefined && input.normalizedInputs !== null) {
      const supplied = normalizeDecisionInputs(input.normalizedInputs);
      if (digestCanonicalJson(supplied) !== digestCanonicalJson(normalizedInputs)) {
        throw new Error(
          "R005_LEDGER_INTEGRITY: normalizedInputs do not match the persisted brief revision content",
        );
      }
    }
    const policy = policyFromManifest(input);
    const expectedManifestDigest = canonicalInputManifestDigest(
      input.inputManifest,
      normalizedInputs,
    );
    if (
      typeof input.inputManifest.digest !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(input.inputManifest.digest) ||
      input.inputManifest.digest !== expectedManifestDigest
    ) {
      throw new Error(
        "R005_LEDGER_INTEGRITY: inputManifest.digest does not match canonical frozen input manifest",
      );
    }
    const discoveryProjection = computeDiscoveryInputProjection(normalizedInputs, policy);
    if (input.inputManifest.discoveryInputProjectionDigest !== discoveryProjection.digest) {
      throw new Error(
        "R005_LEDGER_INTEGRITY: inputManifest.discoveryInputProjectionDigest does not match recomputed projection",
      );
    }
    const discoveryArtifact = validateDiscoveryArtifact(input.discoveryArtifact);
    if (
      discoveryArtifact &&
      discoveryArtifact.inputProjectionDigest !== undefined &&
      discoveryArtifact.inputProjectionDigest !== discoveryProjection.digest
    ) {
      throw new Error(
        "R005_DISCOVERY_STALE: discovery artifact binding does not match current discovery input projection",
      );
    }
    const pinnedDecisionIds =
      discoveryArtifact?.decisionIds ?? input.pinnedDecisionIds ?? [];
    const expectedSet = deriveExpectedDecisionSet({ normalized: normalizedInputs, pinnedDecisionIds });
    const decisions = validateAndCanonicalizeDecisions(input.decisions);
    const conflictGroupResolutions = validateConflictGroups(
      input.conflictGroupResolutions ?? [],
    );
    const evidence = input.customerStatedEvidence ?? {};
    if (typeof evidence !== "object" || Array.isArray(evidence)) {
      throw new Error("R005_SCHEMA_UNSUPPORTED: customerStatedEvidence must be an object");
    }
    const normalizedInputsDigest = digestCanonicalJson(normalizedInputs);
    const logicalLedger = {
      versions,
      policyManifest: R006_POLICY_MANIFEST_VERSIONS,
      inputManifest: input.inputManifest,
      normalizedInputs,
      discoveryArtifact,
      expectedSet,
      decisions,
      conflictGroupResolutions,
      customerStatedEvidence: evidence,
    };
    const ledgerDigest = digestCanonicalJson(logicalLedger);

    const versionRow = db
      .prepare(
        "SELECT COALESCE(MAX(ledger_version), 0) AS version FROM decision_ledgers WHERE revision_id = ?",
      )
      .get(input.revisionId) as { version: number };
    const ledgerVersion = versionRow.version + 1;
    const inserted = db
      .prepare(
        `INSERT INTO decision_ledgers
          (organization_id, revision_id, ledger_version, presence, schema_version, contract_version,
           normalization_version, derivation_rule_set_version, projection_version, equivalence_policy_version,
           versions_json, policy_manifest_json, input_manifest_json, input_manifest_digest,
           normalized_inputs_json, normalized_inputs_digest, discovery_input_projection_digest,
           discovery_artifact_json, customer_stated_evidence_json, expected_set_json, expected_set_digest,
           ledger_digest, stored_verification_proof)
         VALUES (?, ?, ?, 'recorded', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         RETURNING id`,
      )
      .get(
        input.organizationId,
        input.revisionId,
        ledgerVersion,
        versions.schema,
        versions.contract,
        versions.normalization,
        versions.derivationRuleSet,
        versions.projection,
        versions.equivalencePolicyVersion,
        JSON.stringify(versions),
        JSON.stringify(R006_POLICY_MANIFEST_VERSIONS),
        JSON.stringify(input.inputManifest),
        input.inputManifest.digest,
        JSON.stringify(normalizedInputs),
        normalizedInputsDigest,
        discoveryProjection.digest,
        discoveryArtifact ? JSON.stringify(discoveryArtifact) : null,
        JSON.stringify(evidence),
        JSON.stringify(expectedSet),
        expectedSet.expectedSetDigest,
        ledgerDigest,
      ) as { id: number };

    options.onBeforeDecisionRows?.();
    const insertDecision = db.prepare(
      `INSERT INTO decision_ledger_decisions
        (ledger_id, decision_id, path, origin, assumption_class, conflict_group, evidence_ref,
         stored_blocking_flag, resolution_json, informational)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const decision of decisions) {
      insertDecision.run(
        inserted.id,
        decision.decisionId,
        decision.path,
        decision.origin,
        decision.assumptionClass,
        decision.conflictGroup ?? null,
        decision.evidenceRef ?? null,
        decision.storedBlockingFlag ? 1 : 0,
        decision.resolution ? JSON.stringify(decision.resolution) : null,
        decision.informational ? 1 : 0,
      );
    }
    const insertGroup = db.prepare(
      `INSERT INTO decision_ledger_conflict_groups
        (ledger_id, group_id, member_content_digests_json, group_resolution_digest, selected)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const group of conflictGroupResolutions) {
      insertGroup.run(
        inserted.id,
        group.groupId,
        JSON.stringify(group.memberContentDigests),
        group.groupResolutionDigest,
        group.selected,
      );
    }
    options.onBeforeCommit?.();
    const header = db
      .prepare("SELECT * FROM decision_ledgers WHERE id = ?")
      .get(inserted.id) as LedgerHeaderRow;
    return headerToRecord(db, header);
  });
}

export interface RevisionDecisionStateInspection {
  revisionId: number;
  organizationId: number | null;
  presence: "recorded" | "absent";
  source: "canonical" | "legacy" | "none" | "legacy_missing_provenance";
  state: "recorded_unverified" | "legacy_unverified" | "unrecorded";
  explicitEmpty: boolean | null;
  decisionRowCount: number;
  ledgerVersion?: number;
  ledgerDigest?: string;
  expectedSetDigest?: string;
  legacyHasProvenanceColumn?: boolean;
}

/**
 * Authoritative presence inspection. Distinguishes:
 * - canonical recorded ledger (including explicit zero-decision ledger)
 * - missing provenance / unrecorded revision
 * - legacy stored provenance/spec_decisions (read-only evidence, unverified)
 */
export function inspectRevisionDecisionState(
  revisionId: number,
): RevisionDecisionStateInspection {
  runMigrations();
  const db = getDb();
  const ledger = getDecisionLedgerForRevision(revisionId);
  if (ledger) {
    return {
      revisionId,
      organizationId: ledger.organizationId,
      presence: "recorded",
      source: "canonical",
      state: "recorded_unverified",
      explicitEmpty: ledger.decisions.length === 0,
      decisionRowCount: ledger.decisions.length,
      ledgerVersion: ledger.ledgerVersion,
      ledgerDigest: ledger.ledgerDigest,
      expectedSetDigest: ledger.expectedSetDigest,
    };
  }
  const revision = db
    .prepare(
      "SELECT organization_id, provenance_json, contract_version FROM customization_brief_revisions WHERE id = ?",
    )
    .get(revisionId) as
    | { organization_id: number; provenance_json: string | null; contract_version: number | null }
    | undefined;
  if (!revision) {
    return {
      revisionId,
      organizationId: null,
      presence: "absent",
      source: "none",
      state: "unrecorded",
      explicitEmpty: null,
      decisionRowCount: 0,
    };
  }
  const count = db
    .prepare("SELECT COUNT(*) AS n FROM spec_decisions WHERE revision_id = ?")
    .get(revisionId) as { n: number };
  if (revision.provenance_json === null || revision.provenance_json === undefined) {
    return {
      revisionId,
      organizationId: revision.organization_id,
      presence: "absent",
      source: "legacy_missing_provenance",
      state: "unrecorded",
      explicitEmpty: null,
      decisionRowCount: count.n,
      legacyHasProvenanceColumn: false,
    };
  }
  return {
    revisionId,
    organizationId: revision.organization_id,
    presence: "recorded",
    source: "legacy",
    state: "legacy_unverified",
    explicitEmpty: count.n === 0,
    decisionRowCount: count.n,
    legacyHasProvenanceColumn: true,
  };
}

export interface BuildDecisionDocumentExtras {
  checkpoint?: unknown;
  authorization?: DecisionStateDocument["authorization"];
  evaluationTime?: string;
  organizationId?: string;
  /** Revision-derived canonical inputs; defaults to ledger-stored normalized inputs. */
  normalizedInputs?: NormalizedDecisionInputs;
}

/**
 * Adapt a canonical ledger to the R-005 state document consumed by the
 * verifier. The single canonical representation is synthesized into the
 * snapshot shape without creating a second mutable source of truth.
 */
export function buildDecisionStateDocumentFromLedger(
  ledger: CanonicalLedgerRecord,
  extras: BuildDecisionDocumentExtras = {},
): DecisionStateDocument {
  const decisionsDoc = ledger.decisions.map((decision) => ({
    decisionId: decision.decisionId,
    path: decision.path,
    origin: decision.origin,
    assumptionClass: decision.assumptionClass,
    conflictGroup: decision.conflictGroup ?? null,
    evidenceRef: decision.evidenceRef ?? null,
    storedBlockingFlag: decision.storedBlockingFlag,
    resolution: decision.resolution,
    ...(decision.informational ? { informational: true } : {}),
  }));
  const groupsDoc = ledger.conflictGroupResolutions.map((group) => ({
    groupId: group.groupId,
    memberContentDigests: group.memberContentDigests,
    groupResolutionDigest: group.groupResolutionDigest,
    selected: group.selected,
  }));
  const storedBlockerCount = decisionsDoc.filter((d) => d.storedBlockingFlag).length;
  const discoveryArtifact = ledger.discoveryArtifact;
  return {
    fixtureVersion: "canonical-ledger-1",
    synthetic: false,
    organizationId: extras.organizationId ?? String(ledger.organizationId),
    evaluationTime: extras.evaluationTime ?? new Date().toISOString(),
    versions: {
      contract: ledger.versions.contract,
      schema: ledger.versions.schema,
      canonicalization: ledger.versions.canonicalization,
      normalization: ledger.versions.normalization,
      derivationRuleSet: ledger.versions.derivationRuleSet,
      projection: ledger.versions.projection,
      equivalencePolicyVersion: ledger.versions.equivalencePolicyVersion,
    },
    inputs: {
      normalized: (extras.normalizedInputs ?? ledger.normalizedInputs) as unknown as Record<
        string,
        unknown
      >,
    },
    inputManifest: {
      ...ledger.inputManifest,
      digest: ledger.inputManifestDigest,
      discoveryInputProjectionDigest: ledger.discoveryInputProjectionDigest,
    },
    admission: { checkpoint: extras.checkpoint ?? null },
    pinnedDiscovery: discoveryArtifact
      ? {
          artifactPresent: true,
          artifactDigest: discoveryArtifact.artifactDigest,
          artifactSchemaVersion: discoveryArtifact.artifactSchemaVersion,
          inputProjectionDigest:
            discoveryArtifact.inputProjectionDigest ?? ledger.discoveryInputProjectionDigest,
          decisionIds: discoveryArtifact.decisionIds,
        }
      : {
          artifactPresent: false,
          artifactDigest: null,
          artifactSchemaVersion: null,
          inputProjectionDigest: ledger.discoveryInputProjectionDigest,
          decisionIds: [],
        },
    ledger: {
      presence: "recorded",
      schemaVersion: ledger.versions.schema,
      contractVersion: ledger.versions.contract,
      normalizationVersion: ledger.versions.normalization,
      derivationRuleSetVersion: ledger.versions.derivationRuleSet,
      expectedSetDigest: ledger.expectedSetDigest,
      storedVerificationProof: ledger.storedVerificationProof,
      decisions: decisionsDoc,
      conflictGroupResolutions: groupsDoc,
      snapshot: {
        schemaVersion: ledger.versions.schema,
        decisionCount: decisionsDoc.length,
        blockingCount: storedBlockerCount,
        expectedSetDigest: ledger.expectedSetDigest,
        decisions: JSON.parse(JSON.stringify(decisionsDoc)) as unknown[],
        conflictGroupResolutions: JSON.parse(JSON.stringify(groupsDoc)) as unknown[],
      },
    },
    authorization: extras.authorization ?? {
      scopeOrganizationId: extras.organizationId ?? String(ledger.organizationId),
      principals: {},
      events: [],
    },
    customerStatedEvidence: ledger.customerStatedEvidence,
  };
}

export function evaluateCanonicalLedger(
  ledger: CanonicalLedgerRecord,
  extras: BuildDecisionDocumentExtras = {},
): VerificationResult {
  return verifyDecisionState(buildDecisionStateDocumentFromLedger(ledger, extras), {
    mode: "production",
  });
}

export function evaluateRevisionDecisionState(
  revisionId: number,
  extras: BuildDecisionDocumentExtras = {},
): {
  inspection: RevisionDecisionStateInspection;
  verification: VerificationResult | null;
} {
  const inspection = inspectRevisionDecisionState(revisionId);
  if (inspection.source === "canonical") {
    const ledger = getDecisionLedgerForRevision(revisionId)!;
    return { inspection, verification: evaluateCanonicalLedger(ledger, extras) };
  }
  return { inspection, verification: null };
}

export interface SaveBriefRevisionWithLedgerHooks {
  onAfterRevisionInsert?: () => void;
  onBeforeLedgerRows?: () => void;
  onBeforeCommit?: () => void;
}

export interface SaveBriefRevisionWithLedgerInput {
  revision: SaveBriefRevisionInput;
  ledger: Omit<SaveDecisionLedgerInput, "organizationId" | "revisionId" | "normalizedInputs"> & {
    normalizedInputs?: unknown;
  };
  hooks?: SaveBriefRevisionWithLedgerHooks;
}

/**
 * Commit a brief revision and its canonical decision ledger atomically in one
 * BEGIN IMMEDIATE transaction. Any failure rolls back both, so the latest
 * revision can never exist without its ledger evidence.
 */
export function saveBriefRevisionWithDecisionLedger(
  input: SaveBriefRevisionWithLedgerInput,
): { revision: ReturnType<typeof saveBriefRevision>; ledger: CanonicalLedgerRecord } {
  runMigrations();
  const db = getDb();
  return withImmediateTransaction(db, () => {
    const revision = saveBriefRevision(input.revision);
    input.hooks?.onAfterRevisionInsert?.();
    const normalizedInputs = deriveNormalizedDecisionInputsFromRevision(revision.id);
    const manifestWithoutDigest: Record<string, unknown> = {
      ...input.ledger.inputManifest,
    };
    delete manifestWithoutDigest.digest;
    const resolvedManifest = {
      ...manifestWithoutDigest,
      digest: canonicalInputManifestDigest(manifestWithoutDigest, normalizedInputs),
    } as SaveDecisionLedgerInput["inputManifest"];
    const ledger = saveDecisionLedger(
      {
        ...input.ledger,
        organizationId: revision.organizationId,
        revisionId: revision.id,
        inputManifest: resolvedManifest,
        normalizedInputs,
      },
      {
        onBeforeDecisionRows: input.hooks?.onBeforeLedgerRows,
        onBeforeCommit: input.hooks?.onBeforeCommit,
      },
    );
    return { revision, ledger };
  });
}

export interface SaveCarriedForwardRevisionInput {
  organizationId: number;
  fromRevisionId: number;
  revision: SaveBriefRevisionInput;
  /** Normalized inputs for the new revision (recomputed by caller/pipeline). */
  normalizedInputs: unknown;
  discoveryArtifact?: CanonicalDiscoveryArtifactInput | null;
  inputManifest?: SaveDecisionLedgerInput["inputManifest"];
  hooks?: SaveBriefRevisionWithLedgerHooks;
}

/**
 * PERSIST-2/3 atomic carry-forward into a new brief revision. Recomputes E and
 * dependency projections; never copies rows by path alone and never carries
 * authorization events. New revision+ledger commit together or neither does.
 * Legacy revisions without a canonical ledger are refused (never upgraded).
 */
export function saveCarriedForwardRevisionWithLedger(
  input: SaveCarriedForwardRevisionInput,
): {
  revision: ReturnType<typeof saveBriefRevision>;
  ledger: CanonicalLedgerRecord;
  carriedForward: ReturnType<typeof recomputeCarriedForwardDecisions>;
} {
  runMigrations();
  const db = getDb();
  return withImmediateTransaction(db, () => {
    const previous = getDecisionLedgerForRevision(input.fromRevisionId);
    if (!previous) {
      throw new Error(
        "R005_STATE_UNRECORDED: cannot carry forward from a revision without a canonical ledger",
      );
    }
    if (previous.organizationId !== input.organizationId) {
      throw new Error("R005_LEDGER_INTEGRITY: previous revision belongs to another organization");
    }
    const revision = saveBriefRevision(input.revision);
    input.hooks?.onAfterRevisionInsert?.();
    const normalized = deriveNormalizedDecisionInputsFromRevision(revision.id);
    if (input.normalizedInputs !== undefined && input.normalizedInputs !== null) {
      const supplied = normalizeDecisionInputs(input.normalizedInputs);
      if (digestCanonicalJson(supplied) !== digestCanonicalJson(normalized)) {
        throw new Error(
          "R005_LEDGER_INTEGRITY: normalizedInputs do not match the persisted brief revision content",
        );
      }
    }
    const pinnedIds = input.discoveryArtifact?.decisionIds ??
      previous.discoveryArtifact?.decisionIds ?? [];
    const expected = deriveExpectedDecisionSet({ normalized, pinnedDecisionIds: pinnedIds });
    const previousDecisions = previous.decisions.map((decision) => ({
      decisionId: decision.decisionId,
      path: decision.path,
      origin: decision.origin,
      assumptionClass: decision.assumptionClass,
      conflictGroup: decision.conflictGroup ?? null,
      evidenceRef: decision.evidenceRef ?? null,
      storedBlockingFlag: decision.storedBlockingFlag,
      resolution: decision.resolution,
      informational: decision.informational,
    })) as CarryForwardDecisionInput[];
    const conflictGroupFor = new Map(
      previous.decisions.map((d) => [d.decisionId, d.conflictGroup ?? null]),
    );
    const carriedForward = recomputeCarriedForwardDecisions({
      previousDecisions,
      expected,
      projectionDigestFor: (derived) =>
        computeDecisionDependencyProjection({
          decisionId: derived.decisionId,
          path: derived.path,
          decisionClass: derived.assumptionClass,
          conflictGroup: conflictGroupFor.get(derived.decisionId) ?? null,
          normalized,
        }).digest,
    });
    const preserved = new Set(carriedForward.preservedDecisionIds);
    const carriedGroups = previous.conflictGroupResolutions.filter((group) => {
      const members = previous.decisions.filter(
        (d) => d.conflictGroup === group.groupId,
      );
      return (
        members.length > 0 &&
        members.every((m) => preserved.has(m.decisionId)) &&
        group.memberContentDigests.length === members.length
      );
    });
    const policy = PD02_DEFAULT_POLICY;
    const discoveryProjection = computeDiscoveryInputProjection(normalized, policy);
    const discoveryArtifact = validateDiscoveryArtifact(input.discoveryArtifact ?? null);
    const manifestBase = {
      discoveryInputProjectionDigest: discoveryProjection.digest,
      excludedFieldPolicy: {
        policyVersion: policy.policyVersion,
        excludedFields: [...policy.excludedFields],
      },
    };
    const manifest = input.inputManifest ?? {
      ...manifestBase,
      digest: canonicalInputManifestDigest(manifestBase, normalized),
    };
    const ledger = saveDecisionLedger(
      {
        organizationId: input.organizationId,
        revisionId: revision.id,
        inputManifest: manifest,
        normalizedInputs: normalized,
        discoveryArtifact,
        decisions: carriedForward.decisions.map((decision) => ({
          decisionId: decision.decisionId,
          path: decision.path,
          origin: decision.origin,
          assumptionClass: decision.assumptionClass,
          conflictGroup: decision.conflictGroup ?? null,
          evidenceRef: decision.evidenceRef ?? null,
          storedBlockingFlag: Boolean(decision.storedBlockingFlag),
          resolution: decision.resolution,
          ...(decision.informational ? { informational: true } : {}),
        })),
        conflictGroupResolutions: carriedGroups,
        customerStatedEvidence:
          discoveryArtifact && previous.discoveryArtifact &&
          discoveryArtifact.artifactDigest === previous.discoveryArtifact.artifactDigest
            ? previous.customerStatedEvidence
            : {},
      },
      {
        onBeforeDecisionRows: input.hooks?.onBeforeLedgerRows,
        onBeforeCommit: input.hooks?.onBeforeCommit,
      },
    );
    return { revision, ledger, carriedForward };
  });
}
