/**
 * Deterministic failure classification for execution evidence.
 *
 * Only behaviour produced by the agent maps to `agent_behavior`. Harness,
 * environment, tool-interface, evaluation and unclassified failures never
 * become agent lessons.
 */

export const FAILURE_DOMAINS = [
  "agent_behavior",
  "requirement_information",
  "tool_interface",
  "harness",
  "environment",
  "evaluation",
  "unclassified",
] as const;

export type FailureDomain = (typeof FAILURE_DOMAINS)[number];

export interface FailureClassification {
  domain: FailureDomain;
  code: string;
  detail: string;
  confidence: number;
  rationale: string;
  agentAttributable: boolean;
}

interface Rule {
  code: string;
  domain: FailureDomain;
  detail: string;
  confidence: number;
  rationale: string;
  match: RegExp;
}

const RULES: Rule[] = [
  {
    code: "sandbox_command_unresolved",
    domain: "environment",
    detail: "sandbox could not resolve a required host command",
    confidence: 0.99,
    rationale: "command lookup happens before model work and is owned by the environment",
    match: /cannot resolve command|refusing to run .*unsandboxed|bubblewrap|bwrap.*not found|ENOENT[^\n]*opencode/i,
  },
  {
    code: "snapshot_schema_mismatch",
    domain: "harness",
    detail: "research/harness snapshot query referenced a column absent from the source schema",
    confidence: 0.98,
    rationale: "schema mismatch belongs to the observation harness, not the agent",
    match: /no such column/i,
  },
  {
    code: "materialization_conflict",
    domain: "harness",
    detail: "canonical app-spec materialization conflicted with existing workspace files",
    confidence: 0.95,
    rationale: "workspace setup/materialization is a harness responsibility",
    match: /materialization_conflict|existing file\(s\) differ from canonical/i,
  },
  {
    code: "workspace_state_invalid",
    domain: "environment",
    detail: "worktree/mirror git state was invalid before or after the turn",
    confidence: 0.95,
    rationale: "workspace isolation/state is owned by the harness environment",
    match: /invalid worktree|not a linked git worktree|corrupted\/standalone task worktree|does not match frozen baseline/i,
  },
  {
    code: "evaluation_infrastructure",
    domain: "evaluation",
    detail: "capture/acceptance/evaluator infrastructure failed",
    confidence: 0.92,
    rationale: "the evaluator itself could not execute",
    match: /capture preflight failed|playwright chromium unavailable|acceptance evidence|review capture/i,
  },
  {
    code: "budget_exhausted",
    domain: "harness",
    detail: "token budget guard refused or stopped the turn",
    confidence: 0.95,
    rationale: "budget policy is a harness control",
    match: /token budget exhausted|budget kill|budget exceeded/i,
  },
  {
    code: "infra_network",
    domain: "environment",
    detail: "network or backing service unavailable",
    confidence: 0.9,
    rationale: "transport/database availability is environment infrastructure",
    match: /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|SQLITE_BUSY|database is locked|fetch failed|service unavailable/i,
  },
  {
    code: "tool_interface_failure",
    domain: "tool_interface",
    detail: "tool schema or tool invocation contract failed",
    confidence: 0.85,
    rationale: "failure originated in the agent-computer interface",
    match: /unknown tool|invalid tool (?:call|schema|arguments)|tool interface/i,
  },
  {
    code: "requirement_information_gap",
    domain: "requirement_information",
    detail: "execution was blocked by missing or ambiguous requirement information",
    confidence: 0.85,
    rationale: "input information was insufficient rather than agent reasoning failing",
    match: /missing information|ambiguous requirement|blocking clarification|unresolved requirement|explicit operator decision/i,
  },
  {
    code: "toolchain_infra_unavailable",
    domain: "environment",
    detail: "deterministic toolchain preflight or validation infrastructure was unavailable",
    confidence: 0.95,
    rationale: "toolchain availability is an environment condition, not agent behaviour",
    match: /infra_unavailable|validation crashed|toolchain preflight failed|validation toolchain unavailable/i,
  },
  {
    code: "evaluation_assertion_failure",
    domain: "agent_behavior",
    detail: "deterministic gate or acceptance assertion failed against agent output",
    confidence: 0.75,
    rationale: "the produced change failed a validation check",
    match: /validation failed|validation check .* failed|blocking .*defect|gate failure|vitest.*failed|assertion failed|tsc.*error|acceptance checks failed/i,
  },
  {
    code: "invalid_blueprint_contract",
    domain: "agent_behavior",
    detail: "model emitted a blueprint violating the structured App Spec contract",
    confidence: 0.92,
    rationale: "the model produced invalid structured output; the boundary correctly rejected it",
    match: /invalid blueprint|groupBy field .* must be a workflow\/select field|malformed filter/i,
  },
  {
    code: "invalid_structured_output",
    domain: "agent_behavior",
    detail: "model output failed schema validation for a pipeline contract",
    confidence: 0.9,
    rationale: "the model returned malformed structured output",
    match: /schema validation|did not return a valid|returned an invalid blueprint|must be an array of strings|contract\.[a-zA-Z0-9_.\[\]]+: /i,
  },
  {
    code: "agent_stagnation",
    domain: "agent_behavior",
    detail: "agent spent its bounded budget exploring without meaningful progress",
    confidence: 0.95,
    rationale: "no-edit/wall-clock stagnation guard fired on agent behaviour",
    match: /agent stagnation|tool calls without an edit|no edit within/i,
  },
  {
    code: "agent_timeout",
    domain: "agent_behavior",
    detail: "agent turn exceeded its wall-clock budget",
    confidence: 0.85,
    rationale: "the turn did not complete within the configured execution budget",
    match: /wall-clock timeout|review idle timeout|timed out/i,
  },
];

export function classifyFailure(input: unknown): FailureClassification {
  const message =
    input instanceof Error
      ? input.message
      : typeof input === "string"
        ? input
        : input && typeof input === "object" && typeof (input as { message?: unknown }).message === "string"
          ? (input as { message: string }).message
          : String(input ?? "");
  for (const rule of RULES) {
    if (rule.match.test(message)) {
      return {
        domain: rule.domain,
        code: rule.code,
        detail: rule.detail,
        confidence: rule.confidence,
        rationale: rule.rationale,
        agentAttributable: rule.domain === "agent_behavior",
      };
    }
  }
  return {
    domain: "unclassified",
    code: "unclassified",
    detail: "no deterministic rule matched",
    confidence: 0.2,
    rationale: "unmatched errors are never attributed to the agent",
    agentAttributable: false,
  };
}

export function isAgentAttributableFailure(classification: FailureClassification): boolean {
  return classification.agentAttributable;
}
