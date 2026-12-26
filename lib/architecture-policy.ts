/**
 * Baseline-as-Reference Architecture Policy (version 1.0.0).
 *
 * The VEYRA baseline is a reference architecture and reusable starting point,
 * not a mandatory shape for every generated application. Business
 * requirements drive the architecture; ordinary business-specific changes do
 * not require approval, while changes that cross protected platform
 * invariants require explicit approval and validation.
 *
 * This module is the deterministic policy boundary: protected invariant
 * catalog, baseline component catalog, transformation decision schema and
 * validation, approval classification, prompt/rubric text, and quality
 * evaluation validation. It has no dependency on pipeline/store modules.
 */

export const BASELINE_REFERENCE_POLICY_VERSION = "1.0.0";
export const ARCHITECTURE_DECISIONS_SCHEMA = "veyra-architecture-decisions-1";
export const ARCHITECTURE_DECISIONS_PATH = "app-spec/architecture.json";

export const TRANSFORMATION_TREATMENTS = [
  "retain",
  "extend",
  "replace",
  "remove",
  "introduce",
] as const;

export type TransformationTreatment = (typeof TRANSFORMATION_TREATMENTS)[number];

export const PROTECTED_INVARIANT_IDS = [
  "authentication_authorization",
  "tenant_isolation",
  "data_security_integrity",
  "execution_isolation",
  "customer_approval_boundaries",
  "platform_service_contracts",
  "deployment_runtime_security",
  "shared_infrastructure_contracts",
] as const;

export type ProtectedInvariantId = (typeof PROTECTED_INVARIANT_IDS)[number];

export interface ProtectedInvariant {
  id: ProtectedInvariantId;
  name: string;
  description: string;
  pathPatterns: string[];
}

export const PROTECTED_INVARIANTS: ProtectedInvariant[] = [
  {
    id: "authentication_authorization",
    name: "Authentication and authorization",
    description: "Sign-in, sessions, identity and permission checks remain platform-owned.",
    pathPatterns: [
      "frontend/app/(auth)/**",
      "frontend/app/internal/**",
      "frontend/lib/auth.ts",
      "frontend/lib/api/auth.ts",
      "frontend/lib/api/access.ts",
      "backend/internal/identity/**",
      "backend/internal/organizations/**",
    ],
  },
  {
    id: "tenant_isolation",
    name: "Tenant isolation",
    description: "Organization scoping and API client identity boundaries are platform-owned.",
    pathPatterns: [
      "frontend/lib/api/client.ts",
      "backend/internal/platform/**",
      "backend/internal/organizations/**",
    ],
  },
  {
    id: "data_security_integrity",
    name: "Data security and integrity",
    description: "Non-destructive data handling, append-only migration history and integrity checks.",
    pathPatterns: ["backend/migrations/**"],
  },
  {
    id: "execution_isolation",
    name: "Execution isolation",
    description: "Agent harness, sandbox and runtime execution boundaries.",
    pathPatterns: [".opencode/**", "scripts/**", "deploy/**"],
  },
  {
    id: "customer_approval_boundaries",
    name: "Customer approval boundaries",
    description: "Customer-owned decisions and approval checkpoints cannot be bypassed by generated code.",
    pathPatterns: ["frontend/app/internal/**", "app-spec/provenance.json"],
  },
  {
    id: "platform_service_contracts",
    name: "Platform-level service contracts",
    description: "App Spec v1 runtime, internal apply API and shared platform client contracts remain compatible.",
    pathPatterns: [
      "frontend/lib/app/**",
      "frontend/lib/api/app.ts",
    ],
  },
  {
    id: "deployment_runtime_security",
    name: "Deployment and runtime security",
    description: "Build, deployment and runtime configuration stay platform-controlled.",
    pathPatterns: ["Makefile", "next.config.ts", "frontend/next.config.ts", ".github/**", "deploy/**"],
  },
  {
    id: "shared_infrastructure_contracts",
    name: "Shared infrastructure contracts",
    description: "Shared CI, deployment and service wiring remain platform-owned.",
    pathPatterns: [".github/**", "deploy/**", "scripts/**", "Makefile"],
  },
];

export const PROTECTED_INVARIANT_PATH_PATTERNS: string[] = [
  ...new Set(PROTECTED_INVARIANTS.flatMap((invariant) => invariant.pathPatterns)),
];

export function isProtectedInvariantId(value: string): value is ProtectedInvariantId {
  return (PROTECTED_INVARIANT_IDS as readonly string[]).includes(value);
}

