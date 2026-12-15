export type AgentRole = "plan" | "implement" | "review";

const DEFAULTS: Record<AgentRole, string> = {
  plan: "opencode-go/glm-5.3",
  implement: "opencode-go/muse-ember-1.1-free",
  review: "opencode-go/deepseek-v4.1-flash",
};

const ENV_KEYS: Record<AgentRole, string> = {
  plan: "BUILDER_PLANNER_MODEL",
  implement: "BUILDER_AGENT_MODEL",
  review: "BUILDER_REVIEW_MODEL",
};

export function modelForRole(
  role: AgentRole,
  env: Partial<NodeJS.ProcessEnv> = process.env,
): string {
  const value = env[ENV_KEYS[role]];
  return value ? value : DEFAULTS[role];
}

export function assertModelId(id: string): void {
  if (!/^[^/\s#]+(?:\/[^/\s#]+)+(#[^/\s#]+)?$/.test(id)) {
    throw new Error(`invalid model id ${JSON.stringify(id)}: expected provider/model`);
  }
}

/**
 * Wall-clock defaults per role. Implement gets a longer budget because it may
 * need to run the toolchain after editing; plan/review are bounded read-only
 * turns. Override with BUILDER_<ROLE>_TIMEOUT_MS (or the generic
 * BUILDER_AGENT_TIMEOUT_MS fallback).
 *
 * Defaults:
 *   plan:      5 minutes  (300_000 ms)
 *   implement: 20 minutes (1_200_000 ms)
 *   review:    5 minutes  (300_000 ms)
 */
export const DEFAULT_AGENT_TIMEOUT_MS: Record<AgentRole, number> = {
  plan: 5 * 60_000,
  implement: 20 * 60_000,
  review: 5 * 60_000,
};

const TIMEOUT_ENV_KEYS: Record<AgentRole, string> = {
  plan: "BUILDER_PLAN_TIMEOUT_MS",
  implement: "BUILDER_IMPLEMENT_TIMEOUT_MS",
  review: "BUILDER_REVIEW_TIMEOUT_MS",
};

const FALLBACK_TIMEOUT_ENV_KEY = "BUILDER_AGENT_TIMEOUT_MS";

function parsePositiveTimeoutMs(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) return null;
  const ms = Math.floor(value);
  return ms > 0 ? ms : null;
}

/**
 * Resolve the wall-clock timeout for one agent role. Precedence:
 *   1. BUILDER_PLAN_TIMEOUT_MS / BUILDER_IMPLEMENT_TIMEOUT_MS / BUILDER_REVIEW_TIMEOUT_MS
 *   2. BUILDER_AGENT_TIMEOUT_MS (generic fallback)
 *   3. DEFAULT_AGENT_TIMEOUT_MS[role]
 * Invalid, non-finite, or <=0 values are ignored at each level. An explicit
 * RunAgentArgs.timeoutMs still wins over this resolver.
 */
export function agentTimeoutMs(
  role: AgentRole,
  env: Partial<NodeJS.ProcessEnv> = process.env,
): number {
  return (
    parsePositiveTimeoutMs(env[TIMEOUT_ENV_KEYS[role]]) ??
    parsePositiveTimeoutMs(env[FALLBACK_TIMEOUT_ENV_KEY]) ??
    DEFAULT_AGENT_TIMEOUT_MS[role]
  );
}
