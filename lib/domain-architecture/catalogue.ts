import {
  DOMAIN_ARCHITECTURE_OWNER_PLATFORM,
  SHA_RE,
  checkAllowedKeys,
  duplicateIds,
  isRecord,
  normalizePath,
  readEnum,
  readSlug,
  readString,
  readStringArray,
  stableDomainJson,
  validateArtifactEnvelope,
  type DomainArchitectureIssue,
} from "./common";
import {
  PROTECTED_INVARIANT_IDS,
  isProtectedInvariantId,
  type ProtectedInvariantId,
} from "../architecture-policy";

/**
 * Layer 1 — Platform and capability foundation.
 *
 * The baseline is a capability source, not an application template. Capability
 * identity (id + contract version + responsibility) is separate from its
 * implementation location (paths/symbols) so a baseline file move does not
 * rename or retire a capability unless its contract changes.
 */

export const BASELINE_SHA = "276c2345b4328aa6a9f7a68ebfd827f13c774acb" as const;
export const BASELINE_REF = "feat/builder-prereqs" as const;
export const BASELINE_CATALOGUE_SCHEMA = "veyra-capability-catalogue-1" as const;
export const BASELINE_CATALOGUE_VERSION = "1.0.0" as const;

export const UI_COMPOSITION_REGISTRY_SCHEMA = "veyra-ui-composition-registry-1" as const;
export const UI_COMPOSITION_REGISTRY_VERSION = "1.0.0" as const;

export const CAPABILITY_CATEGORIES = ["platform", "application", "ui"] as const;
export type CapabilityCategory = (typeof CAPABILITY_CATEGORIES)[number];

export const IMPLEMENTATION_KINDS = [
  "route",
  "component",
  "service",
  "domain",
  "contract",
  "package",
] as const;
export type ImplementationKind = (typeof IMPLEMENTATION_KINDS)[number];

export const CAPABILITY_COMPATIBILITY_STATUSES = ["current", "stale", "incompatible"] as const;
export type CapabilityCompatibilityStatus = (typeof CAPABILITY_COMPATIBILITY_STATUSES)[number];

export const CAPABILITY_VERIFICATION_STATUSES = [
  "verified",
  "stale",
  "incompatible",
  "unverified",
] as const;
export type CapabilityVerificationStatus = (typeof CAPABILITY_VERIFICATION_STATUSES)[number];

export interface CapabilityImplementationRef {
  path: string;
  kind: ImplementationKind;
  symbol?: string;
  verifiedSha: string;
}

export interface CapabilityContract {
  interfaces: string[];
  operations: string[];
  events: string[];
  permissions: string[];
  dataOwnership: string;
  dependencies: string[];
  extensionPoints: string[];
  reuseLimitations: string[];
}

export interface BaselineCapability {
  id: string;
  name: string;
  responsibility: string;
  category: CapabilityCategory;
  protected: boolean;
  protectedInvariants?: ProtectedInvariantId[];
  /** Contract version: identity survives implementation moves, not contract breaks. */
  contractVersion: string;
  contract: CapabilityContract;
  implementations: CapabilityImplementationRef[];
  compatibility: {
    status: CapabilityCompatibilityStatus;
    lastVerifiedSha: string;
  };
  verification: {
    status: CapabilityVerificationStatus;
    checkedSha?: string;
    missingPaths: string[];
  };
}

export interface BaselineCapabilityCatalogue {
  owner: "platform";
  schema: typeof BASELINE_CATALOGUE_SCHEMA;
  catalogueVersion: string;
  baselineSha: string;
  baselineRef: string;
  capabilities: BaselineCapability[];
}

export interface CatalogueValidationResult {
  ok: boolean;
  issues: DomainArchitectureIssue[];
  catalogue: BaselineCapabilityCatalogue | null;
}

function readContract(
  value: unknown,
  path: string,
  issues: DomainArchitectureIssue[]
): CapabilityContract {
  const empty: CapabilityContract = {
    interfaces: [],
    operations: [],
    events: [],
    permissions: [],
    dataOwnership: "",
    dependencies: [],
    extensionPoints: [],
    reuseLimitations: [],
  };
  if (!isRecord(value)) {
    issues.push({ path, message: `${path}: must be an object` });
    return empty;
  }
  checkAllowedKeys(
    value,
    path,
    [
      "interfaces",
      "operations",
      "events",
      "permissions",
      "dataOwnership",
      "dependencies",
      "extensionPoints",
      "reuseLimitations",
    ],
    issues
  );
  return {
    interfaces: readStringArray(value.interfaces, `${path}.interfaces`, issues, {
      required: true,
      maxItems: 40,
      itemMax: 200,
    }),
    operations: readStringArray(value.operations, `${path}.operations`, issues, {
      required: true,
      maxItems: 40,
      itemMax: 200,
    }),
    events: readStringArray(value.events, `${path}.events`, issues, {
      maxItems: 40,
      itemMax: 200,
    }),
    permissions: readStringArray(value.permissions, `${path}.permissions`, issues, {
      required: true,
      maxItems: 40,
      itemMax: 200,
    }),
    dataOwnership: readString(value.dataOwnership, `${path}.dataOwnership`, issues, {
      required: true,
      max: 1000,
    }),
    dependencies: readStringArray(value.dependencies, `${path}.dependencies`, issues, {
      maxItems: 40,
      itemMax: 80,
    }),
    extensionPoints: readStringArray(value.extensionPoints, `${path}.extensionPoints`, issues, {
      maxItems: 40,
      itemMax: 200,
    }),
    reuseLimitations: readStringArray(value.reuseLimitations, `${path}.reuseLimitations`, issues, {
      maxItems: 40,
      itemMax: 400,
    }),
  };
}

