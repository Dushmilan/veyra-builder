import type { AppConfig, AppTheme } from "../app-spec";
import {
  DOMAIN_ARCHITECTURE_OWNER_PIPELINE,
  checkAllowedKeys,
  isRecord,
  sealArtifact,
  stableDomainJson,
  type DomainArchitectureIssue,
} from "./common";
import {
  BASELINE_CAPABILITY_CATALOGUE,
  UI_COMPOSITION_REGISTRY,
  type BaselineCapabilityCatalogue,
  type UiCompositionRegistry,
} from "./catalogue";
import {
  validateCapabilityMapping,
  type CapabilityMapping,
} from "./capability-mapping";
import {
  compileDomainApplication,
  type DomainCompilationResult,
} from "./compiler";
import {
  validateDomainModel,
  type DomainModel,
} from "./domain-model";
import {
  deriveTraceability,
  traceabilityFingerprint,
  validateTraceabilityGraph,
  type TraceabilityGraph,
} from "./traceability";
import { validateUiSpec, type UiSpec } from "./ui-spec";

/**
 * Pipeline-owned domain architecture bundle: Layer 2 domain model, capability
 * mapping and Layer 3 UI specification, plus the derived traceability graph
 * written as sealed sidecars under `app-spec/`.
 */

export const DOMAIN_ARTIFACT_PATHS = {
  domain: "app-spec/domain.json",
  capabilityMapping: "app-spec/capability-mapping.json",
  uiSpec: "app-spec/ui-spec.json",
  traceability: "app-spec/traceability.json",
} as const;

export const DOMAIN_ARTIFACT_PATHS_ALL: string[] = Object.values(DOMAIN_ARTIFACT_PATHS);

export interface DomainArchitectureBundle {
  domain: DomainModel;
  capabilityMapping: CapabilityMapping;
  uiSpec: UiSpec;
}

function prefixBundleIssue(issue: DomainArchitectureIssue, prefix: string): DomainArchitectureIssue {
  const message = issue.message.startsWith(issue.path)
    ? `${prefix}${issue.message}`
    : `${prefix}${issue.path}: ${issue.message}`;
  return { ...issue, path: `${prefix}${issue.path}`, message };
}

export interface DomainBundleValidationResult {
  ok: boolean;
  issues: DomainArchitectureIssue[];
  bundle: DomainArchitectureBundle | null;
  compilation: DomainCompilationResult | null;
}

export function validateDomainArchitectureBundle(
  input: unknown,
  opts: {
    catalogue?: BaselineCapabilityCatalogue;
    registry?: UiCompositionRegistry;
  } = {}
): DomainBundleValidationResult {
  const catalogue = opts.catalogue ?? BASELINE_CAPABILITY_CATALOGUE;
  const registry = opts.registry ?? UI_COMPOSITION_REGISTRY;
  const issues: DomainArchitectureIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [{ path: "domainArchitecture", message: "domainArchitecture: must be an object" }],
      bundle: null,
      compilation: null,
    };
  }
  checkAllowedKeys(input, "domainArchitecture", ["domain", "capabilityMapping", "uiSpec"], issues);

  const domainResult = validateDomainModel(input.domain);
  if (!domainResult.ok || !domainResult.domain) {
    issues.push(...domainResult.issues.map((i) => prefixBundleIssue(i, "domainArchitecture.")));
  }
  if (!domainResult.domain) {
    return { ok: false, issues, bundle: null, compilation: null };
  }
  const mappingResult = validateCapabilityMapping(input.capabilityMapping, {
    domain: domainResult.domain,
    catalogue,
  });
  if (!mappingResult.ok || !mappingResult.mapping) {
    issues.push(...mappingResult.issues.map((i) => prefixBundleIssue(i, "domainArchitecture.")));
  }
  if (!mappingResult.mapping) {
    return { ok: false, issues, bundle: null, compilation: null };
  }
  const uiResult = validateUiSpec(input.uiSpec, {
    domain: domainResult.domain,
    registry,
    catalogue,
  });
  if (!uiResult.ok || !uiResult.uiSpec) {
    issues.push(...uiResult.issues.map((i) => prefixBundleIssue(i, "domainArchitecture.")));
  }
  if (!uiResult.uiSpec) {
    return { ok: false, issues, bundle: null, compilation: null };
  }
  const compilation = compileDomainApplication({
    domain: domainResult.domain,
    capabilityMapping: mappingResult.mapping,
    uiSpec: uiResult.uiSpec,
    catalogue,
    registry,
  });
  if (!compilation.ok) {
    issues.push(
      ...compilation.issues.map((i) => prefixBundleIssue(i, "domainArchitecture.compilation."))
    );
  }
  if (issues.length > 0) {
    return { ok: false, issues, bundle: null, compilation };
  }
  return {
    ok: true,
    issues: [],
    bundle: {
      domain: domainResult.domain,
      capabilityMapping: mappingResult.mapping,
      uiSpec: uiResult.uiSpec,
    },
    compilation,
  };
}