function normalizePolicyPath(value: string): string {
  let p = value.trim().replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  return p.replace(/^\/+/, "");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Path match for policy patterns (`**`, `*` within a segment, exact paths). */
export function matchesPolicyPath(path: string, pattern: string): boolean {
  const p = normalizePolicyPath(path);
  const pat = normalizePolicyPath(pattern).replace(/\/+$/, "");
  if (!pat) return false;
  if (pat === "**") return true;
  if (pat.endsWith("/**")) {
    const prefix = pat.slice(0, -3);
    return p === prefix || p.startsWith(`${prefix}/`);
  }
  if (pat.includes("*")) {
    const source = pat
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((segment) => escapeRegex(segment))
          .join("[^/]*")
      )
      .join(".*");
    return new RegExp(`^${source}$`).test(p);
  }
  return p === pat || p.startsWith(`${pat}/`);
}

export function isProtectedInvariantPath(path: string): boolean {
  return PROTECTED_INVARIANT_PATH_PATTERNS.some((pattern) => matchesPolicyPath(path, pattern));
}

export function protectedInvariantsForPath(path: string): ProtectedInvariantId[] {
  const found: ProtectedInvariantId[] = [];
  for (const invariant of PROTECTED_INVARIANTS) {
    if (invariant.pathPatterns.some((pattern) => matchesPolicyPath(path, pattern))) {
      found.push(invariant.id);
    }
  }
  return found;
}

interface ProtectedPathMatch {
  path: string;
  invariant: ProtectedInvariantId;
}

function protectedPathMatches(path: string): ProtectedPathMatch[] {
  const out: ProtectedPathMatch[] = [];
  for (const invariant of PROTECTED_INVARIANTS) {
    if (invariant.pathPatterns.some((pattern) => matchesPolicyPath(path, pattern))) {
      out.push({ path, invariant: invariant.id });
    }
  }
  return out;
}

export interface BaselineComponent {
  id: string;
  name: string;
  description: string;
  category: "application" | "platform";
  protectedInvariants?: ProtectedInvariantId[];
  pathPatterns: string[];
}

/**
 * Known baseline components offered as a starting-point catalog. New
 * business-specific components are allowed and identified by non-catalog
 * component ids (for `introduce`).
 */
export const BASELINE_COMPONENTS: BaselineComponent[] = [
  {
    id: "app_spec_runtime",
    name: "App Spec v1 runtime",
    description:
      "Declarative App Spec v1 runtime, entity/dashboard pages, apply API and canonical app-spec files.",
    category: "platform",
    protectedInvariants: ["platform_service_contracts"],
    pathPatterns: [
      "frontend/lib/app/**",
      "app-spec/app.json",
      "app-spec/seed.json",
      "frontend/app/(app)/orgs/[orgId]/app/**",
      "frontend/lib/api/app.ts",
    ],
  },
  {
    id: "baseline_collaboration_ui",
    name: "Baseline collaboration surfaces",
    description: "Generic tasks, lists, workspaces, docs, reports, timesheets and inbox screens.",
    category: "application",
    pathPatterns: [
      "frontend/app/(app)/orgs/[orgId]/tasks/**",
      "frontend/app/(app)/orgs/[orgId]/lists/**",
      "frontend/app/(app)/orgs/[orgId]/workspaces/**",
      "frontend/app/(app)/orgs/[orgId]/docs/**",
      "frontend/app/(app)/orgs/[orgId]/reports/**",
      "frontend/app/(app)/orgs/[orgId]/timesheets/**",
      "frontend/app/(app)/orgs/[orgId]/inbox/**",
      "frontend/app/(app)/orgs/[orgId]/my-tasks/**",
      "frontend/app/(app)/orgs/[orgId]/search/**",
    ],
  },
  {
    id: "baseline_navigation_shell",
    name: "Baseline navigation shell",
    description: "Organization layout, navigation chrome and shared route header.",
    category: "application",
    pathPatterns: [
      "frontend/app/(app)/layout.tsx",
      "frontend/app/(app)/orgs/[orgId]/layout.tsx",
      "frontend/lib/api/navigation.ts",
    ],
  },
  {
    id: "baseline_org_onboarding",
    name: "Baseline organization onboarding",
    description: "Organization creation, settings and onboarding routes.",
    category: "application",
    pathPatterns: [
      "frontend/app/(app)/orgs/page.tsx",
      "frontend/app/(app)/orgs/new/**",
      "frontend/app/(app)/orgs/[orgId]/settings/**",
    ],
  },
  {
    id: "baseline_auth_platform",
    name: "Platform authentication and access",
    description: "Authentication pages, session and permission plumbing.",
    category: "platform",
    protectedInvariants: ["authentication_authorization"],
    pathPatterns: [
      "frontend/app/(auth)/**",
      "frontend/lib/auth.ts",
      "frontend/lib/api/auth.ts",
      "frontend/lib/api/access.ts",
    ],
  },
  {
    id: "baseline_tenancy_platform",
    name: "Platform tenant isolation",
    description: "API client organization scoping and tenancy enforcement.",
    category: "platform",
    protectedInvariants: ["tenant_isolation"],
    pathPatterns: ["frontend/lib/api/client.ts", "backend/internal/platform/**"],
  },
  {
    id: "baseline_deployment_platform",
    name: "Platform deployment and infrastructure",
    description: "Build, CI, deployment and migration history boundaries.",
    category: "platform",
    protectedInvariants: [
      "deployment_runtime_security",
      "shared_infrastructure_contracts",
      "execution_isolation",
      "data_security_integrity",
    ],
    pathPatterns: [
      "Makefile",
      ".github/**",
      "deploy/**",
      "scripts/**",
      ".opencode/**",
      "next.config.ts",
      "frontend/next.config.ts",
      "backend/migrations/**",
    ],
  },
];