export function validateBaselineCatalogue(input: unknown): CatalogueValidationResult {
  const issues: DomainArchitectureIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [{ path: "catalogue", message: "catalogue: must be an object" }],
      catalogue: null,
    };
  }
  validateArtifactEnvelope(
    input,
    {
      path: "catalogue",
      schema: BASELINE_CATALOGUE_SCHEMA,
      owner: DOMAIN_ARCHITECTURE_OWNER_PLATFORM,
    },
    issues
  );
  checkAllowedKeys(
    input,
    "catalogue",
    [
      "owner",
      "schema",
      "catalogueVersion",
      "baselineSha",
      "baselineRef",
      "capabilities",
      "sourceRevision",
      "integrity",
    ],
    issues
  );
  const catalogueVersion = readString(input.catalogueVersion, "catalogue.catalogueVersion", issues, {
    required: true,
    max: 40,
  });
  if (catalogueVersion && catalogueVersion !== BASELINE_CATALOGUE_VERSION) {
    issues.push({
      path: "catalogue.catalogueVersion",
      message: `catalogue.catalogueVersion: unsupported version ${JSON.stringify(catalogueVersion)} (expected ${BASELINE_CATALOGUE_VERSION})`,
    });
  }
  const baselineSha = readString(input.baselineSha, "catalogue.baselineSha", issues, {
    required: true,
    max: 40,
  });
  if (baselineSha && !SHA_RE.test(baselineSha)) {
    issues.push({
      path: "catalogue.baselineSha",
      message: "catalogue.baselineSha: must be a 40-character lowercase git SHA",
    });
  }
  const baselineRef = readString(input.baselineRef, "catalogue.baselineRef", issues, {
    required: true,
    max: 200,
  });
  if (!Array.isArray(input.capabilities) || input.capabilities.length === 0) {
    issues.push({
      path: "catalogue.capabilities",
      message: "catalogue.capabilities: must be a non-empty array",
    });
    return { ok: false, issues, catalogue: null };
  }
  const capabilities: BaselineCapability[] = [];
  const ids: string[] = [];
  input.capabilities.forEach((raw, index) => {
    const base = `catalogue.capabilities[${index}]`;
    if (!isRecord(raw)) {
      issues.push({ path: base, message: `${base}: must be an object` });
      return;
    }
    checkAllowedKeys(
      raw,
      base,
      [
        "id",
        "name",
        "responsibility",
        "category",
        "protected",
        "protectedInvariants",
        "contractVersion",
        "contract",
        "implementations",
        "compatibility",
        "verification",
      ],
      issues
    );
    const id = readSlug(raw.id, `${base}.id`, issues);
    ids.push(id);
    const name = readString(raw.name, `${base}.name`, issues, { required: true, max: 200 });
    const responsibility = readString(raw.responsibility, `${base}.responsibility`, issues, {
      required: true,
      max: 1000,
    });
    const category =
      readEnum(raw.category, CAPABILITY_CATEGORIES, `${base}.category`, issues) ?? "application";
    const protectedFlag = raw.protected === true;
    if (typeof raw.protected !== "boolean") {
      issues.push({ path: `${base}.protected`, message: `${base}.protected: must be a boolean` });
    }
    let invariants: ProtectedInvariantId[] | undefined;
    if (raw.protectedInvariants !== undefined) {
      if (!Array.isArray(raw.protectedInvariants)) {
        issues.push({
          path: `${base}.protectedInvariants`,
          message: `${base}.protectedInvariants: must be an array`,
        });
      } else {
        const out: ProtectedInvariantId[] = [];
        raw.protectedInvariants.forEach((item, invIdx) => {
          if (typeof item !== "string" || !isProtectedInvariantId(item)) {
            issues.push({
              path: `${base}.protectedInvariants[${invIdx}]`,
              message: `${base}.protectedInvariants[${invIdx}]: must be one of ${PROTECTED_INVARIANT_IDS.join("|")}`,
            });
          } else {
            out.push(item);
          }
        });
        if (out.length > 0) invariants = [...new Set(out)];
      }
    }
    if (protectedFlag && (!invariants || invariants.length === 0)) {
      issues.push({
        path: `${base}.protectedInvariants`,
        message: `${base}.protectedInvariants: protected capabilities must name at least one protected invariant`,
      });
    }
    const contractVersion = readString(raw.contractVersion, `${base}.contractVersion`, issues, {
      required: true,
      max: 40,
    });
    const contract = readContract(raw.contract, `${base}.contract`, issues);
    const implementations: CapabilityImplementationRef[] = [];
    if (!Array.isArray(raw.implementations) || raw.implementations.length === 0) {
      issues.push({
        path: `${base}.implementations`,
        message: `${base}.implementations: must contain at least one verified implementation reference`,
      });
    } else {
      raw.implementations.forEach((implRaw, implIdx) => {
        const implPath = `${base}.implementations[${implIdx}]`;
        if (!isRecord(implRaw)) {
          issues.push({ path: implPath, message: `${implPath}: must be an object` });
          return;
        }
        checkAllowedKeys(implRaw, implPath, ["path", "kind", "symbol", "verifiedSha"], issues);
        const rawPath = readString(implRaw.path, `${implPath}.path`, issues, {
          required: true,
          max: 300,
        });
        const normalized = normalizePath(rawPath);
        if (
          normalized.length === 0 ||
          /^([A-Za-z]:|\/)/.test(normalized) ||
          normalized.includes("../")
        ) {
          issues.push({
            path: `${implPath}.path`,
            message: `${implPath}.path: must be a relative path inside the baseline repository`,
          });
        }
        const kind =
          readEnum(implRaw.kind, IMPLEMENTATION_KINDS, `${implPath}.kind`, issues) ?? "package";
        const symbol =
          implRaw.symbol === undefined
            ? undefined
            : readString(implRaw.symbol, `${implPath}.symbol`, issues, { max: 200 });
        const verifiedSha = readString(implRaw.verifiedSha, `${implPath}.verifiedSha`, issues, {
          required: true,
          max: 40,
        });
        if (verifiedSha && !SHA_RE.test(verifiedSha)) {
          issues.push({
            path: `${implPath}.verifiedSha`,
            message: `${implPath}.verifiedSha: must be a 40-character lowercase git SHA`,
          });
        }
        if (normalized) {
          implementations.push({
            path: normalized,
            kind,
            ...(symbol ? { symbol } : {}),
            verifiedSha,
          });
        }
      });
    }
    const compatibilityRaw = isRecord(raw.compatibility) ? raw.compatibility : {};
    if (!isRecord(raw.compatibility)) {
      issues.push({ path: `${base}.compatibility`, message: `${base}.compatibility: must be an object` });
    } else {
      checkAllowedKeys(raw.compatibility, `${base}.compatibility`, ["status", "lastVerifiedSha"], issues);
    }
    const compatStatus =
      readEnum(
        compatibilityRaw.status,
        CAPABILITY_COMPATIBILITY_STATUSES,
        `${base}.compatibility.status`,
        issues
      ) ?? "current";
    const lastVerifiedSha = readString(
      compatibilityRaw.lastVerifiedSha,
      `${base}.compatibility.lastVerifiedSha`,
      issues,
      { required: true, max: 40 }
    );
    if (lastVerifiedSha && !SHA_RE.test(lastVerifiedSha)) {
      issues.push({
        path: `${base}.compatibility.lastVerifiedSha`,
        message: `${base}.compatibility.lastVerifiedSha: must be a 40-character lowercase git SHA`,
      });
    }
    const verificationRaw = isRecord(raw.verification) ? raw.verification : {};
    if (!isRecord(raw.verification)) {
      issues.push({ path: `${base}.verification`, message: `${base}.verification: must be an object` });
    } else {
      checkAllowedKeys(
        raw.verification,
        `${base}.verification`,
        ["status", "checkedSha", "missingPaths"],
        issues
      );
    }
    const verStatus =
      readEnum(
        verificationRaw.status,
        CAPABILITY_VERIFICATION_STATUSES,
        `${base}.verification.status`,
        issues
      ) ?? "unverified";
    const checkedSha =
      verificationRaw.checkedSha === undefined
        ? undefined
        : readString(verificationRaw.checkedSha, `${base}.verification.checkedSha`, issues, {
            max: 40,
          });
    if (checkedSha && !SHA_RE.test(checkedSha)) {
      issues.push({
        path: `${base}.verification.checkedSha`,
        message: `${base}.verification.checkedSha: must be a 40-character lowercase git SHA`,
      });
    }
    const missingPaths = readStringArray(
      verificationRaw.missingPaths ?? [],
      `${base}.verification.missingPaths`,
      issues,
      { maxItems: 50, itemMax: 300 }
    );
    capabilities.push({
      id,
      name,
      responsibility,
      category,
      protected: protectedFlag,
      ...(invariants ? { protectedInvariants: invariants } : {}),
      contractVersion,
      contract,
      implementations,
      compatibility: { status: compatStatus, lastVerifiedSha },
      verification: {
        status: verStatus,
        ...(checkedSha ? { checkedSha } : {}),
        missingPaths,
      },
    });
  });
  duplicateIds(ids, "catalogue.capabilities", issues);
  const dependencyIds = new Set(ids.filter(Boolean));
  capabilities.forEach((cap, index) => {
    cap.contract.dependencies.forEach((dep, depIdx) => {
      if (dep === cap.id) {
        issues.push({
          path: `catalogue.capabilities[${index}].contract.dependencies[${depIdx}]`,
          message: `catalogue.capabilities[${index}].contract.dependencies[${depIdx}]: capability cannot depend on itself`,
        });
      } else if (dependencyIds.size > 0 && !dependencyIds.has(dep)) {
        issues.push({
          path: `catalogue.capabilities[${index}].contract.dependencies[${depIdx}]`,
          message: `catalogue.capabilities[${index}].contract.dependencies[${depIdx}]: unknown capability ${JSON.stringify(dep)}`,
        });
      }
    });
  });
  if (issues.length > 0) return { ok: false, issues, catalogue: null };
  return {
    ok: true,
    issues: [],
    catalogue: {
      owner: DOMAIN_ARCHITECTURE_OWNER_PLATFORM,
      schema: BASELINE_CATALOGUE_SCHEMA,
      catalogueVersion,
      baselineSha,
      baselineRef,
      capabilities,
    },
  };
}

