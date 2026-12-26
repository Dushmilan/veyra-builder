import {
  DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
  checkAllowedKeys,
  duplicateIds,
  isRecord,
  readEnum,
  readSlug,
  readString,
  readStringArray,
  validateArtifactEnvelope,
  type DomainArchitectureIssue,
} from "./common";
import { getBaselineCapability, type BaselineCapabilityCatalogue } from "./catalogue";
import type { DomainModel } from "./domain-model";

/**
 * Domain-to-capability mapping.
 *
 * Maps every business capability to explicit architectural decisions over the
 * baseline capability catalogue: reuse, extend, introduce, replace or exclude.
 * These are domain decisions with rationale, requirement traceability and
 * protected-invariant approval boundaries, not file operations.
 */

export const CAPABILITY_MAPPING_SCHEMA = "veyra-capability-mapping-1" as const;
export const CAPABILITY_MAPPING_VERSION = "1.0.0" as const;

export const CAPABILITY_DISPOSITIONS = [
  "reuse",
  "extend",
  "introduce",
  "replace",
  "exclude",
] as const;
export type CapabilityDisposition = (typeof CAPABILITY_DISPOSITIONS)[number];

export const IMPLEMENTATION_DESTINATIONS = [
  "app_spec",
  "custom_frontend",
  "platform_extension",
  "unresolved",
  "excluded",
] as const;
export type ImplementationDestination = (typeof IMPLEMENTATION_DESTINATIONS)[number];

export interface NewCapabilityDescription {
  description: string;
  moduleBoundary: string;
}

export interface CapabilityMappingEntry {
  id: string;
  capabilityId: string;
  disposition: CapabilityDisposition;
  baselineCapabilities: string[];
  newCapability?: NewCapabilityDescription;
  destination: ImplementationDestination;
  rationale: string;
  requirementRefs: string[];
  reuseLimitationsAcknowledged?: boolean;
  protectedApprovalRef?: string;
}

export interface CapabilityMapping {
  owner: "pipeline";
  schema: typeof CAPABILITY_MAPPING_SCHEMA;
  mappingVersion: string;
  baselineSha: string;
  catalogueVersion: string;
  mappings: CapabilityMappingEntry[];
}

export interface CapabilityMappingValidationResult {
  ok: boolean;
  issues: DomainArchitectureIssue[];
  mapping: CapabilityMapping | null;
}

