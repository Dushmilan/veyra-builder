import {
  rollbackEnforcement,
  setEnforcementPhase,
  type EnforcementPhase,
} from "../lib/decision-activation";
import { activateStagedEnforcement } from "../lib/decision-activation-readiness";
import {
  getOperatorEnforcementOverview,
  normalizeEntryPointList,
  parseEntryPointsEnv,
  requireOrganizationId,
} from "../lib/r006-operations";

/**
 * R-006 operational enforcement CLI. `status` is read-only; phase-changing
 * commands require an owner session token and BUILDER_CONFIRM_MUTATION=yes.
 *
 * Usage:
 *   BUILDER_ORG_ID=1 npx tsx scripts/r006-enforcement-ops.ts status
 *
 *   BUILDER_ORG_ID=1 BUILDER_OPERATOR_SESSION_TOKEN='...' BUILDER_CONFIRM_MUTATION=yes \
 *   BUILDER_ENTRY_POINTS=generateInitialVersion BUILDER_NOTE='staged activation' \
 *   npx tsx scripts/r006-enforcement-ops.ts activate-staged
 *
 *   BUILDER_ORG_ID=1 BUILDER_OPERATOR_SESSION_TOKEN='...' BUILDER_CONFIRM_MUTATION=yes \
 *   BUILDER_ENTRY_POINT=generateInitialVersion BUILDER_PHASE=enforce \
 *   npx tsx scripts/r006-enforcement-ops.ts set-phase
 *
 *   BUILDER_ORG_ID=1 BUILDER_OPERATOR_SESSION_TOKEN='...' BUILDER_CONFIRM_MUTATION=yes \
 *   BUILDER_ENTRY_POINT=generateInitialVersion npx tsx scripts/r006-enforcement-ops.ts rollback
 */
const ENFORCEMENT_PHASES: readonly EnforcementPhase[] = [
  "inactive",
  "shadow",
  "enforce",
  "rolled_back",
];

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function mutationInput(): { sessionToken: string; note?: string } {
  if (process.env.BUILDER_CONFIRM_MUTATION !== "yes") {
    throw new Error("set BUILDER_CONFIRM_MUTATION=yes to run a phase-changing command");
  }
  const note = process.env.BUILDER_NOTE;
  return {
    sessionToken: requiredEnv("BUILDER_OPERATOR_SESSION_TOKEN"),
    ...(note ? { note } : {}),
  };
}

function main(): void {
  const command = process.argv[2] ?? "status";
  const organizationId = requireOrganizationId(process.env.BUILDER_ORG_ID);

  if (command === "status") {
    const overview = getOperatorEnforcementOverview(organizationId);
    console.log(JSON.stringify(overview, null, 2));
    return;
  }
  if (command === "set-phase") {
    const entryPoint = normalizeEntryPointList([requiredEnv("BUILDER_ENTRY_POINT")])[0];
    const phase = requiredEnv("BUILDER_PHASE") as EnforcementPhase;
    if (!ENFORCEMENT_PHASES.includes(phase)) {
      throw new Error(
        `BUILDER_PHASE must be one of ${ENFORCEMENT_PHASES.join(", ")}`,
      );
    }
    const input = mutationInput();
    const scope = setEnforcementPhase({
      organizationId,
      entryPoint,
      phase,
      sessionToken: input.sessionToken,
      ...(input.note ? { note: input.note } : {}),
    });
    console.log(JSON.stringify(scope, null, 2));
    return;
  }
  if (command === "activate-staged") {
    const entryPoints = parseEntryPointsEnv(process.env.BUILDER_ENTRY_POINTS);
    const input = mutationInput();
    const scopes = activateStagedEnforcement({
      organizationId,
      entryPoints,
      sessionToken: input.sessionToken,
      ...(input.note ? { note: input.note } : {}),
    });
    console.log(JSON.stringify({ organizationId, entryPoints, scopes }, null, 2));
    return;
  }
  if (command === "rollback") {
    const entryPoint = normalizeEntryPointList([requiredEnv("BUILDER_ENTRY_POINT")])[0];
    const input = mutationInput();
    const scope = rollbackEnforcement(
      organizationId,
      entryPoint,
      input.sessionToken,
      input.note,
    );
    console.log(JSON.stringify(scope, null, 2));
    return;
  }
  throw new Error(
    "usage: r006-enforcement-ops.ts status|set-phase|activate-staged|rollback",
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