export const BASELINE_COMPONENT_IDS: string[] = BASELINE_COMPONENTS.map((component) => component.id);

export function getBaselineComponent(id: string): BaselineComponent | null {
  return BASELINE_COMPONENTS.find((component) => component.id === id) ?? null;
}

export interface ArchitectureDecision {
  id: string;
  component: string;
  treatment: TransformationTreatment;
  requirementRefs: string[];
  justification: string;
  consequences: string;
  paths: string[];
  protectedInvariants?: ProtectedInvariantId[];
}

export interface ArchitectureDecisions {
  schema: typeof ARCHITECTURE_DECISIONS_SCHEMA;
  policyVersion: string;
  baselineRef: string;
  decisions: ArchitectureDecision[];
}

export interface ArchitecturePolicyIssue {
  path: string;
  message: string;
}

export interface ArchitectureDecisionClassification {
  decisionId: string;
  component: string;
  treatment: TransformationTreatment;
  protectedInvariants: ProtectedInvariantId[];
  requiresApproval: boolean;
  reasons: string[];
}

export interface ArchitectureDecisionInspection {
  ok: boolean;
  artifact: ArchitectureDecisions | null;
  issues: ArchitecturePolicyIssue[];
  classifications: ArchitectureDecisionClassification[];
}

/** Recorded approvals for one organization: decision key -> approved invariants. */
export type ArchitectureApprovalMap = ReadonlyMap<string, ReadonlySet<ProtectedInvariantId>>;

/**
 * True when an approval record covers a decision classification: decisions
 * that require no approval are always covered, otherwise the recorded
 * approval must exist, name at least one invariant, and cover every
 * classified protected invariant.
 */
export function approvalCoversDecision(
  approvedInvariants: ReadonlySet<ProtectedInvariantId> | undefined,
  classification: Pick<ArchitectureDecisionClassification, "requiresApproval" | "protectedInvariants">
): boolean {
  if (!classification.requiresApproval) return true;
  if (!approvedInvariants || approvedInvariants.size === 0) return false;
  return classification.protectedInvariants.every((invariant) => approvedInvariants.has(invariant));
}

const MAX_ARCHITECTURE_DECISIONS = 64;
const MAX_DECISION_STRING = 2000;
const MAX_DECISION_REFS = 20;
const MAX_DECISION_PATHS = 50;
const MAX_DECISION_ID_LENGTH = 80;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedText(
  value: unknown,
  path: string,
  issues: ArchitecturePolicyIssue[],
  opts: { required: boolean; max?: number }
): string {
  const max = opts.max ?? MAX_DECISION_STRING;
  if (value === undefined || value === null) {
    if (opts.required) issues.push({ path, message: `${path}: must be a non-empty string` });
    return "";
  }
  if (typeof value !== "string") {
    issues.push({ path, message: `${path}: must be a string` });
    return "";
  }
  const trimmed = value.trim();
  if (opts.required && trimmed.length === 0) {
    issues.push({ path, message: `${path}: must be a non-empty string` });
    return "";
  }
  if (trimmed.length > max) {
    issues.push({ path, message: `${path}: must be at most ${max} characters` });
    return trimmed.slice(0, max);
  }
  return trimmed;
}

function stringArray(
  value: unknown,
  path: string,
  issues: ArchitecturePolicyIssue[],
  maxItems: number,
  itemMax: number
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push({ path, message: `${path}: must be an array of strings` });
    return [];
  }
  if (value.length > maxItems) {
    issues.push({ path, message: `${path}: must contain at most ${maxItems} entries` });
  }
  const out: string[] = [];
  value.slice(0, maxItems).forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (typeof item !== "string" || item.trim().length === 0) {
      issues.push({ path: itemPath, message: `${itemPath}: must be a non-empty string` });
      return;
    }
    if (item.trim().length > itemMax) {
      issues.push({ path: itemPath, message: `${itemPath}: must be at most ${itemMax} characters` });
      return;
    }
    out.push(item.trim());
  });
  return out;
}

/**
 * Deterministic classification of one decision: which protected invariants
 * it touches and whether explicit approval is required.
 */
