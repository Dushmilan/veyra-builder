import { REQUIRED_ENTRY_POINT_COVERAGE } from "../lib/decision-activation-readiness";
import {
  parseEntryPointsEnv,
  recordShadowDiagnosticsForEntryPoints,
  requireOrganizationId,
} from "../lib/r006-operations";

/**
 * R-006 PD-06 shadow diagnostic runner. Records append-only verdict and
 * reason-class telemetry for an organization/entry point without writing
 * verified state, mutating decisions/authorizations/checkpoints, or starting
 * generation.
 *
 * Usage:
 *   BUILDER_ORG_ID=1 BUILDER_ALL_ENTRY_POINTS=1 \
 *   npx tsx scripts/r006-shadow-diagnostics.ts
 *
 *   BUILDER_ORG_ID=1 BUILDER_ENTRY_POINTS=generateInitialVersion,startIteration \
 *   [BUILDER_REVISION_ID=12] npx tsx scripts/r006-shadow-diagnostics.ts
 */
function main(): void {
  const organizationId = requireOrganizationId(process.env.BUILDER_ORG_ID);
  const rawRevision = process.env.BUILDER_REVISION_ID;
  let revisionId: number | null = null;
  if (rawRevision !== undefined && rawRevision.length > 0) {
    const parsed = Number(rawRevision);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error("BUILDER_REVISION_ID must be a positive integer when provided");
    }
    revisionId = parsed;
  }
  const entryPoints =
    process.env.BUILDER_ALL_ENTRY_POINTS === "1"
      ? [...REQUIRED_ENTRY_POINT_COVERAGE]
      : parseEntryPointsEnv(process.env.BUILDER_ENTRY_POINTS);
  const diagnostics = recordShadowDiagnosticsForEntryPoints({
    organizationId,
    entryPoints,
    revisionId,
  });
  console.log(
    JSON.stringify(
      {
        organizationId,
        revisionId,
        entryPoints,
        diagnosticCount: diagnostics.length,
        diagnostics,
      },
      null,
      2,
    ),
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