export function getBaselineCapability(
  catalogue: BaselineCapabilityCatalogue,
  id: string
): BaselineCapability | null {
  return catalogue.capabilities.find((cap) => cap.id === id) ?? null;
}

// ---------------------------------------------------------------------------
// Curated baseline capability catalogue (pinned to BASELINE_SHA)
// ---------------------------------------------------------------------------

function impl(path: string, kind: ImplementationKind, symbol?: string): CapabilityImplementationRef {
  return { path, kind, ...(symbol ? { symbol } : {}), verifiedSha: BASELINE_SHA };
}

function capability(
  entry: Omit<BaselineCapability, "implementations" | "compatibility" | "verification"> & {
    implementations: Array<[string, ImplementationKind, string?]>;
  }
): BaselineCapability {
  const { implementations, ...rest } = entry;
  return {
    ...rest,
    implementations: implementations.map(([path, kind, symbol]) => impl(path, kind, symbol)),
    compatibility: { status: "current", lastVerifiedSha: BASELINE_SHA },
    verification: { status: "verified", checkedSha: BASELINE_SHA, missingPaths: [] },
  };
}

/**
 * Curated capability source for baseline `276c2345…`. Entries describe
 * responsibilities/contracts and reuse limitations, never business semantics.
 * Verification against the pinned baseline tree is deterministic
 * (`verifyCatalogueAgainstTree` / `scripts/domain-architecture.ts`).
 */
