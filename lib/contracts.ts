import { isProtectedPath } from "./diffguard";
import { validateAppSpec, type AppSpec } from "./app-spec";
import {
  ARCHITECTURE_DECISIONS_PATH,
  validateArchitectureDecisions,
  type ArchitectureDecisions,
} from "./architecture-policy";
import {
  DOMAIN_ARTIFACT_PATHS_ALL,
  validateDomainArchitectureBundle,
  type DomainArchitectureBundle,
} from "./domain-architecture/bundle";
import {
  inspectPlannedTasks,
  type ContractValidationIssue,
  type PlannedTask,
} from "./task-plan";

/**
 * Planner task contracts and the diff scope gate (spec §5: scope is a
 * gate, not guidance).
 *
 * The planner emits a TaskContract; `validateTaskContract` checks its
 * shape, `clampTaskContract` narrows it frontend-only at plan time
 * (defense in depth), and `checkContractScope` enforces it against the
 * implement commit's actual changed paths. The clamp is not the gate —
 * `checkContractScope` re-checks protected paths via diffguard's
 * `isProtectedPath` on every changed path.
 */

export interface TaskContract {
  objective: string;
  requirements: string[];
  affectedPages: string[];
  reuseComponents: string[];
  allowedPaths: string[];
  protectedPaths: string[];
  exclusions: string[];
  acceptanceCriteria: string[];
  testRequirements: string[];
  /**
   * Validated App Spec v1 document carried by the contract (generate
   * contracts carry the brief's blueprint spec; iteration contracts may
   * carry a non-destructive spec update). Optional so legacy stored
   * contracts remain valid; when present it is validated with
   * `validateAppSpec` and preserved by `clampTaskContract`.
   */
  appSpec?: AppSpec;
  /**
   * Optional bounded task decomposition emitted by the planner (P1):
   * at most 3 ordered tasks, each with task-scoped paths and structured
   * test descriptors. Absent means one implicit task wrapping the contract.
   */
  tasks?: PlannedTask[];
  /**
   * Optional baseline transformation decisions (Baseline-as-Reference
   * Architecture Policy v1.0.0). Validated deterministically; decisions
   * touching protected invariants require explicit recorded approval before
   * execution.
   */
  architectureDecisions?: ArchitectureDecisions;
  /**
   * Optional domain-driven architecture bundle (Layer 2 domain model,
   * capability mapping and Layer 3 UI specification). Validated and
   * deterministically compiled/materialized by the pipeline when
   * BUILDER_DOMAIN_DRIVEN_MODE=on or when supplied on a stored contract.
   */
  domainArchitecture?: DomainArchitectureBundle;
}

/**
 * Canonical protected list appended by every clamp. Mirrors the paths
 * encoded in lib/diffguard.ts (`isProtectedPath`): Makefile, .github/,
 * deploy/, scripts/, any next.config.ts (the plan lists
 * frontend/next.config.ts), .opencode/, and backend/migrations/.
 */
const CANONICAL_PROTECTED_PATHS = [
  "Makefile",
  ".github/**",
  "deploy/**",
  "scripts/**",
  "frontend/next.config.ts",
  "next.config.ts",
  ".opencode/**",
  "backend/migrations/**",
] as const;

function normalizePath(value: string): string {
  let p = value;
  while (p.startsWith("./")) p = p.slice(2);
  return p.replace(/^\/+/, "");
}

function normalizePattern(value: string): string {
  let p = normalizePath(value);
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function stringArrayField(
  field: string,
  value: unknown,
  issues: ContractValidationIssue[]
): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    issues.push({
      path: `contract.${field}`,
      message: `contract.${field}: must be an array of strings`,
    });
    return [];
  }
  return [...(value as string[])];
}

export interface TaskContractInspection {
  /** Validated contract only when no validation errors were found. */
  contract: TaskContract | null;
  errors: string[];
  /** Structured error cells for enforced non-destructive repair. */
  issues: ContractValidationIssue[];
}

/**
 * Validate a planner-supplied contract and collect every schema error.
 * Fields are checked in interface order, so when multiple fields are invalid
 * the first error matches `validateTaskContract`'s historical message while
 * the full list can be fed into a non-destructive corrective retry.
 * Unknown fields are ignored (stripped).
 */
