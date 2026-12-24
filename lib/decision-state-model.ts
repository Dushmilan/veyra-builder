import {
  DECISION_STATE_VERSIONS,
  EQUIVALENCE_POLICY_VERSION,
  assertSupportedDecisionStateVersions,
  canonicalJson,
  digestCanonicalJson,
  normalizeNfcText,
  sha256HexUtf8,
  type DecisionStateVersions,
} from "./decision-state-primitives";

/**
 * R-006 M1: versioned identity, discovery-input projection, expected-set
 * derivation, dependency projections, and fail-closed equivalence.
 *
 * Pure deterministic functions only. No database, gate, or mutation path may
 * treat their output as authorization or as verified state; verification is a
 * separate recomputation in `decision-state-verifier.ts`.
 */

export const R005_REASON_INPUT_CHANGED = "R005_INPUT_CHANGED" as const;
export const R005_REASON_SCHEMA_UNSUPPORTED = "R005_SCHEMA_UNSUPPORTED" as const;
export const R005_REASON_STATE_UNRECORDED = "R005_STATE_UNRECORDED" as const;
export const R005_REASON_DISCOVERY_INVALID = "R005_DISCOVERY_INVALID" as const;
export const R005_REASON_LEDGER_INTEGRITY = "R005_LEDGER_INTEGRITY" as const;
export const R005_REASON_LEDGER_INCOMPLETE = "R005_LEDGER_INCOMPLETE" as const;
export const R005_REASON_SET_INCONSISTENT = "R005_SET_INCONSISTENT" as const;
export const R005_REASON_DISCOVERY_STALE = "R005_DISCOVERY_STALE" as const;
export const R005_REASON_DEPENDENCY_STALE = "R005_DEPENDENCY_STALE" as const;
export const R005_REASON_AUTHORIZATION_INVALID = "R005_AUTHORIZATION_INVALID" as const;
export const R005_REASON_AUTHORIZATION_REQUIRED = "R005_AUTHORIZATION_REQUIRED" as const;

export const R005_REASON_ORDER = [
  R005_REASON_INPUT_CHANGED,
  R005_REASON_SCHEMA_UNSUPPORTED,
  R005_REASON_STATE_UNRECORDED,
  R005_REASON_DISCOVERY_INVALID,
  R005_REASON_LEDGER_INTEGRITY,
  R005_REASON_LEDGER_INCOMPLETE,
  R005_REASON_SET_INCONSISTENT,
  R005_REASON_DISCOVERY_STALE,
  R005_REASON_DEPENDENCY_STALE,
  R005_REASON_AUTHORIZATION_INVALID,
  R005_REASON_AUTHORIZATION_REQUIRED,
] as const;

export type R005ReasonClass = (typeof R005_REASON_ORDER)[number];

export interface DiscoveryClassificationPolicy {
  policyVersion: string;
  catalogId?: string;
  allowlist?: readonly string[];
  excludedFields: readonly string[];
}

/** Frozen PD-02 v1.0.0 catalog: narrow allowlist, no explicit exclusions. */
export const PD02_DISCOVERY_ALLOWLIST = Object.freeze([
  "description",
  "visualDirection",
  "profile.businessName",
  "profile.businessType",
  "profile.tagline",
] as const);

export const PD02_DISCOVERY_CATALOG = Object.freeze({
  catalogId: "R006-PD02-DISCOVERY-ALLOWLIST-v1",
  catalogVersion: "1.0.0",
  classificationMode: "explicit_allowlist_fail_closed",
  allowlist: PD02_DISCOVERY_ALLOWLIST,
  explicitExclusions: Object.freeze([] as string[]),
});

export const PD02_DEFAULT_POLICY: DiscoveryClassificationPolicy = Object.freeze({
  policyVersion: PD02_DISCOVERY_CATALOG.catalogVersion,
  catalogId: PD02_DISCOVERY_CATALOG.catalogId,
  allowlist: PD02_DISCOVERY_ALLOWLIST,
  excludedFields: PD02_DISCOVERY_CATALOG.explicitExclusions,
});

export interface RuleRegistryRule {
  ruleId: string;
  ruleVersion: string;
  phase: string;
  purpose: string;
}

/**
 * Frozen PD-03 rule registry v1.0.0. The registry is code-defined,
 * deterministic, content-addressed, and version-pinned in manifests.
 */
