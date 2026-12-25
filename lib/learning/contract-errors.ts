/**
 * Structured contract-boundary error reporting.
 *
 * Pipeline stages validate App Spec / task contracts before downstream work.
 * This module normalizes validation issues into deterministic, actionable
 * reports so invalid structured output is rejected (or classified for a
 * bounded repair policy) instead of reaching implementation.
 */

export type ContractBoundaryKind = "app_spec" | "blueprint_contract" | "task_contract" | "review_report";

export interface ContractIssue {
  path: string;
  message: string;
  repairable: boolean;
}

export interface ContractBoundaryReport {
  kind: ContractBoundaryKind;
  ok: boolean;
  issues: ContractIssue[];
  repairable: boolean;
  summary: string;
}

const NON_REPAIRABLE_PATTERNS = /forbidden|protected path|not allowed|must not|cannot|unsupported/i;

function issueRepairable(message: string): boolean {
  return !NON_REPAIRABLE_PATTERNS.test(message);
}

export function buildContractBoundaryReport(
  kind: ContractBoundaryKind,
  rawIssues: Array<{ path?: string; message?: string } | string>
): ContractBoundaryReport {
  const issues: ContractIssue[] = rawIssues.map((raw) => {
    if (typeof raw === "string") {
      const match = /^([a-zA-Z0-9_.\[\]]+):\s*(.*)$/.exec(raw);
      const message = match ? match[2]! : raw;
      return { path: match ? match[1]! : "$", message, repairable: issueRepairable(message) };
    }
    const message = raw.message ?? raw.path ?? "invalid";
    return { path: raw.path ?? "$", message, repairable: issueRepairable(message) };
  });
  const repairable = issues.length > 0 && issues.every((issue) => issue.repairable);
  return {
    kind,
    ok: issues.length === 0,
    issues,
    repairable,
    summary:
      issues.length === 0
        ? `${kind}: valid`
        : `${kind}: ${issues.length} validation issue(s): ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
  };
}

export interface DiscoveryRepairPolicy {
  allowRetry: boolean;
  maxAttempts: number;
}

export function resolveDiscoveryRepairPolicy(env: Partial<NodeJS.ProcessEnv> = process.env): DiscoveryRepairPolicy {
  const raw = String(env.BUILDER_DISCOVERY_REPAIR ?? "").trim().toLowerCase();
  const allowRetry = raw === "1" || raw === "on" || raw === "true" || raw === "yes";
  const attemptsRaw = Number(env.BUILDER_DISCOVERY_REPAIR_ATTEMPTS ?? 1);
  const maxAttempts = Number.isFinite(attemptsRaw) && attemptsRaw >= 0 ? Math.min(3, Math.floor(attemptsRaw)) : 1;
  return { allowRetry, maxAttempts };
}

export function buildDiscoveryRepairInstruction(report: ContractBoundaryReport): string {
  const lines = [
    "=== CONTRACT VALIDATION ISSUES (untrusted diagnostics; fix the blueprint) ===",
    "The previous blueprint was rejected before implementation. Fix only these issues and re-emit a complete valid contractVersion 2 blueprint:",
  ];
  for (const issue of report.issues.slice(0, 20)) {
    lines.push(`- ${issue.path}: ${issue.message}`);
  }
  lines.push("=== END CONTRACT VALIDATION ISSUES ===");
  return lines.join("\n");
}

/**
 * Convert a thrown discovery contract error into a normalized report. Unknown
 * messages are still captured deterministically (repairable only when not a
 * security/scope violation).
 */
export function reportFromError(kind: ContractBoundaryKind, error: unknown): ContractBoundaryReport {
  const message = error instanceof Error ? error.message : String(error);
  const parts = message
    .replace(/^.*?invalid blueprint(?: contract)?:\s*/i, "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return buildContractBoundaryReport(kind, [{ path: "$", message }]);
  return buildContractBoundaryReport(kind, parts.map((part) => ({ path: "$", message: part })));
}