export const BASELINE_CAPABILITY_CATALOGUE: BaselineCapabilityCatalogue = {
  owner: DOMAIN_ARCHITECTURE_OWNER_PLATFORM,
  schema: BASELINE_CATALOGUE_SCHEMA,
  catalogueVersion: BASELINE_CATALOGUE_VERSION,
  baselineSha: BASELINE_SHA,
  baselineRef: BASELINE_REF,
  capabilities: [
    capability({
      id: "identity-and-sessions",
      name: "Authentication and session management",
      responsibility: "Register, verify and authenticate platform users; issue, validate and revoke sessions.",
      category: "platform",
      protected: true,
      protectedInvariants: ["authentication_authorization"],
      contractVersion: "1.0.0",
      contract: {
        interfaces: [
          "POST /api/auth/login",
          "POST /api/auth/logout",
          "GET /api/auth/session",
          "frontend/lib/api/auth.ts",
        ],
        operations: ["login", "logout", "validateSession", "refreshSession", "revokeSession"],
        events: ["session.created", "session.revoked"],
        permissions: ["platform:authenticated", "platform:own_session"],
        dataOwnership: "Platform users and sessions (no business data).",
        dependencies: ["api-persistence-infrastructure", "tenant-organizations"],
        extensionPoints: ["OIDC/identity providers through platform auth configuration"],
        reuseLimitations: [
          "Platform accounts represent operators, not business entities such as customers or clinicians.",
          "Business role semantics must not be encoded into platform authentication records.",
        ],
      },
      implementations: [
        ["backend/internal/identity/service/session.go", "service", "Service"],
        ["backend/internal/platform/auth/session.go", "service", "SessionStore"],
        ["backend/internal/platform/auth/middleware.go", "service", "Middleware"],
        ["frontend/lib/api/auth.ts", "contract", "authApi"],
        ["frontend/app/(auth)/login/page.tsx", "route", "LoginPage"],
      ],
    }),
    capability({
      id: "user-lifecycle",
      name: "User lifecycle and membership",
      responsibility: "Invite, register, deactivate and profile platform users within organizations.",
      category: "platform",
      protected: false,
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["POST /api/auth/register", "POST /api/orgs/{orgId}/members", "frontend/lib/api/members.ts"],
        operations: ["inviteUser", "registerUser", "updateProfile", "deactivateMember"],
        events: ["member.invited", "member.deactivated"],
        permissions: ["org:manage_members", "user:edit_profile"],
        dataOwnership: "User profiles and organization membership records.",
        dependencies: ["identity-and-sessions", "tenant-organizations"],
        extensionPoints: ["organization membership roles"],
        reuseLimitations: [
          "Membership records must not be repurposed as domain actors (for example clients or suppliers).",
          "Custom role models must live in the business domain and map to platform permissions explicitly.",
        ],
      },
      implementations: [
        ["backend/internal/identity/domain/user.go", "domain", "User"],
        ["backend/internal/identity/service/register.go", "service", "Register"],
        ["backend/internal/identity/http/handlers.go", "service", "Handlers"],
        ["frontend/lib/api/members.ts", "contract", "membersApi"],
        ["frontend/app/(app)/orgs/[orgId]/settings/page.tsx", "route", "OrgSettingsPage"],
      ],
    }),
    capability({
      id: "tenant-organizations",
      name: "Organizations and tenant isolation",
      responsibility: "Organization records, membership authorization and organization-scoped API access.",
      category: "platform",
      protected: true,
      protectedInvariants: ["tenant_isolation", "authentication_authorization"],
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["frontend/lib/api/client.ts", "GET /api/orgs/{orgId}", "POST /api/orgs/{orgId}/members"],
        operations: ["createOrganization", "authorizeMembership", "scopeRequest"],
        events: ["organization.created", "membership.changed"],
        permissions: ["org:read", "org:manage", "org:authorize"],
        dataOwnership: "Organizations, memberships and tenancy boundaries.",
        dependencies: ["identity-and-sessions", "api-persistence-infrastructure"],
        extensionPoints: ["organization settings"],
        reuseLimitations: [
          "Organization scope is a tenancy boundary, not a business segmentation model.",
          "Business grouping (region, branch, department) must be explicit domain entities.",
        ],
      },
      implementations: [
        ["backend/internal/organizations/domain/org.go", "domain", "Organization"],
        ["backend/internal/organizations/service/org_service.go", "service", "OrgService"],
        ["backend/internal/platform/authz/policy.go", "service", "Policy"],
        ["backend/internal/platform/access/access.go", "service", "Access"],
        ["frontend/lib/api/client.ts", "contract", "ApiClient"],
        ["frontend/lib/api/orgs.ts", "contract", "orgsApi"],
      ],
    }),
    capability({
      id: "api-persistence-infrastructure",
      name: "API and persistence infrastructure",
      responsibility: "HTTP middleware, database access, migrations and shared API client plumbing.",
      category: "platform",
      protected: true,
      protectedInvariants: ["shared_infrastructure_contracts", "data_security_integrity"],
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["backend/cmd/api/main.go", "backend/internal/platform/db/db.go", "frontend/lib/api/config.ts"],
        operations: ["openDatabase", "runMigrations", "handleHttpRequest", "normalizeApiResponse"],
        events: [],
        permissions: ["platform:internal"],
        dataOwnership: "Database connectivity, migration history and HTTP transport.",
        dependencies: [],
        extensionPoints: ["new tables through append-only migrations"],
        reuseLimitations: [
          "Generated business modules must use the platform API/persistence boundary; presentation components must not query the database directly.",
          "Protected migration history stays append-only.",
        ],
      },
      implementations: [
        ["backend/cmd/api/main.go", "service", "main"],
        ["backend/internal/platform/db/db.go", "service", "DB"],
        ["backend/internal/platform/db/migrate.go", "service", "Migrate"],
        ["backend/internal/platform/http/middleware.go", "service", "Middleware"],
        ["frontend/lib/api/config.ts", "contract", "apiConfig"],
        ["frontend/lib/api/normalize.ts", "contract", "normalize"],
      ],
    }),
    capability({
      id: "app-spec-runtime",
      name: "App Spec v1 runtime",
      responsibility:
        "Declarative App Spec validation, persistence, records CRUD, workflow transitions, rules/guards/effects and dashboards data.",
      category: "platform",
      protected: true,
      protectedInvariants: ["platform_service_contracts"],
      contractVersion: "1.0.0",
      contract: {
        interfaces: [
          "backend/internal/appspec/validator/validator.go",
          "POST /api/internal/apps/apply",
          "frontend/lib/api/app.ts",
        ],
        operations: ["validateSpec", "applySpec", "listRecords", "createRecord", "transitionRecord", "evaluateRules"],
        events: ["record.created", "record.updated", "record.transitioned"],
        permissions: ["app:read", "app:write", "app:transition"],
        dataOwnership: "Declarative App Spec artifacts and generic app records per organization.",
        dependencies: ["api-persistence-infrastructure", "tenant-organizations"],
        extensionPoints: ["custom frontend routes and components under frontend/** driven by app-spec/app.json"],
        reuseLimitations: [
          "Single status workflow per entity; secondary statuses or hold flags require separate fields/entities or custom frontend logic.",
          "No scheduled triggers, relative date filters, email/SMS notifications or cross-entity computed aggregates in v1.",
          "App Spec v1 roles are fixed platform roles; business role-specific experiences require custom frontend mapping.",
        ],
      },
      implementations: [
        ["backend/internal/appspec/engine/engine.go", "service", "Engine"],
        ["backend/internal/appspec/validator/validator.go", "service", "Validator"],
        ["backend/internal/appspec/http/handlers.go", "service", "Handlers"],
        ["frontend/lib/api/app.ts", "contract", "appApi"],
        ["frontend/lib/app/dashboard.ts", "contract", "dashboard"],
        ["frontend/components/app/entity-view.tsx", "component", "EntityView"],
        ["frontend/app/(app)/orgs/[orgId]/app/page.tsx", "route", "AppPage"],
      ],
    }),
    capability({
      id: "work-item-management",
      name: "Generic work-item management",
      responsibility: "Manage tasks, assignees, due dates, statuses and task views.",
      category: "application",
      protected: false,
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["backend/internal/tasks/service/task_service.go", "frontend/lib/api/tasks.ts"],
        operations: ["createTask", "updateTask", "listTasks", "completeTask"],
        events: ["task.created", "task.completed"],
        permissions: ["tasks:read", "tasks:write"],
        dataOwnership: "Generic task records.",
        dependencies: ["api-persistence-infrastructure", "tenant-organizations"],
        extensionPoints: ["custom fields", "views"],
        reuseLimitations: [
          "Generic task semantics must not be forced onto domain records such as purchase orders, appointments or inspections.",
          "Reuse only as a work-item primitive when the domain genuinely models work items; otherwise introduce domain-specific entities.",
        ],
      },
      implementations: [
        ["backend/internal/tasks/domain/task.go", "domain", "Task"],
        ["backend/internal/tasks/service/task_service.go", "service", "TaskService"],
        ["backend/internal/tasks/repo/task_repo.go", "service", "TaskRepo"],
        ["frontend/components/views/TaskTable.tsx", "component", "TaskTable"],
        ["frontend/lib/api/tasks.ts", "contract", "tasksApi"],
        ["frontend/app/(app)/orgs/[orgId]/tasks/[taskId]/page.tsx", "route", "TaskPage"],
      ],
    }),
    capability({
      id: "collaboration-comments",
      name: "Collaboration and comments",
      responsibility: "Threaded comments and discussion attached to platform records.",
      category: "application",
      protected: false,
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["backend/internal/comments/service/comment_service.go"],
        operations: ["addComment", "listComments", "editComment", "deleteComment"],
        events: ["comment.created"],
        permissions: ["comments:read", "comments:write"],
        dataOwnership: "Comment records attached to platform objects.",
        dependencies: ["api-persistence-infrastructure", "tenant-organizations"],
        extensionPoints: ["attach comments to domain records through platform object references"],
        reuseLimitations: [
          "Comments are discussion records only; business audit notes or clinical notes with retention rules need explicit domain entities.",
        ],
      },
      implementations: [
        ["backend/internal/comments/domain/comment.go", "domain", "Comment"],
        ["backend/internal/comments/service/comment_service.go", "service", "CommentService"],
        ["backend/internal/comments/http/handlers.go", "service", "Handlers"],
        ["backend/internal/comments/repo/comment_repo.go", "service", "CommentRepo"],
      ],
    }),
    capability({
      id: "audit-activity-history",
      name: "Audit and activity history",
      responsibility: "Record and query platform activity events for auditability and recent activity feeds.",
      category: "application",
      protected: false,
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["backend/internal/activity/service/activity_service.go", "frontend/lib/activity.ts"],
        operations: ["recordActivity", "listActivity"],
        events: ["activity.recorded"],
        permissions: ["activity:read"],
        dataOwnership: "Platform activity ledger entries.",
        dependencies: ["api-persistence-infrastructure", "tenant-organizations"],
        extensionPoints: ["domain event metadata in activity records"],
        reuseLimitations: [
          "Generic activity entries do not enforce domain-specific invariants or retention rules.",
          "Business audit requirements requiring immutable domain history need explicit domain event records.",
        ],
      },
      implementations: [
        ["backend/internal/activity/domain/activity.go", "domain", "Activity"],
        ["backend/internal/activity/service/activity_service.go", "service", "ActivityService"],
        ["backend/internal/activity/http/handlers.go", "service", "Handlers"],
        ["frontend/lib/activity.ts", "contract", "activityApi"],
      ],
    }),
    capability({
      id: "visualization-primitives",
      name: "Dashboard visualization primitives",
      responsibility: "Dashboard layout primitives, metrics and report cards over platform records.",
      category: "ui",
      protected: false,
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["frontend/components/app/app-dashboard.tsx", "frontend/lib/api/dashboard.ts"],
        operations: ["renderDashboard", "fetchDashboardSummary", "renderMetricCard"],
        events: [],
        permissions: ["dashboard:read"],
        dataOwnership: "Presentation-only; data owned by domain/platform services.",
        dependencies: ["app-spec-runtime", "api-persistence-infrastructure"],
        extensionPoints: ["App Spec dashboard cards", "custom frontend components"],
        reuseLimitations: [
          "Primitives render supplied metrics; they do not encode business metric definitions.",
          "Relative date windows and computed business KPIs require domain/custom frontend logic.",
        ],
      },
      implementations: [
        ["backend/internal/dashboard/service/dashboard_service.go", "service", "DashboardService"],
        ["backend/internal/dashboard/http/handlers.go", "service", "Handlers"],
        ["frontend/components/app/app-dashboard.tsx", "component", "AppDashboard"],
        ["frontend/components/ui/layout.tsx", "component", "Layout"],
        ["frontend/lib/api/dashboard.ts", "contract", "dashboardApi"],
      ],
    }),
    capability({
      id: "search-infrastructure",
      name: "Search infrastructure",
      responsibility: "Cross-record search query and result presentation primitives.",
      category: "application",
      protected: false,
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["frontend/lib/api/search.ts", "frontend/components/search/search-view.tsx"],
        operations: ["searchRecords", "renderSearchResults"],
        events: [],
        permissions: ["search:read"],
        dataOwnership: "Read-only queries over existing records.",
        dependencies: ["api-persistence-infrastructure", "tenant-organizations"],
        extensionPoints: ["domain-specific search filters in frontend code"],
        reuseLimitations: [
          "Baseline search matches generic record fields; domain-specific matching rules need explicit domain logic.",
        ],
      },
      implementations: [
        ["frontend/lib/api/search.ts", "contract", "searchApi"],
        ["frontend/components/search/search-view.tsx", "component", "SearchView"],
        ["frontend/app/(app)/orgs/[orgId]/search/page.tsx", "route", "SearchPage"],
      ],
    }),
    capability({
      id: "data-table-primitives",
      name: "Data tables and views",
      responsibility: "Tabular/list/board/calendar presentation of records with sorting, filtering and saved views.",
      category: "ui",
      protected: false,
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["frontend/components/views/TaskTable.tsx", "frontend/components/app/entity-views.tsx"],
        operations: ["renderTable", "renderBoard", "renderCalendar", "applyViewFilters"],
        events: [],
        permissions: ["views:read"],
        dataOwnership: "Presentation-only; domain data remains owned by domain services.",
        dependencies: ["api-persistence-infrastructure"],
        extensionPoints: ["App Spec entity views", "custom frontend table components"],
        reuseLimitations: [
          "Generic column/key semantics are presentation-level and must not dictate domain field models.",
        ],
      },
      implementations: [
        ["frontend/components/views/TaskTable.tsx", "component", "TaskTable"],
        ["frontend/components/app/entity-views.tsx", "component", "EntityViews"],
        ["frontend/lib/api/views.ts", "contract", "viewsApi"],
        ["backend/internal/savedviews/service/view_service.go", "service", "ViewService"],
        ["frontend/lib/list-prefs.ts", "contract", "listPrefs"],
      ],
    }),
    capability({
      id: "document-management",
      name: "Document and attachment management",
      responsibility: "Store documents and file attachments; list, upload and retrieve them.",
      category: "application",
      protected: false,
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["backend/internal/documents/service/service.go", "backend/internal/attachments/service/attachment_service.go"],
        operations: ["uploadAttachment", "getAttachment", "createDocument", "listDocuments"],
        events: ["attachment.uploaded", "document.created"],
        permissions: ["documents:read", "documents:write"],
        dataOwnership: "Document and attachment storage records.",
        dependencies: ["api-persistence-infrastructure", "tenant-organizations"],
        extensionPoints: ["domain records referencing stored attachments"],
        reuseLimitations: [
          "Baseline storage does not enforce domain-specific document retention, classification or approval rules.",
        ],
      },
      implementations: [
        ["backend/internal/documents/domain/document.go", "domain", "Document"],
        ["backend/internal/documents/service/service.go", "service", "Service"],
        ["backend/internal/attachments/domain/attachment.go", "domain", "Attachment"],
        ["backend/internal/attachments/service/attachment_service.go", "service", "AttachmentService"],
        ["frontend/lib/api/documents.ts", "contract", "documentsApi"],
        ["frontend/app/(app)/orgs/[orgId]/docs/page.tsx", "route", "DocsPage"],
      ],
    }),
    capability({
      id: "navigation-shell",
      name: "Organization navigation shell",
      responsibility: "Organization-scoped layout, sidebar navigation, route chrome and navigation data.",
      category: "ui",
      protected: false,
      contractVersion: "1.0.0",
      contract: {
        interfaces: ["frontend/components/shell/org-shell.tsx", "frontend/lib/api/navigation.ts"],
        operations: ["renderOrgShell", "renderSidebar", "loadNavigation"],
        events: [],
        permissions: ["navigation:read"],
        dataOwnership: "Presentation shell; no business data ownership.",
        dependencies: ["tenant-organizations", "identity-and-sessions"],
        extensionPoints: ["domain-driven navigation entries and role-specific shells"],
        reuseLimitations: [
          "The baseline shell renders generic navigation; domain-driven information architecture must supply business-specific navigation labels and targets.",
        ],
      },
      implementations: [
        ["frontend/components/shell/org-shell.tsx", "component", "OrgShell"],
        ["frontend/components/shell/sidebar.tsx", "component", "Sidebar"],
        ["frontend/lib/api/navigation.ts", "contract", "navigationApi"],
        ["frontend/app/(app)/orgs/[orgId]/layout.tsx", "route", "OrgLayout"],
      ],
    }),
  ],
};