export function inspectTaskContract(input: unknown): TaskContractInspection {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    const issues = [
      {
        path: "contract",
        message: "contract.objective: input must be an object",
      },
    ];
    return {
      contract: null,
      errors: issues.map((issue) => issue.message),
      issues,
    };
  }
  const body = input as Record<string, unknown>;
  const issues: ContractValidationIssue[] = [];
  const pushIssue = (path: string, message: string): void => {
    issues.push({ path, message });
  };
  const objective =
    typeof body.objective === "string"
      ? body.objective
      : (pushIssue("contract.objective", "contract.objective: must be a string"), "");
  const requirements = stringArrayField("requirements", body.requirements, issues);
  const affectedPages = stringArrayField("affectedPages", body.affectedPages, issues);
  const reuseComponents = stringArrayField("reuseComponents", body.reuseComponents, issues);
  const allowedPaths = stringArrayField("allowedPaths", body.allowedPaths, issues);
  const protectedPaths = stringArrayField("protectedPaths", body.protectedPaths, issues);
  const exclusions = stringArrayField("exclusions", body.exclusions, issues);
  const acceptanceCriteria = stringArrayField(
    "acceptanceCriteria",
    body.acceptanceCriteria,
    issues
  );
  const testRequirements = stringArrayField(
    "testRequirements",
    body.testRequirements,
    issues
  );
  let appSpec: AppSpec | undefined;
  if (body.appSpec !== undefined) {
    const validated = validateAppSpec(body.appSpec);
    if (!validated.ok) {
      const details = validated.errors
        .slice(0, 10)
        .map((e) => `${e.path || "$"}: ${e.message}`)
        .join("; ");
      pushIssue("contract.appSpec", `contract.appSpec: ${details}`);
    } else {
      appSpec = validated.spec;
    }
  }
  let tasks: PlannedTask[] | undefined;
  if (body.tasks !== undefined) {
    const inspected = inspectPlannedTasks(body.tasks);
    issues.push(...inspected.issues);
    if (inspected.tasks) tasks = inspected.tasks;
  }
  let architectureDecisions: ArchitectureDecisions | undefined;
  if (body.architectureDecisions !== undefined) {
    const inspected = validateArchitectureDecisions(body.architectureDecisions);
    for (const issue of inspected.issues) {
      pushIssue(`contract.${issue.path}`, `contract.${issue.message}`);
    }
    if (inspected.ok && inspected.artifact) architectureDecisions = inspected.artifact;
  }
  let domainArchitecture: DomainArchitectureBundle | undefined;
  if (body.domainArchitecture !== undefined) {
    const inspected = validateDomainArchitectureBundle(body.domainArchitecture);
    for (const issue of inspected.issues) {
      pushIssue(`contract.${issue.path}`, `contract.${issue.message}`);
    }
    if (inspected.ok && inspected.bundle) domainArchitecture = inspected.bundle;
  }
  const errors = issues.map((issue) => issue.message);
  if (errors.length > 0) return { contract: null, errors, issues };
  return {
    contract: {
      objective,
      requirements,
      affectedPages,
      reuseComponents,
      allowedPaths,
      protectedPaths,
      exclusions,
      acceptanceCriteria,
      testRequirements,
      ...(appSpec !== undefined ? { appSpec } : {}),
      ...(tasks !== undefined ? { tasks } : {}),
      ...(architectureDecisions !== undefined ? { architectureDecisions } : {}),
      ...(domainArchitecture !== undefined ? { domainArchitecture } : {}),
    },
    errors: [],
    issues: [],
  };
}

/**
 * Validate a planner-supplied contract. Throws the first schema error; callers
 * that want all errors for a corrective retry should use `inspectTaskContract`.
 */
export function validateTaskContract(input: unknown): TaskContract {
  const inspection = inspectTaskContract(input);
  if (inspection.errors.length > 0) {
    throw new Error(inspection.errors[0]);
  }
  return inspection.contract as TaskContract;
}

