#!/usr/bin/env tsx
import { readFileSync } from "node:fs";
import {
  BASELINE_COMPONENTS,
  BASELINE_REFERENCE_POLICY_VERSION,
  FORBIDDEN_SOLE_EVALUATION_METRICS,
  PROTECTED_INVARIANTS,
  QUALITY_EVALUATION_DIMENSIONS,
  validateArchitectureDecisions,
} from "../lib/architecture-policy";
import {
  approveProtectedChange,
  listArchitectureDecisionRecords,
  listBaselineLineages,
  listProtectedChangeApprovals,
  recordBaselineLineage,
} from "../lib/architecture-decisions-store";
import {
  integrateBaselineUpgrade,
  planBaselineUpgrade,
} from "../lib/baseline-evolution";
import type { ProtectedInvariantId } from "../lib/architecture-policy";

function parseArgs(argv: string[]): { command: string; flags: Map<string, string | boolean> } {
  const [command = "policy", ...rest] = argv;
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { command, flags };
}

function stringFlag(flags: Map<string, string | boolean>, key: string): string {
  const value = flags.get(key);
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`missing required --${key}`);
  }
  return value.trim();
}

function optionalFlag(flags: Map<string, string | boolean>, key: string): string | null {
  const value = flags.get(key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  switch (command) {
    case "policy": {
      print({
        policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
        protectedInvariants: PROTECTED_INVARIANTS,
        baselineComponents: BASELINE_COMPONENTS,
        qualityEvaluationDimensions: QUALITY_EVALUATION_DIMENSIONS,
        forbiddenSoleEvaluationMetrics: FORBIDDEN_SOLE_EVALUATION_METRICS,
      });
      return;
    }
    case "validate": {
      const file = stringFlag(flags, "file");
      const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
      const result = validateArchitectureDecisions(parsed);
      print({ ok: result.ok, issues: result.issues, classifications: result.classifications });
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "approve": {
      const invariants = stringFlag(flags, "invariants")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean) as ProtectedInvariantId[];
      const approval = approveProtectedChange({
        organizationSlug: stringFlag(flags, "slug"),
        decisionKey: stringFlag(flags, "decision"),
        invariants,
        approver: stringFlag(flags, "approver"),
        approverRole: optionalFlag(flags, "role") ?? "owner",
        rationale: stringFlag(flags, "reason"),
      });
      print(approval);
      return;
    }
    case "approvals": {
      const slug = stringFlag(flags, "slug");
      print({
        slug,
        approvals: listProtectedChangeApprovals(slug),
        decisionRecords: listArchitectureDecisionRecords({ slug, limit: 20 }),
      });
      return;
    }
    case "lineage": {
      print(listBaselineLineages(stringFlag(flags, "slug"), 50));
      return;
    }
    case "record-lineage": {
      const source = stringFlag(flags, "source");
      if (source !== "provision" && source !== "upgrade" && source !== "manual") {
        throw new Error("--source must be provision|upgrade|manual");
      }
      const lineage = recordBaselineLineage({
        slug: stringFlag(flags, "slug"),
        baselineRef: optionalFlag(flags, "ref"),
        baselineCommit: optionalFlag(flags, "commit"),
        parentBaselineCommit: optionalFlag(flags, "parent"),
        source,
        note: optionalFlag(flags, "note"),
      });
      print(lineage);
      return;
    }
    case "upgrade-plan": {
      const plan = planBaselineUpgrade({
        worktree: stringFlag(flags, "worktree"),
        targetCommit: stringFlag(flags, "target"),
      });
      print(plan);
      if (!plan.ok) process.exitCode = 1;
      return;
    }
    case "upgrade": {
      const result = integrateBaselineUpgrade({
        worktree: stringFlag(flags, "worktree"),
        targetCommit: stringFlag(flags, "target"),
        keepConflicts: flags.get("keep-conflicts") === true,
      });
      print(result);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    default:
      throw new Error(
        `unknown command ${JSON.stringify(command)}; expected policy|validate|approve|approvals|lineage|record-lineage|upgrade-plan|upgrade`
      );
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