export function classifyArchitectureDecision(
  decision: Pick<
    ArchitectureDecision,
    "id" | "component" | "treatment" | "paths" | "protectedInvariants"
  >
): ArchitectureDecisionClassification {
  const invariants = new Set<ProtectedInvariantId>();
  const reasons: string[] = [];
  const component = getBaselineComponent(decision.component);
  const componentIsPlatform = component?.category === "platform";

  for (const declared of decision.protectedInvariants ?? []) {
    if (isProtectedInvariantId(declared)) invariants.add(declared);
  }

  // Any non-retain change inside a protected path requires explicit approval,
  // consistent with diffguard. Business-specific code belongs in non-protected
  // frontend/** or app-spec/** paths while using existing platform services.
  const blockingPathMatches: ProtectedPathMatch[] = [];
  for (const path of decision.paths) {
    for (const match of protectedPathMatches(path)) {
      invariants.add(match.invariant);
      if (decision.treatment !== "retain") blockingPathMatches.push(match);
    }
  }

  if (blockingPathMatches.length > 0) {
    const byPath = new Map<string, Set<ProtectedInvariantId>>();
    for (const match of blockingPathMatches) {
      const set = byPath.get(match.path) ?? new Set<ProtectedInvariantId>();
      set.add(match.invariant);
      byPath.set(match.path, set);
    }
    const details = [...byPath.entries()]
      .slice(0, 4)
      .map(([path, invs]) => `${path} -> ${[...invs].sort().join(", ")}`);
    reasons.push(`protected path boundary crossed: ${details.join("; ")}`);
  }

  let protectedComponentChanged = false;
  if (componentIsPlatform && decision.treatment !== "retain") {
    protectedComponentChanged = true;
    reasons.push(`baseline platform component "${component.id}" is ${decision.treatment}`);
    for (const invariant of component?.protectedInvariants ?? []) invariants.add(invariant);
  }

  const declaresProtectedChange =
    decision.treatment !== "retain" &&
    (decision.protectedInvariants ?? []).some((invariant) => isProtectedInvariantId(invariant));
  if (declaresProtectedChange) reasons.push("decision declares protected-invariant impact");

  const requiresApproval =
    blockingPathMatches.length > 0 || protectedComponentChanged || declaresProtectedChange;

  return {
    decisionId: decision.id,
    component: decision.component,
    treatment: decision.treatment,
    protectedInvariants: [...invariants].sort(),
    requiresApproval,
    reasons,
  };
}

/**
 * Validate the architecture transformation decision artifact. Shape/coverage
 * failures are issues; protected-invariant decisions are valid decisions but
 * are classified as `requiresApproval` and separately gated at execution.
 */