export const R006_RULE_REGISTRY_BASE = Object.freeze({
  registryId: "R006-PD03-RULE-REGISTRY",
  registryVersion: "1.0.0",
  policyId: "PD-03",
  policyVersion: "1.0.0",
  genericDslInVersion1: false,
  rules: Object.freeze([
    {
      ruleId: "RULE-CONSEQUENTIAL-PATHS",
      ruleVersion: "1.0.0",
      phase: "derivation",
      purpose: "Derive expected consequential paths; derivation runs on normalized inputs.",
    },
    {
      ruleId: "RULE-ASSUMPTION-CLASS-BY-PATH",
      ruleVersion: "1.0.0",
      phase: "classification",
      purpose: "Map consequential paths to assumption classes.",
    },
    {
      ruleId: "RULE-ORIGIN-BLOCKING",
      ruleVersion: "1.0.0",
      phase: "classification",
      purpose: "Define blocking-required origins and evidence validity conditions.",
    },
    {
      ruleId: "RULE-PLATFORM-DEFAULT-ALLOWED-PATHS",
      ruleVersion: "1.0.0",
      phase: "classification",
      purpose: "Allow platform_default as non-blocking only for listed non-semantic defaults.",
    },
    {
      ruleId: "RULE-NORMALIZE-PROVENANCE",
      ruleVersion: "1.0.0",
      phase: "normalization",
      purpose: "Normalize expected provenance and originate blocking decisions; carry-forward recomputes.",
    },
    {
      ruleId: "RULE-VALIDATE-PROVENANCE-INPUT",
      ruleVersion: "1.0.0",
      phase: "normalization",
      purpose: "Validate origin, evidence, and question shape for resolution inputs.",
    },
    {
      ruleId: "RULE-DISCOVERY-OUTPUT-CONTRACT",
      ruleVersion: "1.0.0",
      phase: "derivation_contract",
      purpose: "Declare discovery output contract and required paths; never own exclusion boundaries.",
    },
    {
      ruleId: "RULE-SEMANTIC-FINGERPRINT",
      ruleVersion: "1.0.0",
      phase: "digest",
      purpose: "Stable deterministic fingerprint using R-005 canonical representation and digests.",
    },
    {
      ruleId: "RULE-COMPILER-PATH-REMAP",
      ruleVersion: "1.0.0",
      phase: "projection_input_only",
      purpose: "Within-compile path map; input-only, never rename/move equivalence.",
    },
  ] as RuleRegistryRule[]),
  conflictGroups: Object.freeze([] as Array<Record<string, unknown>>),
});

export interface RuleRegistry {
  registryId: string;
  registryVersion: string;
  policyId: string;
  policyVersion: string;
  genericDslInVersion1: boolean;
  rules: RuleRegistryRule[];
  conflictGroups: Array<Record<string, unknown>>;
  registryDigest: string;
}

export function buildRuleRegistry(base: {
  registryId: string;
  registryVersion: string;
  policyId: string;
  policyVersion: string;
  genericDslInVersion1: boolean;
  rules: RuleRegistryRule[];
  conflictGroups: Array<Record<string, unknown>>;
}): RuleRegistry {
  const digest = digestCanonicalJson({
    registryId: base.registryId,
    registryVersion: base.registryVersion,
    rules: base.rules,
    conflictGroups: base.conflictGroups,
  });
  return Object.freeze({ ...base, registryDigest: digest });
}

export const R006_RULE_REGISTRY: RuleRegistry = buildRuleRegistry(
  R006_RULE_REGISTRY_BASE as unknown as Parameters<typeof buildRuleRegistry>[0],
);

export function assertSupportedRuleRegistryVersion(version: unknown): string {
  if (version !== R006_RULE_REGISTRY.registryVersion) {
    throw new Error(
      `${R005_REASON_SCHEMA_UNSUPPORTED}: unsupported rule registry version ${JSON.stringify(version)}`,
    );
  }
  return R006_RULE_REGISTRY.registryVersion;
}

export const PD04_EQUIVALENCE_POLICY = Object.freeze({
  policyId: "PD-04",
  policyVersion: EQUIVALENCE_POLICY_VERSION,
  semanticEquivalenceMappingsProvided: false,
  mappings: Object.freeze([] as string[]),
});

/**
 * Frozen policy-version manifest pin. Digests here are content digests of the
 * frozen version descriptors (not of review documents); missing/unknown
 * versions fail closed.
 */
export const R006_POLICY_MANIFEST_VERSIONS = Object.freeze({
  PD01: "1.0.0",
  PD02: "1.0.0",
  PD03: "1.0.0",
  PD04: "1.0.0",
  PD05: "1.0.0",
  PD06: "1.0.0",
  discoveryCatalogId: PD02_DISCOVERY_CATALOG.catalogId,
  discoveryCatalogVersion: PD02_DISCOVERY_CATALOG.catalogVersion,
  ruleRegistryId: R006_RULE_REGISTRY.registryId,
  ruleRegistryVersion: R006_RULE_REGISTRY.registryVersion,
  ruleRegistryDigest: R006_RULE_REGISTRY.registryDigest,
  equivalencePolicyVersion: PD04_EQUIVALENCE_POLICY.policyVersion,
});