export interface DomainArchitectureFilesResult {
  ok: boolean;
  issues: DomainArchitectureIssue[];
  files: Record<string, string>;
  parsedFiles: Record<string, unknown>;
  compilation: DomainCompilationResult | null;
  traceability: TraceabilityGraph | null;
}

/**
 * Build sealed sidecar files for materialization. Deterministic for the same
 * bundle + sourceRevision, so gates can regenerate the expected committed
 * files from the approved contract and reject any drift/tamper.
 */
export function buildDomainArchitectureFiles(
  input: unknown,
  opts: {
    catalogue?: BaselineCapabilityCatalogue;
    registry?: UiCompositionRegistry;
    sourceRevision?: string;
    appConfig?: Partial<AppConfig>;
    theme?: AppTheme;
  } = {}
): DomainArchitectureFilesResult {
  const catalogue = opts.catalogue ?? BASELINE_CAPABILITY_CATALOGUE;
  const registry = opts.registry ?? UI_COMPOSITION_REGISTRY;
  const validation = validateDomainArchitectureBundle(input, { catalogue, registry });
  if (!validation.ok || !validation.bundle || !validation.compilation) {
    return {
      ok: false,
      issues: validation.issues,
      files: {},
      parsedFiles: {},
      compilation: validation.compilation,
      traceability: null,
    };
  }
  const bundle = validation.bundle;
  const domain = sealArtifact(
    bundle.domain as unknown as Record<string, unknown>,
    { sourceRevision: opts.sourceRevision }
  );
  const capabilityMapping = sealArtifact(
    bundle.capabilityMapping as unknown as Record<string, unknown>,
    { sourceRevision: opts.sourceRevision }
  );
  const uiSpec = sealArtifact(
    bundle.uiSpec as unknown as Record<string, unknown>,
    { sourceRevision: opts.sourceRevision }
  );
  // Recompute compilation against the sealed typed artifacts (same content).
  const compilation = compileDomainApplication({
    domain: domain as unknown as DomainModel,
    capabilityMapping: capabilityMapping as unknown as CapabilityMapping,
    uiSpec: uiSpec as unknown as UiSpec,
    catalogue,
    registry,
    ...(opts.appConfig ? { appConfig: opts.appConfig } : {}),
    ...(opts.theme ? { theme: opts.theme } : {}),
  });
  if (!compilation.ok) {
    return {
      ok: false,
      issues: compilation.issues,
      files: {},
      parsedFiles: {},
      compilation,
      traceability: null,
    };
  }
  const traceability = sealArtifact(
    deriveTraceability({
      domain: domain as unknown as DomainModel,
      capabilityMapping: capabilityMapping as unknown as CapabilityMapping,
      uiSpec: uiSpec as unknown as UiSpec,
      compilation,
      catalogue,
    }) as unknown as Record<string, unknown>,
    { sourceRevision: opts.sourceRevision }
  );
  const graphCheck = validateTraceabilityGraph(traceability);
  if (!graphCheck.ok) {
    return {
      ok: false,
      issues: graphCheck.issues,
      files: {},
      parsedFiles: {},
      compilation,
      traceability: null,
    };
  }
  const parsedFiles: Record<string, unknown> = {
    [DOMAIN_ARTIFACT_PATHS.domain]: domain,
    [DOMAIN_ARTIFACT_PATHS.capabilityMapping]: capabilityMapping,
    [DOMAIN_ARTIFACT_PATHS.uiSpec]: uiSpec,
    [DOMAIN_ARTIFACT_PATHS.traceability]: traceability,
  };
  const files: Record<string, string> = {};
  for (const [path, artifact] of Object.entries(parsedFiles)) {
    files[path] = `${JSON.stringify(artifact, null, 2)}\n`;
  }
  return {
    ok: true,
    issues: [],
    files,
    parsedFiles,
    compilation,
    traceability: traceability as unknown as TraceabilityGraph,
  };
}

export function compareDomainArchitectureFiles(
  committed: Record<string, unknown | null>,
  expected: Record<string, unknown>
): { ok: boolean; issues: DomainArchitectureIssue[] } {
  const issues: DomainArchitectureIssue[] = [];
  for (const path of DOMAIN_ARTIFACT_PATHS_ALL) {
    const expectedArtifact = expected[path];
    if (expectedArtifact === undefined) continue;
    const actual = committed[path];
    if (actual === null || actual === undefined) {
      issues.push({
        path,
        message: `${path} is missing from the committed tree; restore the pipeline-materialized domain architecture sidecar`,
      });
      continue;
    }
    if (stableDomainJson(actual) !== stableDomainJson(expectedArtifact)) {
      issues.push({
        path,
        message: `${path} differs from the approved domain architecture contract (pipeline-owned artifact modified or stale)`,
      });
    }
  }
  return { ok: issues.length === 0, issues };
}

export function traceabilityDigest(graph: TraceabilityGraph): string {
  return traceabilityFingerprint(graph);
}

export function isPipelineOwnedDomainArtifact(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.owner === DOMAIN_ARCHITECTURE_OWNER_PIPELINE &&
    typeof value.schema === "string"
  );
}