export function validateArchitectureDecisions(input: unknown): ArchitectureDecisionInspection {
  const issues: ArchitecturePolicyIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      artifact: null,
      issues: [{ path: "architectureDecisions", message: "architectureDecisions: must be an object" }],
      classifications: [],
    };
  }
  const schema = input.schema;
  if (schema !== ARCHITECTURE_DECISIONS_SCHEMA) {
    issues.push({
      path: "architectureDecisions.schema",
      message: `architectureDecisions.schema: must be "${ARCHITECTURE_DECISIONS_SCHEMA}"`,
    });
  }
  const policyVersion = boundedText(input.policyVersion, "architectureDecisions.policyVersion", issues, {
    required: true,
    max: 40,
  });
  if (policyVersion && policyVersion !== BASELINE_REFERENCE_POLICY_VERSION) {
    issues.push({
      path: "architectureDecisions.policyVersion",
      message: `architectureDecisions.policyVersion: unsupported policy version ${JSON.stringify(
        policyVersion
      )} (expected ${BASELINE_REFERENCE_POLICY_VERSION})`,
    });
  }
  const baselineRef = boundedText(input.baselineRef, "architectureDecisions.baselineRef", issues, {
    required: true,
    max: 200,
  });
  if (!Array.isArray(input.decisions)) {
    issues.push({
      path: "architectureDecisions.decisions",
      message: "architectureDecisions.decisions: must be an array",
    });
    return { ok: false, artifact: null, issues, classifications: [] };
  }
  if (input.decisions.length === 0) {
    issues.push({
      path: "architectureDecisions.decisions",
      message: "architectureDecisions.decisions: must contain at least one decision",
    });
  }
  if (input.decisions.length > MAX_ARCHITECTURE_DECISIONS) {
    issues.push({
      path: "architectureDecisions.decisions",
      message: `architectureDecisions.decisions: must contain at most ${MAX_ARCHITECTURE_DECISIONS} decisions`,
    });
  }

  const decisions: ArchitectureDecision[] = [];
  const seenIds = new Set<string>();
  input.decisions.slice(0, MAX_ARCHITECTURE_DECISIONS).forEach((raw, index) => {
    const basePath = `architectureDecisions.decisions[${index}]`;
    if (!isRecord(raw)) {
      issues.push({ path: basePath, message: `${basePath}: must be an object` });
      return;
    }
    const id = boundedText(raw.id, `${basePath}.id`, issues, {
      required: true,
      max: MAX_DECISION_ID_LENGTH,
    });
    if (id) {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
        issues.push({
          path: `${basePath}.id`,
          message: `${basePath}.id: must be a lowercase slug (letters, digits, - or _)`,
        });
      } else if (seenIds.has(id)) {
        issues.push({
          path: `${basePath}.id`,
          message: `${basePath}.id: duplicate decision id ${JSON.stringify(id)}`,
        });
      } else {
        seenIds.add(id);
      }
    }
    const component = boundedText(raw.component, `${basePath}.component`, issues, {
      required: true,
      max: MAX_DECISION_ID_LENGTH,
    });
    if (component && !/^[a-z0-9][a-z0-9_-]*$/.test(component)) {
      issues.push({
        path: `${basePath}.component`,
        message: `${basePath}.component: must be a lowercase slug (known baseline component id or new component id)`,
      });
    }
    const treatmentRaw = raw.treatment;
    const treatmentValid =
      typeof treatmentRaw === "string" &&
      (TRANSFORMATION_TREATMENTS as readonly string[]).includes(treatmentRaw);
    if (!treatmentValid) {
      issues.push({
        path: `${basePath}.treatment`,
        message: `${basePath}.treatment: must be one of ${TRANSFORMATION_TREATMENTS.join("|")}`,
      });
    }
    const treatment = (treatmentValid ? treatmentRaw : "retain") as TransformationTreatment;

    const requirementRefs = stringArray(
      raw.requirementRefs,
      `${basePath}.requirementRefs`,
      issues,
      MAX_DECISION_REFS,
      200
    );
    if (treatment !== "retain" && requirementRefs.length === 0) {
      issues.push({
        path: `${basePath}.requirementRefs`,
        message: `${basePath}.requirementRefs: at least one requirement/brief/feedback reference is required for ${treatment}`,
      });
    }
    const justification = boundedText(raw.justification, `${basePath}.justification`, issues, {
      required: true,
    });
    const consequences = boundedText(raw.consequences, `${basePath}.consequences`, issues, {
      required: true,
    });
    const paths = stringArray(
      raw.paths,
      `${basePath}.paths`,
      issues,
      MAX_DECISION_PATHS,
      300
    ).map(normalizePolicyPath);
    if ((treatment === "introduce" || treatment === "replace" || treatment === "remove") && paths.length === 0) {
      issues.push({
        path: `${basePath}.paths`,
        message: `${basePath}.paths: at least one path/pattern is required for ${treatment}`,
      });
    }
    for (let i = 0; i < paths.length; i++) {
      if (/^([A-Za-z]:|\/|\.\.)/.test(paths[i]) || paths[i].includes("../")) {
        issues.push({
          path: `${basePath}.paths[${i}]`,
          message: `${basePath}.paths[${i}]: must be a relative path inside the worktree`,
        });
      }
    }
    const declaredInvariants: ProtectedInvariantId[] = [];
    if (raw.protectedInvariants !== undefined) {
      if (!Array.isArray(raw.protectedInvariants)) {
        issues.push({
          path: `${basePath}.protectedInvariants`,
          message: `${basePath}.protectedInvariants: must be an array`,
        });
      } else {
        raw.protectedInvariants.forEach((item, invIndex) => {
          const invPath = `${basePath}.protectedInvariants[${invIndex}]`;
          if (typeof item !== "string" || !isProtectedInvariantId(item)) {
            issues.push({
              path: invPath,
              message: `${invPath}: must be one of ${PROTECTED_INVARIANT_IDS.join("|")}`,
            });
          } else {
            declaredInvariants.push(item);
          }
        });
      }
    }

    if (id && component && treatmentValid && justification && consequences) {
      decisions.push({
        id,
        component,
        treatment,
        requirementRefs,
        justification,
        consequences,
        paths,
        ...(declaredInvariants.length > 0
          ? { protectedInvariants: [...new Set(declaredInvariants)] }
          : {}),
      });
    }
  });

  if (issues.length > 0) {
    return { ok: false, artifact: null, issues, classifications: [] };
  }

  const artifact: ArchitectureDecisions = {
    schema: ARCHITECTURE_DECISIONS_SCHEMA,
    policyVersion,
    baselineRef,
    decisions,
  };
  return {
    ok: true,
    artifact,
    issues: [],
    classifications: decisions.map(classifyArchitectureDecision),
  };
}

/**
 * Issues that block a decision artifact at execution time: protected-
 * invariant decisions require an explicit recorded approval for the
 * organization and decision key whose recorded invariants cover the
 * classified protected invariants.
 */