export interface NormalizedDecisionInputs {
  businessDescription: string;
  visualDirection: string;
  profile: {
    businessName: string;
    businessType: string;
    tagline: string;
  };
  /** Canonical target-path map consumed by derivation and projections. */
  blueprint: Record<string, unknown>;
  /** Any additional normalized fields remain classified fail-closed. */
  [key: string]: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeValue(value: unknown, where: string): unknown {
  if (value === null) return null;
  if (typeof value === "string") {
    try {
      return normalizeNfcText(value);
    } catch {
      throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: invalid text at ${where}`);
    }
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: invalid numeric value at ${where}`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => normalizeValue(entry, `${where}[${index}]`));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const normalizedKey = normalizeNfcText(key);
      if (Object.prototype.hasOwnProperty.call(out, normalizedKey)) {
        throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: duplicate normalized key at ${where}`);
      }
      out[normalizedKey] = normalizeValue(value[key], `${where}.${key}`);
    }
    return out;
  }
  throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: unsupported value at ${where}`);
}

/** Deterministically normalize decision inputs (NFC + canonical JSON shape). */
export function normalizeDecisionInputs(input: unknown): NormalizedDecisionInputs {
  if (!isPlainRecord(input)) {
    throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: decision inputs must be an object`);
  }
  const normalized = normalizeValue(input, "$") as Record<string, unknown>;
  const profileRaw = normalized.profile;
  if (profileRaw === undefined) {
    normalized.profile = { businessName: "", businessType: "", tagline: "" };
  } else if (!isPlainRecord(profileRaw)) {
    throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: inputs.profile must be an object`);
  }
  const blueprintRaw = normalized.blueprint;
  if (blueprintRaw === undefined) {
    normalized.blueprint = {};
  } else if (!isPlainRecord(blueprintRaw)) {
    throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: inputs.blueprint must be an object`);
  }
  for (const field of ["businessDescription", "visualDirection"] as const) {
    if (typeof normalized[field] !== "string") normalized[field] = "";
  }
  const profile = normalized.profile as Record<string, unknown>;
  for (const field of ["businessName", "businessType", "tagline"]) {
    if (typeof profile[field] !== "string") profile[field] = "";
  }
  return normalized as unknown as NormalizedDecisionInputs;
}

export function digestNormalizedInputs(normalized: NormalizedDecisionInputs): string {
  return digestCanonicalJson(normalized);
}

export const RESOLUTION_BINDING_VERSION = "r006-resolution-binding-1";
export const QUESTION_PRESENTATION_VERSION = "r006-question-presentation-1";
export const EVIDENCE_PRESENTATION_VERSION = "r006-evidence-presented-1";
export const QUOTE_CONTENT_VERSION = "r006-quote-content-1";

export interface ResolutionBindingInput {
  decisionId: string;
  path: string;
  decisionClass: string;
  conflictGroup?: string | null;
  origin: string;
  evidenceRef?: string | null;
  selected: string;
  explanation?: string | null;
  question?: unknown;
  options?: unknown;
  evidencePresented?: unknown;
}

/**
 * Production canonical resolution binding. Recomputed by the verifier from
 * stored decision metadata and resolution content; a changed selected value,
 * presentation, evidence, origin, or identity no longer matches the stored
 * authorization binding.
 */
export function computeResolutionBindingDigests(
  input: ResolutionBindingInput,
): {
  resolutionContentDigest: string;
  questionPresentationDigest: string;
  evidencePresentedDigest: string;
} {
  const questionPresentationDigest = digestCanonicalJson({
    questionPresentationVersion: QUESTION_PRESENTATION_VERSION,
    decisionId: input.decisionId,
    path: input.path,
    question: input.question ?? null,
    options: input.options ?? null,
  });
  const evidencePresentedDigest = digestCanonicalJson({
    evidencePresentedVersion: EVIDENCE_PRESENTATION_VERSION,
    decisionId: input.decisionId,
    path: input.path,
    evidencePresented: input.evidencePresented ?? null,
  });
  const resolutionContentDigest = digestCanonicalJson({
    resolutionBindingVersion: RESOLUTION_BINDING_VERSION,
    decisionId: input.decisionId,
    path: input.path,
    decisionClass: input.decisionClass,
    conflictGroup: input.conflictGroup ?? null,
    origin: input.origin,
    evidenceRef: input.evidenceRef ?? null,
    selected: input.selected,
    explanation: input.explanation ?? null,
    questionPresentationDigest,
    evidencePresentedDigest,
  });
  return { resolutionContentDigest, questionPresentationDigest, evidencePresentedDigest };
}

export function quoteContentDigestFor(exactQuote: string): string {
  return digestCanonicalJson({ quoteContentVersion: QUOTE_CONTENT_VERSION, exactQuote });
}

/** Canonical digest of a frozen input manifest excluding its own digest field. */
export function canonicalInputManifestDigest(
  inputManifest: unknown,
  normalizedInputs: unknown,
): string {
  const manifest =
    inputManifest !== null &&
    typeof inputManifest === "object" &&
    !Array.isArray(inputManifest)
      ? { ...(inputManifest as Record<string, unknown>) }
      : {};
  delete manifest.digest;
  return digestCanonicalJson({ inputManifest: manifest, normalizedInputs });
}

export function isConsequentialPath(path: string): boolean {
  if (path === "spec.app.currency" || path === "spec.app.timezone" || path === "spec.app.theme") {
    return true;
  }
  return (
    path === "spec.rules" ||
    path.startsWith("spec.rules.") ||
    path.startsWith("spec.rules[") ||
    path === "spec.dashboards" ||
    path.startsWith("spec.dashboards.") ||
    path.startsWith("spec.dashboards[") ||
    path.startsWith("spec.entities.") ||
    path.startsWith("setupForm.questions.") ||
    path.endsWith(".required") ||
    path.endsWith(".options") ||
    path.endsWith(".relation")
  );
}

export function assumptionClassForDecisionPath(path: string): string {
  if (path === "spec.app.currency") return "currency";
  if (path === "spec.app.timezone") return "timezone";
  if (path === "spec.app.theme") return "theme";
  if (path.endsWith(".required")) return "requiredness";
  if (path.endsWith(".options")) return "enum_values";
  if (path.includes(".workflow")) return "status_transitions";
  if (path.startsWith("spec.rules")) return "rule";
  if (
    path === "spec.dashboards" ||
    path.startsWith("spec.dashboards.") ||
    path.startsWith("spec.dashboards[")
  ) {
    return "dashboard_semantics";
  }
  if (path.startsWith("setupForm")) return "setup_data";
  return "structural";
}

interface FieldInventoryEntry {
  fieldId: string;
  value: unknown;
  sourcePath: string;
}

function inventoryInputFields(normalized: NormalizedDecisionInputs): FieldInventoryEntry[] {
  const entries: FieldInventoryEntry[] = [];
  const seen = new Set<string>();
  const push = (fieldId: string, value: unknown, sourcePath: string) => {
    if (seen.has(fieldId)) return;
    seen.add(fieldId);
    entries.push({ fieldId, value, sourcePath });
  };

  const record = normalized as unknown as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    if (key === "profile" || key === "blueprint") continue;
    if (key === "businessDescription") {
      push("description", record[key], "businessDescription");
    } else {
      push(key, record[key], key);
    }
  }

  const profile = record.profile as Record<string, unknown>;
  for (const key of Object.keys(profile).sort()) {
    push(`profile.${key}`, profile[key], `profile.${key}`);
  }

  const blueprint = record.blueprint as Record<string, unknown>;
  for (const key of Object.keys(blueprint).sort()) {
    push(`blueprint.${key}`, blueprint[key], `blueprint.${key}`);
  }
  return entries;
}

export type DiscoveryFieldClassification =
  | "allowlisted"
  | "excluded"
  | "consequential_path"
  | "unclassified_fail_closed";

export interface DiscoveryFieldProjection {
  fieldId: string;
  value: unknown;
  classification: DiscoveryFieldClassification;
  discoveryRelevant: boolean;
}

export interface DiscoveryInputProjection {
  policyVersion: string;
  catalogId: string;
  allowlist: string[];
  excludedFields: string[];
  fields: DiscoveryFieldProjection[];
  discoveryRelevant: DiscoveryFieldProjection[];
  projectedValues: Record<string, unknown>;
  unclassifiedFieldIds: string[];
  excludedFieldIds: string[];
  /** Canonical production SHA-256 digest over projected values + catalog version. */
  digest: string;
}

/**
 * Compute the discovery input projection. Allowlisted fields plus any
 * unlisted/non-consequential field (fail-closed) are discovery-relevant;
 * explicit policy exclusions and classified consequential decision paths are
 * outside the discovery projection. Explicit exclusions never exempt a field
 * from its own decision dependency projection.
 */
export function computeDiscoveryInputProjection(
  normalized: NormalizedDecisionInputs,
  policy: DiscoveryClassificationPolicy = PD02_DEFAULT_POLICY,
): DiscoveryInputProjection {
  if (!policy || typeof policy !== "object" || typeof policy.policyVersion !== "string") {
    throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: invalid discovery classification policy`);
  }
  const allowlist = policy.allowlist ?? PD02_DISCOVERY_ALLOWLIST;
  const excluded = Array.isArray(policy.excludedFields) ? policy.excludedFields : [];
  const allowSet = new Set(allowlist);
  const excludedSet = new Set(excluded);