/**
 * True when `path` matches `pattern`: a `**` suffix (`frontend/src/**`)
 * matches by directory prefix, an exact string matches itself, and a
 * bare pattern that is a directory prefix (`frontend/src`) also matches
 * everything under it. Prefixes match on segment boundaries only
 * (`frontend/src` does not match `frontend/srcother/x.ts`). A single
 * `*` is a within-segment glob (`frontend/lib/brand*` matches
 * `frontend/lib/brand.test.ts` but not `frontend/lib/brand/x.ts`);
 * planners emit stem globs like this, so the gate must understand them.
 */
export function matchesPathPattern(path: string, pattern: string): boolean {
  const p = normalizePath(path);
  const pat = normalizePattern(pattern);
  if (pat === "**") return true;
  if (pat.endsWith("/**")) {
    const prefix = pat.slice(0, -3);
    return prefix === "" || p === prefix || p.startsWith(`${prefix}/`);
  }
  if (pat.includes("*")) {
    const source = pat
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("[^/]*")
      )
      .join(".*");
    return new RegExp(`^${source}$`).test(p);
  }
  return p === pat || p.startsWith(`${pat}/`);
}

function isUnderFrontend(entry: string): boolean {
  const p = normalizePattern(entry);
  return p === "frontend" || p.startsWith("frontend/");
}

/** App Spec v1 lives under `app-spec/` (canonical `app-spec/app.json`). */
function isUnderAppSpec(entry: string): boolean {
  const p = normalizePattern(entry);
  return p === "app-spec" || p.startsWith("app-spec/");
}

/** Writable scope roots: frontend implementation plus the app-spec folder. */
function isAllowedScopeRoot(entry: string): boolean {
  return isUnderFrontend(entry) || isUnderAppSpec(entry);
}

function matchesAny(entry: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => matchesPathPattern(entry, pattern));
}

/**
 * Canonical files materialized and committed by the control plane for a
 * contract. These are pipeline-owned: the scope gate must accept them for the
 * commit that carries the materialized artifacts, so planners must not put
 * them in protectedPaths/exclusions and the clamp ensures they stay allowed.
 */
export function materializedPipelinePaths(
  c: Pick<TaskContract, "domainArchitecture" | "architectureDecisions">
): string[] {
  const out: string[] = [];
  if (c.domainArchitecture !== undefined) {
    out.push("app-spec/app.json", "app-spec/seed.json", ...DOMAIN_ARTIFACT_PATHS_ALL);
  }
  if (c.architectureDecisions !== undefined) out.push(ARCHITECTURE_DECISIONS_PATH);
  return [...new Set(out)];
}

/**
 * Narrow a validated contract to the enforceable scope: drop every
 * allowedPaths entry that is not under `frontend/` or `app-spec/`, that
 * is itself a protected path (diffguard's `isProtectedPath` or the protected list),
 * or that an exclusion covers — exclusions win, and are kept. Matching
 * is directional (the allowed entry tested against each
 * protected/exclusion pattern), so a broad allow like `frontend/**`
 * survives a narrow exclusion; the scope gate still blocks the excluded
 * files per-path. The canonical protected list is always appended to
 * protectedPaths (deduplicated). The input is not mutated.
 */