export function validateCapabilityMapping(
  input: unknown,
  opts: {
    domain: DomainModel;
    catalogue: BaselineCapabilityCatalogue;
  }
): CapabilityMappingValidationResult {
  const issues: DomainArchitectureIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [{ path: "mapping", message: "mapping: must be an object" }],
      mapping: null,
    };
  }
  validateArtifactEnvelope(
    input,
    { path: "mapping", schema: CAPABILITY_MAPPING_SCHEMA, owner: DOMAIN_ARCHITECTURE_OWNER_PIPELINE },
    issues
  );
  checkAllowedKeys(
    input,
    "mapping",
    [
      "owner",
      "schema",
      "mappingVersion",
      "baselineSha",
      "catalogueVersion",
      "sourceRevision",
      "integrity",
      "mappings",
    ],
    issues
  );
  const mappingVersion = readString(input.mappingVersion, "mapping.mappingVersion", issues, {
    required: true,
    max: 40,
  });
  if (mappingVersion && mappingVersion !== CAPABILITY_MAPPING_VERSION) {
    issues.push({
      path: "mapping.mappingVersion",
      message: `mapping.mappingVersion: unsupported version ${JSON.stringify(mappingVersion)}`,
    });
  }
  const baselineSha = readString(input.baselineSha, "mapping.baselineSha", issues, {
    required: true,
    max: 40,
  });
  if (baselineSha && baselineSha !== opts.catalogue.baselineSha) {
    issues.push({
      path: "mapping.baselineSha",
      message: `mapping.baselineSha: ${baselineSha} does not match catalogue baseline ${opts.catalogue.baselineSha}`,
    });
  }
  const catalogueVersion = readString(
    input.catalogueVersion,
    "mapping.catalogueVersion",
    issues,
    { required: true, max: 40 }
  );
  if (catalogueVersion && catalogueVersion !== opts.catalogue.catalogueVersion) {
    issues.push({
      path: "mapping.catalogueVersion",
      message: `mapping.catalogueVersion: ${catalogueVersion} does not match catalogue version ${opts.catalogue.catalogueVersion}`,
    });
  }
  if (!Array.isArray(input.mappings)) {
    issues.push({ path: "mapping.mappings", message: "mapping.mappings: must be an array" });
    return { ok: false, issues, mapping: null };
  }
  const domainCapabilityById = new Map(opts.domain.capabilities.map((cap) => [cap.id, cap]));
  const domainRequirementIds = new Set(opts.domain.requirements.map((req) => req.id));
  const mappedCapabilities = new Map<string, number>();
  const mappings: CapabilityMappingEntry[] = [];
  const ids: string[] = [];

  input.mappings.forEach((raw, index) => {
    const base = `mapping.mappings[${index}]`;
    if (!isRecord(raw)) {
      issues.push({ path: base, message: `${base}: must be an object` });
      return;
    }
    checkAllowedKeys(
      raw,
      base,
      [
        "id",
        "capabilityId",
        "disposition",
        "baselineCapabilities",
        "newCapability",
        "destination",
        "rationale",
        "requirementRefs",
        "reuseLimitationsAcknowledged",
        "protectedApprovalRef",
      ],
      issues
    );
    const id = readSlug(raw.id, `${base}.id`, issues);
    ids.push(id);
    const capabilityId = readString(raw.capabilityId, `${base}.capabilityId`, issues, {
      required: true,
      max: 80,
    });
    const domainCap = domainCapabilityById.get(capabilityId) ?? null;
    if (capabilityId && !domainCap) {
      issues.push({
        path: `${base}.capabilityId`,
        message: `${base}.capabilityId: unknown domain capability ${JSON.stringify(capabilityId)}`,
      });
    } else if (domainCap) {
      const count = (mappedCapabilities.get(capabilityId) ?? 0) + 1;
      mappedCapabilities.set(capabilityId, count);
      if (count > 1) {
        issues.push({
          path: `${base}.capabilityId`,
          message: `${base}.capabilityId: domain capability ${JSON.stringify(capabilityId)} is mapped more than once`,
        });
      }
    }
    const disposition =
      readEnum(raw.disposition, CAPABILITY_DISPOSITIONS, `${base}.disposition`, issues) ?? "introduce";
    const destination =
      readEnum(raw.destination, IMPLEMENTATION_DESTINATIONS, `${base}.destination`, issues) ??
      "unresolved";
    const baselineCapabilities = readStringArray(
      raw.baselineCapabilities,
      `${base}.baselineCapabilities`,
      issues,
      { maxItems: 20, itemMax: 80 }
    );
    const uniqueBaseline = [...new Set(baselineCapabilities)];
    uniqueBaseline.forEach((capId, capIdx) => {
      if (!getBaselineCapability(opts.catalogue, capId)) {
        issues.push({
          path: `${base}.baselineCapabilities[${capIdx}]`,
          message: `${base}.baselineCapabilities[${capIdx}]: unknown baseline capability ${JSON.stringify(capId)}`,
        });
      }
    });
    let newCapability: NewCapabilityDescription | undefined;
    if (raw.newCapability !== undefined) {
      if (!isRecord(raw.newCapability)) {
        issues.push({ path: `${base}.newCapability`, message: `${base}.newCapability: must be an object` });
      } else {
        checkAllowedKeys(raw.newCapability, `${base}.newCapability`, ["description", "moduleBoundary"], issues);
        newCapability = {
          description: readString(
            raw.newCapability.description,
            `${base}.newCapability.description`,
            issues,
            { required: true, max: 1000 }
          ),
          moduleBoundary: readString(
            raw.newCapability.moduleBoundary,
            `${base}.newCapability.moduleBoundary`,
            issues,
            { required: true, max: 300 }
          ),
        };
      }
    }
    const rationale = readString(raw.rationale, `${base}.rationale`, issues, {
      required: true,
      max: 2000,
    });
    const requirementRefs = readStringArray(raw.requirementRefs, `${base}.requirementRefs`, issues, {
      maxItems: 40,
      itemMax: 120,
    });
    requirementRefs.forEach((ref, refIdx) => {
      if (!domainRequirementIds.has(ref)) {
        issues.push({
          path: `${base}.requirementRefs[${refIdx}]`,
          message: `${base}.requirementRefs[${refIdx}]: unknown domain requirement ${JSON.stringify(ref)}`,
        });
      }
    });
    if (
      domainCap &&
      domainCap.provenance.source !== "unresolved" &&
      requirementRefs.length === 0
    ) {
      issues.push({
        path: `${base}.requirementRefs`,
        message: `${base}.requirementRefs: at least one requirement reference is required for a resolved capability`,
      });
    }
    let reuseLimitationsAcknowledged: boolean | undefined;
    if (raw.reuseLimitationsAcknowledged !== undefined) {
      if (typeof raw.reuseLimitationsAcknowledged !== "boolean") {
        issues.push({
          path: `${base}.reuseLimitationsAcknowledged`,
          message: `${base}.reuseLimitationsAcknowledged: must be a boolean`,
        });
      } else {
        reuseLimitationsAcknowledged = raw.reuseLimitationsAcknowledged;
      }
    }
    const protectedApprovalRef =
      raw.protectedApprovalRef === undefined
        ? undefined
        : readString(raw.protectedApprovalRef, `${base}.protectedApprovalRef`, issues, {
            max: 300,
          });

    if (disposition === "introduce") {
      if (uniqueBaseline.length > 0) {
        issues.push({
          path: `${base}.baselineCapabilities`,
          message: `${base}.baselineCapabilities: introduce must not reference baseline capabilities (use extend/reuse instead)`,
        });
      }
      if (!newCapability) {
        issues.push({
          path: `${base}.newCapability`,
          message: `${base}.newCapability: introduce requires a description and module boundary`,
        });
      }
    } else if (disposition === "reuse" || disposition === "extend" || disposition === "replace") {
      if (uniqueBaseline.length === 0) {
        issues.push({
          path: `${base}.baselineCapabilities`,
          message: `${base}.baselineCapabilities: ${disposition} requires at least one baseline capability`,
        });
      }
    }
    if (disposition === "exclude") {
      if (destination !== "excluded") {
        issues.push({
          path: `${base}.destination`,
          message: `${base}.destination: exclude mappings must use destination "excluded"`,
        });
      }
      if (domainCap?.priority === "must") {
        issues.push({
          path: `${base}.disposition`,
          message: `${base}.disposition: must-priority domain capability ${JSON.stringify(capabilityId)} cannot be excluded`,
        });
      }
    } else if (destination === "excluded") {
      issues.push({
        path: `${base}.destination`,
        message: `${base}.destination: destination "excluded" is only valid for exclude mappings`,
      });
    }

    const baselineCaps = uniqueBaseline
      .map((capId) => getBaselineCapability(opts.catalogue, capId))
      .filter((cap): cap is NonNullable<typeof cap> => cap !== null);
    if (disposition === "reuse" || disposition === "extend") {
      const needsAck = baselineCaps.some((cap) => cap.contract.reuseLimitations.length > 0);
      if (needsAck && reuseLimitationsAcknowledged !== true) {
        issues.push({
          path: `${base}.reuseLimitationsAcknowledged`,
          message: `${base}.reuseLimitationsAcknowledged: reusing/extending baseline capability with documented reuse limitations requires reuseLimitationsAcknowledged: true`,
        });
      }
    }
    const touchesProtected = baselineCaps.some((cap) => cap.protected);
    if (touchesProtected && disposition !== "reuse" && !protectedApprovalRef) {
      issues.push({
        path: `${base}.protectedApprovalRef`,
        message: `${base}.protectedApprovalRef: ${disposition} of a protected baseline capability requires an explicit recorded approval reference`,
      });
    }

    mappings.push({
      id,
      capabilityId,
      disposition,
      baselineCapabilities: uniqueBaseline,
      ...(newCapability ? { newCapability } : {}),
      destination,
      rationale,
      requirementRefs,
      ...(reuseLimitationsAcknowledged !== undefined ? { reuseLimitationsAcknowledged } : {}),
      ...(protectedApprovalRef ? { protectedApprovalRef } : {}),
    });
  });
  duplicateIds(ids, "mapping.mappings", issues);

  // completeness: every domain capability mapped exactly once
  for (const cap of opts.domain.capabilities) {
    if (!mappedCapabilities.has(cap.id)) {
      issues.push({
        path: "mapping.mappings",
        message: `mapping.mappings: domain capability ${JSON.stringify(cap.id)} has no capability mapping decision`,
      });
    }
  }

  if (issues.length > 0) return { ok: false, issues, mapping: null };
  return {
    ok: true,
    issues: [],
    mapping: {
      owner: DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
      schema: CAPABILITY_MAPPING_SCHEMA,
      mappingVersion,
      baselineSha,
      catalogueVersion,
      mappings,
    },
  };
}

export function capabilityMappingPrompt(): string {
  return [
    "Capability mapping rules:",
    "- Map every business capability exactly once with disposition reuse|extend|introduce|replace|exclude.",
    "- reuse/extend/replace must reference existing baseline capability ids; introduce must describe the new capability and module boundary.",
    "- exclude is only for future (should/could) capabilities and must use destination \"excluded\".",
    "- Do not force business semantics into generic baseline capabilities; acknowledge reuse limitations and record explicit approval references for any change to protected platform capabilities.",
    "- Choose an explicit implementation destination: app_spec, custom_frontend, platform_extension, unresolved or excluded.",
  ].join("\n");
}