export function collectArchitectureApprovalIssues(
  artifact: ArchitectureDecisions,
  approvedInvariants: ArchitectureApprovalMap
): ArchitecturePolicyIssue[] {
  const issues: ArchitecturePolicyIssue[] = [];
  artifact.decisions.forEach((decision, index) => {
    const classification = classifyArchitectureDecision(decision);
    if (!classification.requiresApproval) return;
    const approved = approvedInvariants.get(decision.id);
    if (approvalCoversDecision(approved, classification)) return;
    const uncovered = classification.protectedInvariants.filter(
      (invariant) => !approved || !approved.has(invariant)
    );
    const coverageNote = approved
      ? `recorded approval does not cover ${uncovered.join(", ") || "the classified invariants"}`
      : `approval must cover ${classification.protectedInvariants.join(", ") || "the classified invariants"}`;
    const reasonNote =
      classification.reasons.length > 0 ? ` Reason: ${classification.reasons.join("; ")}.` : "";
    const blockedPaths = decision.paths.filter((p) => isProtectedInvariantPath(p));
    const pathNote = blockedPaths.length > 0 ? ` Affected protected path(s): ${blockedPaths.slice(0, 4).join(", ")}.` : "";
    issues.push({
      path: `contract.architectureDecisions.decisions[${index}]`,
      message:
        `contract.architectureDecisions.decisions[${index}]: decision "${decision.id}" ` +
        `(operation=${decision.treatment}, component=${decision.component}) touches protected invariant(s) ` +
        `${classification.protectedInvariants.join(", ") || "unknown"} and requires explicit approval before implementation ` +
        `(${coverageNote}).${pathNote}${reasonNote} If this is business-specific functionality, move it to non-protected frontend/** or app-spec/** paths and keep existing platform contracts unchanged (no approval needed for ordinary business code). If a protected platform change is truly required, record explicit approval covering the named invariants before implementation.`,
    });
  });
  return issues;
}

/**
 * Contract-level policy check: optionally require the transformation decision
 * artifact, and reject any protected-invariant decision that lacks an explicit
 * recorded approval whose invariants cover the decision's classification.
 */
export function collectContractArchitectureIssues(
  input: unknown,
  options: { approvedInvariants?: ArchitectureApprovalMap; requireArtifact?: boolean } = {}
): ArchitecturePolicyIssue[] {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return [];
  const record = input as { architectureDecisions?: unknown };
  if (record.architectureDecisions === undefined) {
    return options.requireArtifact
      ? [
          {
            path: "contract.architectureDecisions",
            message:
              "contract.architectureDecisions: required by BUILDER_ARCHITECTURE_DECISIONS_REQUIRED=on (emit the baseline transformation decision artifact)",
          },
        ]
      : [];
  }
  const inspection = validateArchitectureDecisions(record.architectureDecisions);
  if (!inspection.ok || !inspection.artifact) {
    return inspection.issues.map((issue) => ({
      path: `contract.${issue.path}`,
      message: `contract.${issue.message}`,
    }));
  }
  return collectArchitectureApprovalIssues(
    inspection.artifact,
    options.approvedInvariants ?? new Map<string, ReadonlySet<ProtectedInvariantId>>()
  );
}

/** Deterministic stringify used for artifact hashing/reference identity. */
export function stableArchitectureJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableArchitectureJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableArchitectureJson(obj[key])}`)
    .join(",")}}`;
}

/**
 * Integrity check between the committed `app-spec/architecture.json` and the
 * approved `contract.architectureDecisions`. Fail closed on missing, invalid,
 * or altered artifacts; report the differing decision ids so the correction
 * prompt is actionable. Top-level metadata differences are reported when all
 * decisions match.
 */
export function compareArchitectureArtifact(
  committed: unknown,
  expected: unknown
): { ok: boolean; issues: ArchitecturePolicyIssue[] } {
  const expectedInspection = validateArchitectureDecisions(expected);
  if (!expectedInspection.ok || !expectedInspection.artifact) {
    return {
      ok: false,
      issues: [
        {
          path: "contract.architectureDecisions",
          message: `contract.architectureDecisions is invalid: ${expectedInspection.issues
            .map((i) => i.message)
            .join("; ")}`,
        },
      ],
    };
  }
  const committedInspection = validateArchitectureDecisions(committed);
  if (!committedInspection.ok || !committedInspection.artifact) {
    return {
      ok: false,
      issues: [
        {
          path: ARCHITECTURE_DECISIONS_PATH,
          message: `${ARCHITECTURE_DECISIONS_PATH} is missing or invalid: ${committedInspection.issues
            .map((i) => i.message)
            .join("; ")}`,
        },
      ],
    };
  }
  if (
    stableArchitectureJson(committedInspection.artifact) ===
    stableArchitectureJson(expectedInspection.artifact)
  ) {
    return { ok: true, issues: [] };
  }
  const expectedDecisions = new Map(
    expectedInspection.artifact.decisions.map((d) => [d.id, d])
  );
  const committedDecisions = new Map(
    committedInspection.artifact.decisions.map((d) => [d.id, d])
  );
  const issues: ArchitecturePolicyIssue[] = [];
  for (const [id, expectedDecision] of expectedDecisions) {
    const actual = committedDecisions.get(id);
    if (!actual) {
      issues.push({
        path: `${ARCHITECTURE_DECISIONS_PATH}:${id}`,
        message: `${ARCHITECTURE_DECISIONS_PATH} is missing approved decision "${id}"`,
      });
    } else if (stableArchitectureJson(actual) !== stableArchitectureJson(expectedDecision)) {
      issues.push({
        path: `${ARCHITECTURE_DECISIONS_PATH}:${id}`,
        message: `${ARCHITECTURE_DECISIONS_PATH} decision "${id}" differs from contract.architectureDecisions`,
      });
    }
  }
  for (const id of committedDecisions.keys()) {
    if (!expectedDecisions.has(id)) {
      issues.push({
        path: `${ARCHITECTURE_DECISIONS_PATH}:${id}`,
        message: `${ARCHITECTURE_DECISIONS_PATH} contains unapproved decision "${id}"`,
      });
    }
  }
  if (issues.length === 0) {
    issues.push({
      path: ARCHITECTURE_DECISIONS_PATH,
      message: `${ARCHITECTURE_DECISIONS_PATH} metadata differs from contract.architectureDecisions`,
    });
  }
  return { ok: false, issues: issues.slice(0, 12) };
}