  const fields: DiscoveryFieldProjection[] = [];
  for (const entry of inventoryInputFields(normalized)) {
    let classification: DiscoveryFieldClassification;
    let discoveryRelevant = true;
    const blueprintPath = entry.fieldId.startsWith("blueprint.")
      ? entry.fieldId.slice("blueprint.".length)
      : null;
    if (excludedSet.has(entry.fieldId)) {
      classification = "excluded";
      discoveryRelevant = false;
    } else if (allowSet.has(entry.fieldId)) {
      classification = "allowlisted";
    } else if (blueprintPath !== null && isConsequentialPath(blueprintPath)) {
      classification = "consequential_path";
      discoveryRelevant = false;
    } else {
      classification = "unclassified_fail_closed";
    }
    fields.push({
      fieldId: entry.fieldId,
      value: entry.value,
      classification,
      discoveryRelevant,
    });
  }

  fields.sort((a, b) => (a.fieldId < b.fieldId ? -1 : a.fieldId > b.fieldId ? 1 : 0));
  const discoveryRelevant = fields.filter((f) => f.discoveryRelevant);
  const projectedValues: Record<string, unknown> = {};
  for (const field of discoveryRelevant) projectedValues[field.fieldId] = field.value;

  const inlinePolicy = {
    catalogId: policy.catalogId ?? PD02_DISCOVERY_CATALOG.catalogId,
    catalogVersion: policy.policyVersion,
    allowlist: [...allowlist].sort(),
    excludedFields: [...excluded].sort(),
  };
  const digest = digestCanonicalJson({
    projectionVersion: DECISION_STATE_VERSIONS.projection,
    policy: inlinePolicy,
    fields: Object.keys(projectedValues)
      .sort()
      .map((fieldId) => ({ fieldId, value: projectedValues[fieldId] })),
  });