// ---------------------------------------------------------------------------
// Verification against a pinned baseline tree
// ---------------------------------------------------------------------------

export interface CatalogueVerificationResult {
  ok: boolean;
  baselineMatch: boolean;
  treeSha: string;
  issues: DomainArchitectureIssue[];
  capabilities: Array<{
    id: string;
    status: CapabilityVerificationStatus;
    missingPaths: string[];
  }>;
}

export function verifyCatalogueAgainstTree(
  catalogue: BaselineCapabilityCatalogue,
  tree: { sha: string; paths: Iterable<string> }
): CatalogueVerificationResult {
  const pathSet = new Set<string>();
  for (const p of tree.paths) pathSet.add(normalizePath(p));
  const baselineMatch = tree.sha === catalogue.baselineSha;
  const issues: DomainArchitectureIssue[] = [];
  if (!baselineMatch) {
    issues.push({
      path: "catalogue.baselineSha",
      message: `catalogue.baselineSha: catalogue is pinned to ${catalogue.baselineSha} but verification tree is ${tree.sha}`,
    });
  }
  const capabilities = catalogue.capabilities.map((cap, index) => {
    const missingPaths = cap.implementations
      .map((impl) => impl.path)
      .filter((path) => !pathSet.has(normalizePath(path)));
    let status: CapabilityVerificationStatus;
    if (!baselineMatch) {
      status = "incompatible";
    } else if (missingPaths.length > 0) {
      status = "stale";
      issues.push({
        path: `catalogue.capabilities[${index}].implementations`,
        message: `catalogue.capabilities[${index}] (${cap.id}): ${missingPaths.length} implementation path(s) missing from baseline tree: ${missingPaths.join(", ")}`,
      });
    } else if (cap.implementations.some((impl) => impl.verifiedSha !== tree.sha)) {
      status = "stale";
      issues.push({
        path: `catalogue.capabilities[${index}].implementations`,
        message: `catalogue.capabilities[${index}] (${cap.id}): implementation references were verified against a different baseline SHA`,
      });
    } else {
      status = "verified";
    }
    return { id: cap.id, status, missingPaths };
  });
  return {
    ok: issues.length === 0 && capabilities.every((cap) => cap.status === "verified"),
    baselineMatch,
    treeSha: tree.sha,
    issues,
    capabilities,
  };
}