export function clampTaskContract(c: TaskContract): TaskContract {
  const protectedPatterns: string[] = [...c.protectedPaths, ...CANONICAL_PROTECTED_PATHS];
  const allowedPaths = c.allowedPaths.filter((entry) => {
    if (!isAllowedScopeRoot(entry)) return false;
    if (isProtectedPath(entry)) return false;
    if (matchesAny(entry, protectedPatterns)) return false;
    if (matchesAny(entry, c.exclusions)) return false;
    return true;
  });
  // The control plane materializes app-spec/architecture.json from
  // contract.architectureDecisions before implementation. If the planner
  // emitted decisions but omitted the sidecar from allowedPaths, the gate
  // would reject the canonical file no matter what the implementer does.
  // Allow that one canonical sidecar unless explicitly protected/excluded;
  // its content is still validated by the architecture policy.
  const canonicalArchitectureAllowed =
    c.architectureDecisions !== undefined &&
    !isProtectedPath(ARCHITECTURE_DECISIONS_PATH) &&
    !matchesAny(ARCHITECTURE_DECISIONS_PATH, protectedPatterns) &&
    !matchesAny(ARCHITECTURE_DECISIONS_PATH, c.exclusions) &&
    !matchesAny(ARCHITECTURE_DECISIONS_PATH, allowedPaths)
      ? [ARCHITECTURE_DECISIONS_PATH]
      : [];
  // Pipeline-owned domain architecture sidecars + compiled canonical App Spec
  // and seed are materialized from contract.domainArchitecture; allow the
  // canonical files unless explicitly protected/excluded so generated runs do
  // not fail the scope gate on them.
  const canonicalDomainAllowed =
    c.domainArchitecture !== undefined
      ? ["app-spec/app.json", "app-spec/seed.json", ...DOMAIN_ARTIFACT_PATHS_ALL].filter(
          (path) =>
            !isProtectedPath(path) &&
            !matchesAny(path, protectedPatterns) &&
            !matchesAny(path, c.exclusions) &&
            !matchesAny(path, allowedPaths)
        )
      : [];
  const clamped: TaskContract = {
    objective: c.objective,
    requirements: [...c.requirements],
    affectedPages: [...c.affectedPages],
    reuseComponents: [...c.reuseComponents],
    allowedPaths: [...allowedPaths, ...canonicalArchitectureAllowed, ...canonicalDomainAllowed],
    protectedPaths: [...new Set(protectedPatterns)],
    exclusions: [...c.exclusions],
    acceptanceCriteria: [...c.acceptanceCriteria],
    testRequirements: [...c.testRequirements],
    ...(c.appSpec !== undefined ? { appSpec: c.appSpec } : {}),
    ...(c.architectureDecisions !== undefined
      ? { architectureDecisions: c.architectureDecisions }
      : {}),
    ...(c.domainArchitecture !== undefined
      ? { domainArchitecture: c.domainArchitecture }
      : {}),
  };
  if (c.tasks !== undefined) {
    const domainFrontendFallback = clamped.allowedPaths.filter((entry) => isUnderFrontend(entry));
    clamped.tasks = c.tasks.map((task) => {
      let taskAllowed = task.ownedPaths.filter((entry) => {
        if (!isAllowedScopeRoot(entry)) return false;
        if (isProtectedPath(entry)) return false;
        if (matchesAny(entry, clamped.protectedPaths)) return false;
        if (matchesAny(entry, clamped.exclusions)) return false;
        return matchesAny(entry, allowedPaths);
      });
      // Domain-driven canonical app-spec files are pipeline-owned and
      // materialized from contract.domainArchitecture; task ownership is
      // frontend-only so implementer prompts never conflict with the gates.
      if (c.domainArchitecture !== undefined) {
        taskAllowed = taskAllowed.filter((entry) => !isUnderAppSpec(entry));
      }
      taskAllowed = [...new Set(taskAllowed)];
      const fallback =
        c.domainArchitecture !== undefined
          ? domainFrontendFallback.length > 0
            ? domainFrontendFallback
            : [...clamped.allowedPaths]
          : [...allowedPaths];
      return {
        ...task,
        ownedPaths: taskAllowed.length > 0 ? taskAllowed : fallback,
        affectedPages: [...task.affectedPages],
        reuseComponents: [...task.reuseComponents],
        acceptanceCriteria: [...task.acceptanceCriteria],
        testDescriptors: task.testDescriptors.map((descriptor) => ({ ...descriptor })),
      };
    });
  }
  return clamped;
}

/**
 * The scope gate: a changed path is allowed iff it matches some
 * allowedPaths entry, matches no exclusions entry, and is not protected
 * (neither a diffguard-protected path nor a contract protectedPaths
 * match). One violation per bad path, in input order. Reason
 * precedence is most-specific-first: "protected path", then "excluded",
 * then "outside allowed_paths".
 */
export function checkContractScope(
  changedPaths: string[],
  c: TaskContract
): { ok: boolean; violations: { path: string; reason: string }[] } {
  const violations: { path: string; reason: string }[] = [];
  for (const path of changedPaths) {
    if (isProtectedPath(path) || matchesAny(path, c.protectedPaths)) {
      violations.push({ path, reason: "protected path" });
    } else if (matchesAny(path, c.exclusions)) {
      violations.push({ path, reason: "excluded" });
    } else if (!isAllowedScopeRoot(path) || !matchesAny(path, c.allowedPaths)) {
      violations.push({ path, reason: "outside allowed_paths" });
    }
  }
  return { ok: violations.length === 0, violations };
}