  return {
    policyVersion: policy.policyVersion,
    catalogId: inlinePolicy.catalogId,
    allowlist: [...allowlist],
    excludedFields: [...excluded],
    fields,
    discoveryRelevant,
    projectedValues,
    unclassifiedFieldIds: fields
      .filter((f) => f.classification === "unclassified_fail_closed")
      .map((f) => f.fieldId),
    excludedFieldIds: fields.filter((f) => f.classification === "excluded").map((f) => f.fieldId),
    digest,
  };
}

function safeSlugToken(value: string): string {
  const token = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return token || "item";
}

/** Deterministic stable decision ID used for non-fixture derived decisions. */
export function deriveDecisionId(input: {
  sourceKind: "pinned_discovery" | "derived_rule";
  canonicalPath: string;
  decisionClass: string;
  conflictGroup?: string | null;
  ruleSetVersion?: string;
}): string {
  const digest = sha256HexUtf8(
    canonicalJson({
      sourceKind: input.sourceKind,
      canonicalPath: normalizeNfcText(input.canonicalPath),
      decisionClass: input.decisionClass,
      conflictGroup: input.conflictGroup ?? null,
      ruleSetVersion: input.ruleSetVersion ?? DECISION_STATE_VERSIONS.derivationRuleSet,
    }),
  );
  return `dec_${digest.slice(0, 24)}`;
}

/** r005-rules-1 deterministic path-to-identity rule. */
export function ruleDerivedIdentityForPath(path: string): {
  decisionId: string;
  assumptionClass: string;
} | null {
  if (!isConsequentialPath(path)) return null;
  if (path === "spec.app.currency") {
    return { decisionId: "dec_currency", assumptionClass: "currency" };
  }
  if (path === "spec.app.timezone") {
    return { decisionId: "dec_timezone", assumptionClass: "timezone" };
  }
  if (path === "spec.app.theme") {
    return { decisionId: "dec_theme", assumptionClass: "theme" };
  }
  if (path.startsWith("spec.rules")) {
    let token = path;
    const bracket = /^spec\.rules\[(.+)\]$/.exec(path);
    if (bracket) {
      token = bracket[1];
    } else if (path.startsWith("spec.rules.")) {
      token = path.slice("spec.rules.".length);
      const segments = token.split(/[._[\]]+/).filter(Boolean);
      token = segments[segments.length - 1] ?? token;
    }
    return { decisionId: `dec_rule_${safeSlugToken(token)}`, assumptionClass: "rule" };
  }
  const assumptionClass = assumptionClassForDecisionPath(path);
  return {
    decisionId: deriveDecisionId({
      sourceKind: "derived_rule",
      canonicalPath: path,
      decisionClass: assumptionClass,
    }),
    assumptionClass,
  };
}

export interface DerivedExpectedDecision {
  decisionId: string;
  path: string;
  assumptionClass: string;
  ruleId: string;
  sources: Array<"pinned_discovery" | "derived_rule">;
}

export interface ExpectedDecisionSet {
  pinnedDecisionIds: string[];
  derivedDecisionIds: string[];
  expectedIds: string[];
  decisions: DerivedExpectedDecision[];
  expectedSetDigest: string;
}

/**
 * Recompute E = D_pinned ∪ P_derived from normalized inputs and the pinned
 * discovery artifact. Derivation runs on normalized inputs so new
 * consequential paths add expected decisions even when raw inputs looked
 * unchanged.
 */