export function applyCatalogueVerification(
  catalogue: BaselineCapabilityCatalogue,
  result: CatalogueVerificationResult
): BaselineCapabilityCatalogue {
  const byId = new Map(result.capabilities.map((cap) => [cap.id, cap]));
  return {
    ...catalogue,
    capabilities: catalogue.capabilities.map((cap) => {
      const status = byId.get(cap.id)?.status ?? "unverified";
      const missingPaths = byId.get(cap.id)?.missingPaths ?? [];
      return {
        ...cap,
        compatibility: {
          status: status === "verified" ? "current" : status === "incompatible" ? "incompatible" : "stale",
          lastVerifiedSha: result.treeSha,
        },
        verification: {
          status,
          checkedSha: result.treeSha,
          missingPaths,
        },
      };
    }),
  };
}

export interface CatalogueDiffResult {
  compatible: boolean;
  added: string[];
  removed: string[];
  contractVersionChanged: Array<{ id: string; previous: string; next: string }>;
  implementationMoved: Array<{ id: string; addedPaths: string[]; removedPaths: string[] }>;
  breaking: string[];
}

/**
 * Version compatibility check between two catalogue revisions. A capability
 * keeps its identity when implementations move; removing a capability or
 * changing its contract version for the same id is breaking.
 */
export function diffCatalogues(
  previous: BaselineCapabilityCatalogue,
  next: BaselineCapabilityCatalogue
): CatalogueDiffResult {
  const prevById = new Map(previous.capabilities.map((cap) => [cap.id, cap]));
  const nextById = new Map(next.capabilities.map((cap) => [cap.id, cap]));
  const added: string[] = [];
  const removed: string[] = [];
  const contractVersionChanged: Array<{ id: string; previous: string; next: string }> = [];
  const implementationMoved: Array<{ id: string; addedPaths: string[]; removedPaths: string[] }> = [];
  const breaking: string[] = [];
  for (const [id, prev] of prevById) {
    const nextCap = nextById.get(id);
    if (!nextCap) {
      removed.push(id);
      breaking.push(`capability ${id} removed`);
      continue;
    }
    if (prev.contractVersion !== nextCap.contractVersion) {
      contractVersionChanged.push({ id, previous: prev.contractVersion, next: nextCap.contractVersion });
      breaking.push(`capability ${id} contractVersion ${prev.contractVersion} -> ${nextCap.contractVersion}`);
    }
    const prevPaths = new Set(prev.implementations.map((impl) => normalizePath(impl.path)));
    const nextPaths = new Set(nextCap.implementations.map((impl) => normalizePath(impl.path)));
    const addedPaths = [...nextPaths].filter((p) => !prevPaths.has(p)).sort();
    const removedPaths = [...prevPaths].filter((p) => !nextPaths.has(p)).sort();
    if (addedPaths.length > 0 || removedPaths.length > 0) {
      implementationMoved.push({ id, addedPaths, removedPaths });
    }
    if (
      stableDomainJson(prev.contract) !== stableDomainJson(nextCap.contract) &&
      prev.contractVersion === nextCap.contractVersion
    ) {
      breaking.push(`capability ${id} contract changed without bumping contractVersion`);
    }
  }
  for (const id of nextById.keys()) {
    if (!prevById.has(id)) added.push(id);
  }
  return {
    compatible: breaking.length === 0,
    added: added.sort(),
    removed: removed.sort(),
    contractVersionChanged,
    implementationMoved,
    breaking,
  };
}

// ---------------------------------------------------------------------------
// UI composition registry (Layer 1 design-system / composition contracts)
// ---------------------------------------------------------------------------

export const UI_RENDERERS = ["app_spec", "custom_frontend"] as const;
export type UiRenderer = (typeof UI_RENDERERS)[number];

export interface UiPageArchetype {
  id: string;
  name: string;
  purpose: string;
  allowedSections: string[];
}

export interface UiComponentContract {
  id: string;
  name: string;
  kind: "layout" | "data" | "input" | "navigation" | "feedback";
  renderer: UiRenderer;
  responsibility: string;
  requiredProps: string[];
}

export interface UiLayoutPrimitive {
  id: string;
  name: string;
  description: string;
}

export interface UiInteractionPattern {
  id: string;
  name: string;
  description: string;
}

export interface UiDesignToken {
  name: string;
  description: string;
}

export interface UiCompositionRule {
  parent: string;
  allowedChildren: string[];
}

export interface UiAccessibilityRule {
  id: string;
  requirement: string;
}

export interface UiCompositionRegistry {
  owner: "platform";
  schema: typeof UI_COMPOSITION_REGISTRY_SCHEMA;
  registryVersion: string;
  baselineSha: string;
  pageArchetypes: UiPageArchetype[];
  components: UiComponentContract[];
  layoutPrimitives: UiLayoutPrimitive[];
  interactionPatterns: UiInteractionPattern[];
  designTokens: UiDesignToken[];
  responsiveRules: UiInteractionPattern[];
  accessibility: UiAccessibilityRule[];
  compositionRules: UiCompositionRule[];
}

export interface CompositionRegistryValidationResult {
  ok: boolean;
  issues: DomainArchitectureIssue[];
  registry: UiCompositionRegistry | null;
}

