import { getDb, runMigrations } from "./db";
import {
  listActivationEvents,
  listEnforcementScopes,
  type ActivationEventRecord,
  type EnforcementScope,
} from "./decision-activation";
import {
  assessActivationReadiness,
  getOperatorBacklogVisibility,
  REQUIRED_ENTRY_POINT_COVERAGE,
  type ActivationReadinessReport,
} from "./decision-activation-readiness";
import {
  listShadowDiagnostics,
  runShadowDiagnostic,
  type ShadowDiagnosticRecord,
} from "./decision-shadow";

export interface ShadowDiagnosticBatchInput {
  organizationId: number;
  entryPoints: readonly string[];
  revisionId?: number | null;
  now?: Date;
}

export interface OperatorEnforcementOverview {
  organizationId: number;
  readiness: ActivationReadinessReport;
  backlog: ReturnType<typeof getOperatorBacklogVisibility>;
  scopes: EnforcementScope[];
  activationEvents: ActivationEventRecord[];
  shadowDiagnosticCount: number;
  recentShadowDiagnostics: ShadowDiagnosticRecord[];
}

export function normalizeEntryPointList(entryPoints: readonly string[]): string[] {
  const normalized = [
    ...new Set(
      entryPoints
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0),
    ),
  ];
  if (normalized.length === 0) {
    throw new Error("at least one entry point is required");
  }
  const unknown = normalized.filter(
    (entry) => !(REQUIRED_ENTRY_POINT_COVERAGE as readonly string[]).includes(entry),
  );
  if (unknown.length > 0) {
    throw new Error(`unknown entry point(s): ${unknown.join(", ")}`);
  }
  return normalized;
}

export function parseEntryPointsEnv(raw: string | undefined): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("BUILDER_ENTRY_POINTS is required (comma-separated entry points)");
  }
  return normalizeEntryPointList(raw.split(","));
}

export function requireOrganizationId(raw: string | undefined): number {
  const organizationId = Number(raw);
  if (!Number.isInteger(organizationId) || organizationId <= 0) {
    throw new Error("BUILDER_ORG_ID must be a positive integer");
  }
  return organizationId;
}

function assertOrganizationExists(organizationId: number): void {
  const row = getDb()
    .prepare("SELECT id FROM organizations WHERE id = ?")
    .get(organizationId) as { id: number } | undefined;
  if (!row) throw new Error(`unknown organization id ${organizationId}`);
}

export function recordShadowDiagnosticsForEntryPoints(
  input: ShadowDiagnosticBatchInput,
): ShadowDiagnosticRecord[] {
  runMigrations();
  if (!Number.isInteger(input.organizationId) || input.organizationId <= 0) {
    throw new Error("organizationId must be a positive integer");
  }
  assertOrganizationExists(input.organizationId);
  if (
    input.revisionId !== undefined &&
    input.revisionId !== null &&
    (!Number.isInteger(input.revisionId) || input.revisionId <= 0)
  ) {
    throw new Error("revisionId must be a positive integer when provided");
  }
  const entryPoints = normalizeEntryPointList(input.entryPoints);
  return entryPoints.map(
    (entryPoint) =>
      runShadowDiagnostic({
        organizationId: input.organizationId,
        revisionId: input.revisionId ?? null,
        entryPoint,
        now: input.now,
      }).diagnostic,
  );
}

export function getOperatorEnforcementOverview(
  organizationId: number,
): OperatorEnforcementOverview {
  runMigrations();
  if (!Number.isInteger(organizationId) || organizationId <= 0) {
    throw new Error("organizationId must be a positive integer");
  }
  assertOrganizationExists(organizationId);
  const diagnostics = listShadowDiagnostics(organizationId);
  return {
    organizationId,
    readiness: assessActivationReadiness(organizationId),
    backlog: getOperatorBacklogVisibility(organizationId),
    scopes: listEnforcementScopes(organizationId),
    activationEvents: listActivationEvents(organizationId),
    shadowDiagnosticCount: diagnostics.length,
    recentShadowDiagnostics: diagnostics.slice(-10),
  };
}