export function deriveExpectedDecisionSet(input: {
  normalized: NormalizedDecisionInputs;
  pinnedDecisionIds: readonly string[];
}): ExpectedDecisionSet {
  const pinned = [...input.pinnedDecisionIds];
  const byId = new Map<string, DerivedExpectedDecision>();
  for (const decisionId of pinned) {
    if (typeof decisionId !== "string" || decisionId.length === 0) {
      throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: pinned decision id must be a string`);
    }
    byId.set(decisionId, {
      decisionId,
      path: "",
      assumptionClass: "pinned_unknown",
      ruleId: "RULE-DISCOVERY-OUTPUT-CONTRACT",
      sources: ["pinned_discovery"],
    });
  }

  const blueprint = input.normalized.blueprint ?? {};
  const derivedIds: string[] = [];
  for (const path of Object.keys(blueprint).sort()) {
    const identity = ruleDerivedIdentityForPath(path);
    if (!identity) continue;
    derivedIds.push(identity.decisionId);
    const existing = byId.get(identity.decisionId);
    if (existing) {
      if (existing.path === "") {
        existing.path = path;
        existing.assumptionClass = identity.assumptionClass;
        existing.ruleId = "RULE-CONSEQUENTIAL-PATHS";
      }
      existing.sources = ["pinned_discovery", "derived_rule"];
    } else {
      byId.set(identity.decisionId, {
        decisionId: identity.decisionId,
        path,
        assumptionClass: identity.assumptionClass,
        ruleId: "RULE-CONSEQUENTIAL-PATHS",
        sources: ["derived_rule"],
      });
    }
  }

  const decisions = [...byId.values()].sort((a, b) =>
    a.decisionId < b.decisionId ? -1 : a.decisionId > b.decisionId ? 1 : 0,
  );
  const expectedIds = decisions.map((d) => d.decisionId);
  const expectedSetDigest = digestCanonicalJson({ expectedIds });
  return {
    pinnedDecisionIds: pinned,
    derivedDecisionIds: [...new Set(derivedIds)].sort(),
    expectedIds,
    decisions,
    expectedSetDigest,
  };
}

export interface DecisionDependencyProjection {
  decisionId: string;
  path: string;
  decisionClass: string;
  valuePresent: boolean;
  valueDigest: string | null;
  briefReferences: string[];
  ruleIds: string[];
  normalizationVersion: string;
  contractVersion: string;
  derivationRuleSetVersion: string;
  projectionVersion: string;
  equivalencePolicyVersion: string;
  equivalenceMappingDigest: string | null;
  conflictGroup: string | null;
  scope: "path_value";
  digest: string;
}

/**
 * Versioned deterministic dependency projection for a decision class.
 * Includes target path/value, referenced fields, rule IDs/versions, conflict
 * group predicate version, versions, and equivalence mapping digest (none in
 * v1.0.0). A decision with unbounded/global scope fails closed.
 */
export function computeDecisionDependencyProjection(input: {
  decisionId: string;
  path: string;
  decisionClass: string;
  conflictGroup?: string | null;
  normalized: NormalizedDecisionInputs;
  scope?: "path_value" | string;
  referencedBriefFields?: string[];
  versions?: unknown;
  equivalenceMappingDigest?: string | null;
}): DecisionDependencyProjection {
  if (input.scope !== undefined && input.scope !== "path_value") {
    throw new Error(
      `${R005_REASON_DEPENDENCY_STALE}: unbounded/global decision scope is not admissible without a declared class projection`,
    );
  }
  const versions = assertSupportedDecisionStateVersions(
    input.versions ?? {
      ...DECISION_STATE_VERSIONS,
      equivalencePolicyVersion: EQUIVALENCE_POLICY_VERSION,
    },
  );
  const blueprint = input.normalized.blueprint ?? {};
  const valuePresent = Object.prototype.hasOwnProperty.call(blueprint, input.path);
  const value = valuePresent ? blueprint[input.path] : null;
  const valueDigest = valuePresent ? digestCanonicalJson(value) : null;
  const projection = {
    projectionVersion: versions.projection,
    decisionId: input.decisionId,
    path: input.path,
    decisionClass: input.decisionClass,
    scope: "path_value",
    valuePresent,
    valueDigest,
    briefReferences: [...new Set(input.referencedBriefFields ?? [])].sort(),
    ruleIds: [
      "RULE-CONSEQUENTIAL-PATHS",
      "RULE-ASSUMPTION-CLASS-BY-PATH",
      "RULE-NORMALIZE-PROVENANCE",
    ],
    ruleVersions: {
      "RULE-CONSEQUENTIAL-PATHS": "1.0.0",
      "RULE-ASSUMPTION-CLASS-BY-PATH": "1.0.0",
      "RULE-NORMALIZE-PROVENANCE": "1.0.0",
    },
    normalizationVersion: versions.normalization,
    contractVersion: versions.contract,
    derivationRuleSetVersion: versions.derivationRuleSet,
    projectionVersionPinned: versions.projection,
    equivalencePolicyVersion: versions.equivalencePolicyVersion ?? EQUIVALENCE_POLICY_VERSION,
    equivalenceMappingDigest: input.equivalenceMappingDigest ?? null,
    conflictGroup: input.conflictGroup ?? null,
    conflictGroupPredicateVersion: input.conflictGroup ? "R005-CONFLICT-GROUP-COHERENCE-1" : null,
  };
  return {
    decisionId: input.decisionId,
    path: input.path,
    decisionClass: input.decisionClass,
    valuePresent,
    valueDigest,
    briefReferences: projection.briefReferences,
    ruleIds: projection.ruleIds,
    normalizationVersion: versions.normalization,
    contractVersion: versions.contract,
    derivationRuleSetVersion: versions.derivationRuleSet,
    projectionVersion: versions.projection,
    equivalencePolicyVersion: projection.equivalencePolicyVersion,
    equivalenceMappingDigest: projection.equivalenceMappingDigest,
    conflictGroup: projection.conflictGroup,
    scope: "path_value",
    digest: digestCanonicalJson(projection),
  };
}

/**
 * PD-04 v1.0.0: no semantic rename/move equivalence mappings exist. Any
 * rename/move fails closed and requires fresh identity, resolution, and
 * authorization; no prior resolution/authorization transfers.
 */
export function findSemanticEquivalenceMapping(
  _fromPath: string,
  _toPath: string,
  policyVersion: unknown = PD04_EQUIVALENCE_POLICY.policyVersion,
): null {
  if (policyVersion !== PD04_EQUIVALENCE_POLICY.policyVersion) {
    throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: unsupported equivalence policy version`);
  }
  return null;
}