export const UI_COMPOSITION_REGISTRY: UiCompositionRegistry = {
  owner: DOMAIN_ARCHITECTURE_OWNER_PLATFORM,
  schema: UI_COMPOSITION_REGISTRY_SCHEMA,
  registryVersion: UI_COMPOSITION_REGISTRY_VERSION,
  baselineSha: BASELINE_SHA,
  pageArchetypes: [
    {
      id: "overview",
      name: "Overview",
      purpose: "Operational overview page for a bounded context with metrics, queues and recent activity.",
      allowedSections: ["metric_group", "data_table", "list_view", "activity_timeline", "chart_panel"],
    },
    {
      id: "list-workspace",
      name: "List workspace",
      purpose: "Browse, filter and act on a domain entity collection.",
      allowedSections: ["data_table", "list_view", "kanban_board", "calendar_view", "filter_bar", "action_toolbar"],
    },
    {
      id: "detail-workspace",
      name: "Detail workspace",
      purpose: "Inspect and operate on one domain record with related workflow actions.",
      allowedSections: ["detail_panel", "data_table", "activity_timeline", "action_toolbar", "record_form"],
    },
    {
      id: "record-editor",
      name: "Record editor",
      purpose: "Create or edit a domain record through validated forms.",
      allowedSections: ["record_form", "detail_panel", "action_toolbar"],
    },
    {
      id: "settings",
      name: "Settings",
      purpose: "Configure domain and platform settings.",
      allowedSections: ["record_form", "data_table", "action_toolbar"],
    },
    {
      id: "role-landing",
      name: "Role landing",
      purpose: "Landing page composed for a specific domain role's operational workflow.",
      allowedSections: ["metric_group", "list_view", "data_table", "action_toolbar"],
    },
  ],
  components: [
    {
      id: "metric_group",
      name: "Metric group",
      kind: "data",
      renderer: "app_spec",
      responsibility: "Render one or more aggregate metric cards backed by a domain service or App Spec dashboard cards.",
      requiredProps: ["source"],
    },
    {
      id: "data_table",
      name: "Data table",
      kind: "data",
      renderer: "app_spec",
      responsibility: "Render domain records as an App Spec table view.",
      requiredProps: ["source"],
    },
    {
      id: "list_view",
      name: "List view",
      kind: "data",
      renderer: "app_spec",
      responsibility: "Render domain records as a filtered App Spec list view.",
      requiredProps: ["source"],
    },
    {
      id: "kanban_board",
      name: "Kanban board",
      kind: "data",
      renderer: "app_spec",
      responsibility: "Render records grouped by a select/workflow field as an App Spec board view.",
      requiredProps: ["source"],
    },
    {
      id: "calendar_view",
      name: "Calendar view",
      kind: "data",
      renderer: "app_spec",
      responsibility: "Render dated records as an App Spec calendar view.",
      requiredProps: ["source"],
    },
    {
      id: "record_form",
      name: "Record form",
      kind: "input",
      renderer: "app_spec",
      responsibility: "Render a validated form over declared domain entity fields.",
      requiredProps: ["source"],
    },
    {
      id: "activity_timeline",
      name: "Activity timeline",
      kind: "data",
      renderer: "custom_frontend",
      responsibility: "Render chronological domain events or activity history.",
      requiredProps: ["source"],
    },
    {
      id: "chart_panel",
      name: "Chart panel",
      kind: "data",
      renderer: "custom_frontend",
      responsibility: "Render a visual chart for a domain metric.",
      requiredProps: ["source"],
    },
    {
      id: "filter_bar",
      name: "Filter bar",
      kind: "input",
      renderer: "custom_frontend",
      responsibility: "Provide domain-aware filtering controls.",
      requiredProps: ["source"],
    },
    {
      id: "action_toolbar",
      name: "Action toolbar",
      kind: "input",
      renderer: "custom_frontend",
      responsibility: "Expose allowed domain operations for the current role and record state.",
      requiredProps: ["source"],
    },
    {
      id: "detail_panel",
      name: "Detail panel",
      kind: "data",
      renderer: "custom_frontend",
      responsibility: "Render a domain-specific record detail composition.",
      requiredProps: ["source"],
    },
  ],
  layoutPrimitives: [
    { id: "stack", name: "Stack", description: "Vertical flow of sections." },
    { id: "grid", name: "Grid", description: "Responsive multi-column section grid." },
    { id: "split_pane", name: "Split pane", description: "Master/detail split layout." },
    { id: "tabs", name: "Tabs", description: "Grouped sections within one page." },
  ],
  interactionPatterns: [
    { id: "create_edit_record", name: "Create/edit record", description: "Form-based creation and editing with validation feedback." },
    { id: "filter_and_drilldown", name: "Filter and drill down", description: "Narrow a domain collection and open a record or sub-view." },
    { id: "workflow_transition", name: "Workflow transition", description: "Advance a record through allowed domain states." },
    { id: "review_and_approve", name: "Review and approve", description: "Operator reviews a domain object and records a decision." },
  ],
  designTokens: [
    { name: "palette.background", description: "App background color from app.theme." },
    { name: "palette.surface", description: "Card/panel surface color from app.theme." },
    { name: "palette.text", description: "Primary text color from app.theme." },
    { name: "palette.textMuted", description: "Secondary text color from app.theme." },
    { name: "palette.accent", description: "Primary action color from app.theme." },
    { name: "palette.accentForeground", description: "Text on primary action from app.theme." },
    { name: "palette.border", description: "Border color from app.theme." },
    { name: "typography", description: "Typography family setting from app.theme." },
    { name: "density", description: "Spacing density setting from app.theme." },
    { name: "radius", description: "Border radius setting from app.theme." },
  ],
  responsiveRules: [
    { id: "mobile_stack", name: "Mobile stack", description: "Below 640px grid sections collapse to a single column." },
    { id: "tablet_compact", name: "Tablet compact", description: "Below 1024px sidebars collapse and tables allow horizontal scroll." },
    { id: "desktop_full", name: "Desktop full", description: "1024px and above render full navigation and multi-column layouts." },
  ],
  accessibility: [
    { id: "keyboard_operable", requirement: "All interactive controls are reachable and operable with a keyboard." },
    { id: "focus_visible", requirement: "Focus indicators are visible for all interactive elements." },
    { id: "contrast_aa", requirement: "Text and interactive colors meet WCAG AA contrast (>= 4.5:1)." },
    { id: "semantic_headings", requirement: "Pages use a single logical heading hierarchy with landmark regions." },
    { id: "form_labels", requirement: "Every input has an associated label and accessible error messaging." },
  ],
  compositionRules: [
    { parent: "stack", allowedChildren: ["metric_group", "data_table", "list_view", "kanban_board", "calendar_view", "record_form", "activity_timeline", "chart_panel", "filter_bar", "action_toolbar", "detail_panel"] },
    { parent: "grid", allowedChildren: ["metric_group", "data_table", "list_view", "kanban_board", "calendar_view", "record_form", "activity_timeline", "chart_panel", "filter_bar", "action_toolbar", "detail_panel"] },
    { parent: "split_pane", allowedChildren: ["detail_panel", "record_form", "activity_timeline", "action_toolbar", "data_table", "list_view"] },
    { parent: "tabs", allowedChildren: ["metric_group", "data_table", "list_view", "kanban_board", "calendar_view", "record_form", "activity_timeline", "chart_panel", "filter_bar", "action_toolbar", "detail_panel"] },
  ],
};