/**
 * Prompt block describing the baseline-as-reference policy, the baseline
 * component catalog, transformation treatments, protected invariants and the
 * architectureDecisions contract field.
 */
export function formatBaselineReferencePolicyPrompt(): string {
  const components = BASELINE_COMPONENTS.map((component) => {
    const protection =
      component.category === "platform"
        ? ` [protected: ${(component.protectedInvariants ?? []).join(", ")}]`
        : "";
    return `- ${component.id}: ${component.description}${protection}`;
  }).join("\n");
  const invariants = PROTECTED_INVARIANTS.map(
    (invariant) => `- ${invariant.id}: ${invariant.description}`
  ).join("\n");
  return [
    `BASELINE-AS-REFERENCE ARCHITECTURE POLICY v${BASELINE_REFERENCE_POLICY_VERSION}`,
    "The VEYRA baseline is a reference architecture and reusable starting point, not a mandatory shape. The platform provides a declarative App Spec v1 runtime and normal Next.js frontend routes/components/forms/dashboards as starting points. Derive the application architecture from the business requirements: retain, extend, replace, remove or introduce components as the business needs require. Do not force business-specific functionality into generic baseline abstractions; do not remove or replace protected platform invariants without explicit approval.",
    "For every relevant baseline component, classify the intended treatment in contract.architectureDecisions (schema below). Each decision states the component (known baseline id or a new component id), treatment, requirement references, business justification, architectural consequences and affected paths.",
    "Baseline component catalog:",
    components,
    "Protected platform invariants (changes require explicit approval and validation):",
    invariants,
    "treatment meanings: retain (keep as-is), extend (add business capability), replace (supersede with a business-specific implementation), remove (delete irrelevant baseline functionality), introduce (add a new business-specific component).",
    `architectureDecisions schema (optional contract field; emit it on every plan):`,
    `{"schema":"${ARCHITECTURE_DECISIONS_SCHEMA}","policyVersion":"${BASELINE_REFERENCE_POLICY_VERSION}","baselineRef":"<source ref or baseline commit>","decisions":[{"id":"lowercase-slug","component":"baseline-component-id-or-new-id","treatment":"retain|extend|replace|remove|introduce","requirementRefs":["string"],"justification":"string","consequences":"string","paths":["relative/path/**"],"protectedInvariants":["optional protected invariant id"]}]}`,
    "Ordinary business-specific customization inside frontend/** and app-spec/** needs no approval when it does not touch protected invariant paths. Do not place new business-specific modules inside protected platform runtime/contract directories (for example frontend/lib/app/** platform runtime files or frontend/lib/api/app.ts); put business helpers under frontend/components/**, frontend/features/**, or another non-protected frontend/** path and keep using existing platform services. Decisions touching protected invariants are rejected at plan time unless an explicit approval has been recorded for the organization and decision id; prefer retaining protected platform components.",
  ].join("\n");
}

/** Short reminder block for implementation and correction prompts. */
export function formatBaselineReferenceImplementationRules(): string {
  return [
    "Baseline-as-reference policy:",
    "- The baseline is a reference architecture, not a required architecture. The declarative App Spec v1 runtime and normal Next.js frontend routes/components/forms/dashboards are reusable starting points; implement the approved architecture decisions and derive behavior from the business requirements. Baseline components may be retained, extended, replaced, removed or supplemented by new business-specific components under frontend/** and app-spec/**.",
    "- Never simplify to mocks or per-org backend forks; keep App Spec v1 runtime/platform service contracts, authentication/authorization, tenant isolation, data security/integrity, customer approval boundaries and execution/deployment security intact.",
    "- Do not remove persisted records or write destructive migrations; ApplyInternal remains non-destructive/append-only.",
    "- Preserve the canonical app-spec/architecture.json decisions file materialized by the pipeline; do not edit it away.",
  ].join("\n");
}