export function assertNoRenameAuthorizationTransfer(
  oldPath: string,
  newPath: string,
  policyVersion: unknown = PD04_EQUIVALENCE_POLICY.policyVersion,
): void {
  if (oldPath === newPath) return;
  if (findSemanticEquivalenceMapping(oldPath, newPath, policyVersion) === null) {
    throw new Error(
      `${R005_REASON_DEPENDENCY_STALE}: rename/move ${oldPath} -> ${newPath} has no declared equivalence mapping`,
    );
  }
}

export interface CarryForwardDecisionInput {
  decisionId: string;
  path: string;
  origin: string;
  assumptionClass: string;
  conflictGroup?: string | null;
  evidenceRef?: string | null;
  storedBlockingFlag?: boolean;
  resolution: null | {
    selected: string;
    resolutionContentDigest: string;
    questionPresentationDigest: string;
    evidencePresentedDigest: string;
    dependencyBindingDigest: string;
    explanation?: string;
  };
  informational?: boolean;
}

export interface CarryForwardResult {
  decisions: CarryForwardDecisionInput[];
  preservedDecisionIds: string[];
  resetDecisionIds: string[];
  droppedDecisionIds: string[];
}

/**
 * PERSIST-2/3 carry-forward: recompute expected set and dependency
 * projections; never copy rows by path alone. A prior resolution survives
 * only for the same stable identity + path while its recorded dependency
 * binding digest equals the freshly recomputed projection digest. Renames,
 * value/rule changes, and removed decisions fail closed.
 */
export function recomputeCarriedForwardDecisions(input: {
  previousDecisions: readonly CarryForwardDecisionInput[];
  expected: ExpectedDecisionSet;
  projectionDigestFor: (decision: DerivedExpectedDecision) => string;
}): CarryForwardResult {
  const previousById = new Map<string, CarryForwardDecisionInput>();
  for (const decision of input.previousDecisions) {
    previousById.set(decision.decisionId, decision);
  }
  const newIds = new Set(input.expected.expectedIds);
  const preservedDecisionIds: string[] = [];
  const resetDecisionIds: string[] = [];
  const out: CarryForwardDecisionInput[] = [];

  for (const expected of input.expected.decisions) {
    const previous = previousById.get(expected.decisionId);
    const expectedPath = expected.path;
    const currentDigest = input.projectionDigestFor(expected);
    if (
      previous &&
      expectedPath !== "" &&
      previous.path === expectedPath &&
      previous.resolution !== null &&
      previous.resolution.dependencyBindingDigest === currentDigest &&
      !previous.informational
    ) {
      out.push({
        ...previous,
        conflictGroup: previous.conflictGroup ?? null,
        storedBlockingFlag: false,
      });
      preservedDecisionIds.push(expected.decisionId);
      continue;
    }
    if (previous) resetDecisionIds.push(expected.decisionId);
    out.push({
      decisionId: expected.decisionId,
      path: expectedPath || previous?.path || "",
      origin: "unresolved",
      assumptionClass: expected.assumptionClass === "pinned_unknown"
        ? previous?.assumptionClass ?? "other"
        : expected.assumptionClass,
      conflictGroup: null,
      evidenceRef: null,
      storedBlockingFlag: true,
      resolution: null,
    });
  }

  const droppedDecisionIds = [...previousById.keys()]
    .filter((id) => !newIds.has(id))
    .sort();
  out.sort((a, b) => (a.decisionId < b.decisionId ? -1 : a.decisionId > b.decisionId ? 1 : 0));
  return { decisions: out, preservedDecisionIds, resetDecisionIds, droppedDecisionIds };
}