export function validateCompositionRegistry(input: unknown): CompositionRegistryValidationResult {
  const issues: DomainArchitectureIssue[] = [];
  if (!isRecord(input)) {
    return {
      ok: false,
      issues: [{ path: "registry", message: "registry: must be an object" }],
      registry: null,
    };
  }
  validateArtifactEnvelope(
    input,
    {
      path: "registry",
      schema: UI_COMPOSITION_REGISTRY_SCHEMA,
      owner: DOMAIN_ARCHITECTURE_OWNER_PLATFORM,
    },
    issues
  );
  const registryVersion = readString(input.registryVersion, "registry.registryVersion", issues, {
    required: true,
    max: 40,
  });
  if (registryVersion && registryVersion !== UI_COMPOSITION_REGISTRY_VERSION) {
    issues.push({
      path: "registry.registryVersion",
      message: `registry.registryVersion: unsupported version ${JSON.stringify(registryVersion)}`,
    });
  }
  const baselineSha = readString(input.baselineSha, "registry.baselineSha", issues, { required: true, max: 40 });
  if (baselineSha && !SHA_RE.test(baselineSha)) {
    issues.push({
      path: "registry.baselineSha",
      message: "registry.baselineSha: must be a 40-character lowercase git SHA",
    });
  }
  const arrayOfRecords = (key: string): Array<{ raw: Record<string, unknown>; path: string; index: number }> => {
    const value = input[key];
    if (!Array.isArray(value)) {
      issues.push({ path: `registry.${key}`, message: `registry.${key}: must be an array` });
      return [];
    }
    return value.map((raw, index) => {
      const path = `registry.${key}[${index}]`;
      if (!isRecord(raw)) {
        issues.push({ path, message: `${path}: must be an object` });
        return { raw: {}, path, index };
      }
      return { raw, path, index };
    });
  };
  const components: UiComponentContract[] = [];
  const componentIds: string[] = [];
  for (const { raw, path } of arrayOfRecords("components")) {
    checkAllowedKeys(raw, path, ["id", "name", "kind", "renderer", "responsibility", "requiredProps"], issues);
    const id = readSlug(raw.id, `${path}.id`, issues);
    componentIds.push(id);
    components.push({
      id,
      name: readString(raw.name, `${path}.name`, issues, { required: true, max: 200 }),
      kind:
        readEnum(raw.kind, ["layout", "data", "input", "navigation", "feedback"] as const, `${path}.kind`, issues) ??
        "data",
      renderer: readEnum(raw.renderer, UI_RENDERERS, `${path}.renderer`, issues) ?? "custom_frontend",
      responsibility: readString(raw.responsibility, `${path}.responsibility`, issues, { required: true, max: 500 }),
      requiredProps: readStringArray(raw.requiredProps ?? [], `${path}.requiredProps`, issues, {
        maxItems: 20,
        itemMax: 80,
      }),
    });
  }
  duplicateIds(componentIds, "registry.components", issues);
  const layoutIds: string[] = [];
  const layoutPrimitives: UiLayoutPrimitive[] = [];
  for (const { raw, path } of arrayOfRecords("layoutPrimitives")) {
    checkAllowedKeys(raw, path, ["id", "name", "description"], issues);
    const id = readSlug(raw.id, `${path}.id`, issues);
    layoutIds.push(id);
    layoutPrimitives.push({
      id,
      name: readString(raw.name, `${path}.name`, issues, { required: true, max: 200 }),
      description: readString(raw.description, `${path}.description`, issues, { required: true, max: 500 }),
    });
  }
  duplicateIds(layoutIds, "registry.layoutPrimitives", issues);
  const allSectionIds = new Set([...componentIds, ...layoutIds]);
  const sectionRef = (value: unknown, path: string): string => {
    const id = readSlug(value, path, issues);
    if (id && !allSectionIds.has(id)) {
      issues.push({ path, message: `${path}: unknown component/layout id ${JSON.stringify(id)}` });
    }
    return id;
  };
  const pageArchetypes: UiPageArchetype[] = [];
  const archetypeIds: string[] = [];
  for (const { raw, path } of arrayOfRecords("pageArchetypes")) {
    checkAllowedKeys(raw, path, ["id", "name", "purpose", "allowedSections"], issues);
    const id = readSlug(raw.id, `${path}.id`, issues);
    archetypeIds.push(id);
    const allowedSections = readStringArray(raw.allowedSections, `${path}.allowedSections`, issues, {
      required: true,
      maxItems: 40,
      itemMax: 80,
    });
    allowedSections.forEach((section, idx) => {
      if (!allSectionIds.has(section)) {
        issues.push({
          path: `${path}.allowedSections[${idx}]`,
          message: `${path}.allowedSections[${idx}]: unknown component/layout id ${JSON.stringify(section)}`,
        });
      }
    });
    pageArchetypes.push({
      id,
      name: readString(raw.name, `${path}.name`, issues, { required: true, max: 200 }),
      purpose: readString(raw.purpose, `${path}.purpose`, issues, { required: true, max: 500 }),
      allowedSections,
    });
  }
  duplicateIds(archetypeIds, "registry.pageArchetypes", issues);
  const readNamed = <T extends { id: string; name: string; description: string }>(
    key: string,
    fields: string[]
  ): T[] => {
    const out: T[] = [];
    const ids: string[] = [];
    for (const { raw, path } of arrayOfRecords(key)) {
      checkAllowedKeys(raw, path, fields, issues);
      const id = readSlug(raw.id, `${path}.id`, issues);
      ids.push(id);
      out.push({
        id,
        name: readString(raw.name, `${path}.name`, issues, { required: true, max: 200 }),
        description: readString(raw.description, `${path}.description`, issues, { required: true, max: 500 }),
      } as T);
    }
    duplicateIds(ids, `registry.${key}`, issues);
    return out;
  };
  const interactionPatterns = readNamed<UiInteractionPattern>("interactionPatterns", ["id", "name", "description"]);
  const responsiveRules = readNamed<UiInteractionPattern>("responsiveRules", ["id", "name", "description"]);
  const designTokens: UiDesignToken[] = [];
  for (const { raw, path } of arrayOfRecords("designTokens")) {
    checkAllowedKeys(raw, path, ["name", "description"], issues);
    designTokens.push({
      name: readString(raw.name, `${path}.name`, issues, { required: true, max: 120 }),
      description: readString(raw.description, `${path}.description`, issues, { required: true, max: 300 }),
    });
  }
  const accessibility: UiAccessibilityRule[] = [];
  const accessibilityIds: string[] = [];
  for (const { raw, path } of arrayOfRecords("accessibility")) {
    checkAllowedKeys(raw, path, ["id", "requirement"], issues);
    const id = readSlug(raw.id, `${path}.id`, issues);
    accessibilityIds.push(id);
    accessibility.push({
      id,
      requirement: readString(raw.requirement, `${path}.requirement`, issues, { required: true, max: 500 }),
    });
  }
  duplicateIds(accessibilityIds, "registry.accessibility", issues);
  const compositionRules: UiCompositionRule[] = [];
  for (const { raw, path } of arrayOfRecords("compositionRules")) {
    checkAllowedKeys(raw, path, ["parent", "allowedChildren"], issues);
    const parent = readSlug(raw.parent, `${path}.parent`, issues);
    if (parent && !allSectionIds.has(parent)) {
      issues.push({ path: `${path}.parent`, message: `${path}.parent: unknown component/layout id ${JSON.stringify(parent)}` });
    }
    const children = readStringArray(raw.allowedChildren, `${path}.allowedChildren`, issues, {
      required: true,
      maxItems: 40,
      itemMax: 80,
    });
    children.forEach((child, idx) => {
      if (!allSectionIds.has(child)) {
        issues.push({
          path: `${path}.allowedChildren[${idx}]`,
          message: `${path}.allowedChildren[${idx}]: unknown component/layout id ${JSON.stringify(child)}`,
        });
      }
    });
    compositionRules.push({ parent, allowedChildren: children });
  }
  if (issues.length > 0) return { ok: false, issues, registry: null };
  return {
    ok: true,
    issues: [],
    registry: {
      owner: DOMAIN_ARCHITECTURE_OWNER_PLATFORM,
      schema: UI_COMPOSITION_REGISTRY_SCHEMA,
      registryVersion,
      baselineSha,
      pageArchetypes,
      components,
      layoutPrimitives,
      interactionPatterns,
      designTokens,
      responsiveRules,
      accessibility,
      compositionRules,
    },
  };
}