export const QUALITY_EVALUATION_DIMENSIONS = [
  "business_requirement_fidelity",
  "domain_model_appropriateness",
  "workflow_correctness",
  "ui_navigation_quality",
  "application_completeness",
  "operational_behaviour",
  "security_data_integrity",
  "regression_safety",
] as const;

export type QualityEvaluationDimension = (typeof QUALITY_EVALUATION_DIMENSIONS)[number];

export const FORBIDDEN_SOLE_EVALUATION_METRICS = [
  "changed_file_count",
  "changed_files",
  "baseline_similarity",
  "visual_difference",
  "diff_size",
] as const;

export interface QualityEvaluationDimensionResult {
  status: "pass" | "fail" | "not_evaluated";
  evidence: string[];
}

export interface QualityEvaluation {
  policyVersion: string;
  dimensions: Partial<Record<QualityEvaluationDimension, QualityEvaluationDimensionResult>>;
  metrics?: Record<string, unknown>;
}

export interface QualityEvaluationValidation {
  ok: boolean;
  issues: ArchitecturePolicyIssue[];
}

/**
 * Validate a quality evaluation against the policy rubric. Every dimension
 * must carry its own evidence status; changed-file counts, baseline
 * similarity or visual difference alone can never constitute an evaluation.
 */
export function validateQualityEvaluation(input: unknown): QualityEvaluationValidation {
  const issues: ArchitecturePolicyIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [{ path: "evaluation", message: "evaluation: must be an object" }],
    };
  }
  const policyVersion = input.policyVersion;
  if (policyVersion !== BASELINE_REFERENCE_POLICY_VERSION) {
    issues.push({
      path: "evaluation.policyVersion",
      message: `evaluation.policyVersion: must be "${BASELINE_REFERENCE_POLICY_VERSION}"`,
    });
  }
  const dimensions = isRecord(input.dimensions) ? input.dimensions : null;
  if (!dimensions) {
    issues.push({ path: "evaluation.dimensions", message: "evaluation.dimensions: must be an object" });
  }
  let evidencedDimensions = 0;
  for (const dimension of QUALITY_EVALUATION_DIMENSIONS) {
    const raw = dimensions ? dimensions[dimension] : undefined;
    const path = `evaluation.dimensions.${dimension}`;
    if (!isRecord(raw)) {
      issues.push({ path, message: `${path}: is required by the policy rubric` });
      continue;
    }
    const status = raw.status;
    if (status !== "pass" && status !== "fail" && status !== "not_evaluated") {
      issues.push({
        path: `${path}.status`,
        message: `${path}.status: must be pass|fail|not_evaluated`,
      });
    }
    const evidence = raw.evidence;
    if (!Array.isArray(evidence) || evidence.some((entry) => typeof entry !== "string")) {
      issues.push({ path: `${path}.evidence`, message: `${path}.evidence: must be an array of strings` });
    } else {
      const concrete = (evidence as string[]).filter((entry) => entry.trim().length > 0);
      if (status !== "not_evaluated" && concrete.length === 0) {
        issues.push({
          path: `${path}.evidence`,
          message: `${path}.evidence: pass/fail requires at least one concrete evidence item`,
        });
      } else if (concrete.length > 0) {
        evidencedDimensions += 1;
      }
    }
  }
  if (evidencedDimensions === 0) {
    const metricKeys = isRecord(input.metrics) ? Object.keys(input.metrics) : [];
    const forbiddenOnly =
      metricKeys.length > 0 &&
      metricKeys.every((key) => (FORBIDDEN_SOLE_EVALUATION_METRICS as readonly string[]).includes(key));
    issues.push({
      path: "evaluation.dimensions",
      message: forbiddenOnly
        ? "evaluation: changed-file counts, baseline similarity or visual difference alone are not valid quality evidence"
        : "evaluation: at least one rubric dimension must carry concrete evidence",
    });
  }
  return { ok: issues.length === 0, issues };
}

export function formatQualityEvaluationRubricPrompt(): string {
  return [
    "Business-fit review rubric (evaluate these dimensions; changed-file counts, baseline similarity and visual difference are NOT quality evidence):",
    "- business_requirement_fidelity: does the app satisfy the brief, requirements and acceptance criteria?",
    "- domain_model_appropriateness: does the domain model fit the business?",
    "- workflow_correctness: do business workflows and guards behave correctly?",
    "- ui_navigation_quality: is the UI and navigation clear, coherent and usable?",
    "- application_completeness: are requested capabilities present and connected end-to-end?",
    "- operational_behaviour: do runtime behavior, errors and data operations behave correctly?",
    "- security_data_integrity: are protected invariants and data safety preserved?",
    "- regression_safety: are previous approved behaviors preserved where they should be?",
    "A large architectural deviation from the baseline is not automatically good, and a small deviation is not automatically bad. Judge the application by how well it serves its business while respecting protected platform invariants.",
  ].join("\n");
}