/**
 * Deterministic conflict-group predicate (r005-rules-1 / R005-CONFLICT-GROUP-
 * COHERENCE-1). A group with declarations must have a coherent group
 * resolution covering all members with identical selected interpretation and
 * matching content digests. Version 1.0.0 code registry declares no extra
 * production conflict groups (PD-03); evidence-supplied group resolutions are
 * checked against this predicate.
 */
export function evaluateConflictGroupCoherence(input: {
  groupId: string;
  memberResolutions: Array<{
    decisionId: string;
    selected: string | null;
    resolutionContentDigest: string | null;
  }>;
  groupResolution: {
    groupId: string;
    memberContentDigests: string[];
    groupResolutionDigest: string;
    selected: string | null;
  } | null;
}): { coherent: boolean; code: string; predicateVersion: string } {
  const predicateVersion = "R005-CONFLICT-GROUP-COHERENCE-1";
  if (!input.groupResolution || input.groupResolution.groupId !== input.groupId) {
    return { coherent: false, code: "CONFLICT_GROUP_RESOLUTION_MISSING", predicateVersion };
  }
  const members = input.memberResolutions;
  if (members.length === 0) {
    return { coherent: false, code: "CONFLICT_GROUP_NO_MEMBERS", predicateVersion };
  }
  if (
    members.some(
      (m) =>
        typeof m.selected !== "string" ||
        typeof m.resolutionContentDigest !== "string" ||
        m.resolutionContentDigest.length === 0,
    )
  ) {
    return { coherent: false, code: "CONFLICT_GROUP_MEMBER_UNRESOLVED", predicateVersion };
  }
  const memberDigests = members.map((m) => m.resolutionContentDigest as string).sort();
  const declaredDigests = [...input.groupResolution.memberContentDigests].sort();
  const selected = input.groupResolution.selected;
  const coherent = Boolean(
    typeof selected === "string" &&
      members.every((m) => m.selected === selected) &&
      memberDigests.length === declaredDigests.length &&
      memberDigests.every((digest, index) => digest === declaredDigests[index]) &&
      input.groupResolution.groupResolutionDigest.length > 0,
  );
  return {
    coherent,
    code: coherent ? "CONFLICT_GROUP_COHERENT" : "CONFLICT_GROUP_INCOHERENT",
    predicateVersion,
  };
}

export interface DerivedConflictGroup {
  groupId: string;
  memberDecisionIds: string[];
  predicateVersion: string;
}

/** Deterministic grouping derived from member conflict-group fields. */
export function deriveConflictGroups(
  decisions: ReadonlyArray<{ decisionId: string; conflictGroup?: string | null }>,
): DerivedConflictGroup[] {
  const groups = new Map<string, string[]>();
  for (const decision of decisions) {
    if (typeof decision.conflictGroup !== "string" || decision.conflictGroup.length === 0) continue;
    const members = groups.get(decision.conflictGroup) ?? [];
    members.push(decision.decisionId);
    groups.set(decision.conflictGroup, members);
  }
  return [...groups.entries()]
    .map(([groupId, memberDecisionIds]) => ({
      groupId,
      memberDecisionIds: [...memberDecisionIds].sort(),
      predicateVersion: "R005-CONFLICT-GROUP-COHERENCE-1",
    }))
    .sort((a, b) => (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0));
}

export function assertSupportedM1Versions(versions: unknown): DecisionStateVersions {
  let supported: DecisionStateVersions;
  try {
    supported = assertSupportedDecisionStateVersions(versions);
  } catch (error) {
    throw new Error(
      `${R005_REASON_SCHEMA_UNSUPPORTED}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  assertSupportedRuleRegistryVersion(R006_RULE_REGISTRY.registryVersion);
  if (PD04_EQUIVALENCE_POLICY.policyVersion !== EQUIVALENCE_POLICY_VERSION) {
    throw new Error(`${R005_REASON_SCHEMA_UNSUPPORTED}: equivalence policy version mismatch`);
  }
  return supported;
}

export function policyManifestPinDigest(): string {
  return digestCanonicalJson(R006_POLICY_MANIFEST_VERSIONS);
}
