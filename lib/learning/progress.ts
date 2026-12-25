/**
 * Semantic progress checkpoints for bounded autonomy.
 *
 * The agent stream exposes tool-call names and observed filesystem mutations.
 * We classify tool names into exploration/planning/mutation/validation and
 * evaluate bounded checkpoints per role. This is observability + recovery
 * guidance; the existing hard stagnation/tool-count guards remain the stop
 * mechanism and are unchanged.
 */

export const PROGRESS_PHASES = ["exploration", "planning", "implementation", "validation", "blocked"] as const;
export type ProgressPhase = (typeof PROGRESS_PHASES)[number];

export interface ProgressSignals {
  toolCalls: number;
  readCalls: number;
  searchCalls: number;
  execCalls: number;
  editToolCalls: number;
  mutationEvents: number;
  firstEditMs: number | null;
  firstMutationMs: number | null;
  validationCalls: number;
  planArtifactPresent: boolean;
}

export interface ProgressPolicy {
  maxReadCalls: number;
  maxSearchCalls: number;
  requireMutationForImplement: boolean;
}

export interface ProgressCheckpoint {
  phase: ProgressPhase;
  signals: ProgressSignals;
  stuck: boolean;
  reason: string | null;
  recoveryHint: string | null;
}

export function classifyToolName(name: string): "read" | "search" | "edit" | "exec" | "validation" | "other" {
  const lower = name.toLowerCase();
  if (/vitest|pytest|jest|tsc|typecheck|test|check|validate/.test(lower)) return "validation";
  if (/edit|write|patch|create|replace|apply/.test(lower)) return "edit";
  if (/grep|glob|search|find|list|ls\b|ripgrep/.test(lower)) return "search";
  if (/read|view|cat|open|inspect/.test(lower)) return "read";
  if (/bash|shell|exec|command|run/.test(lower)) return "exec";
  return "other";
}

export function emptyProgressSignals(): ProgressSignals {
  return {
    toolCalls: 0,
    readCalls: 0,
    searchCalls: 0,
    execCalls: 0,
    editToolCalls: 0,
    mutationEvents: 0,
    firstEditMs: null,
    firstMutationMs: null,
    validationCalls: 0,
    planArtifactPresent: false,
  };
}

export function resolveProgressPolicy(
  role: string,
  env: Partial<NodeJS.ProcessEnv> = process.env
): ProgressPolicy {
  const parse = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  };
  return {
    maxReadCalls: parse("BUILDER_PROGRESS_MAX_READS", role === "implement" ? 60 : 40),
    maxSearchCalls: parse("BUILDER_PROGRESS_MAX_SEARCHES", role === "implement" ? 30 : 20),
    requireMutationForImplement: role === "implement",
  };
}

export function evaluateProgress(signals: ProgressSignals, policy: ProgressPolicy): ProgressCheckpoint {
  if (signals.validationCalls > 0 && signals.mutationEvents > 0) {
    return { phase: "validation", signals, stuck: false, reason: null, recoveryHint: null };
  }
  if (signals.mutationEvents > 0 || signals.editToolCalls > 0) {
    return { phase: "implementation", signals, stuck: false, reason: null, recoveryHint: null };
  }
  if (signals.planArtifactPresent) {
    return { phase: "planning", signals, stuck: false, reason: null, recoveryHint: null };
  }
  const stuckByReads = policy.maxReadCalls > 0 && signals.readCalls > policy.maxReadCalls;
  const stuckBySearches = policy.maxSearchCalls > 0 && signals.searchCalls > policy.maxSearchCalls;
  if (stuckByReads || stuckBySearches) {
    return {
      phase: "blocked",
      signals,
      stuck: true,
      reason: stuckBySearches
        ? `search budget exceeded (${signals.searchCalls} > ${policy.maxSearchCalls}) without mutation progress`
        : `read budget exceeded (${signals.readCalls} > ${policy.maxReadCalls}) without mutation progress`,
      recoveryHint:
        "Stop broad exploration; use the contract scope, identify one affected file and make the smallest in-scope edit, then validate.",
    };
  }
  if (signals.toolCalls === 0) {
    return { phase: "exploration", signals, stuck: false, reason: null, recoveryHint: null };
  }
  return {
    phase: policy.requireMutationForImplement && (signals.readCalls > 0 || signals.searchCalls > 0) ? "planning" : "exploration",
    signals,
    stuck: false,
    reason: null,
    recoveryHint: null,
  };
}

/** Recovery classification used when a bounded-autonomy guard fires. */
export function classifyStagnation(stage: "tool_calls" | "idle_ms", signals: ProgressSignals) {
  const madeNoProgress = signals.mutationEvents === 0 && signals.editToolCalls === 0;
  return {
    stage,
    interpretedAs: madeNoProgress ? "no_mutation_progress" : "slow_or_unsafe_progress",
    recovery: madeNoProgress ? "replan_with_contract_scope_and_edit_early" : "retry_with_explicit_progress_instruction",
    evidence: {
      toolCalls: signals.toolCalls,
      readCalls: signals.readCalls,
      searchCalls: signals.searchCalls,
      editToolCalls: signals.editToolCalls,
      mutationEvents: signals.mutationEvents,
      firstMutationMs: signals.firstMutationMs,
    },
  } as const;
}
