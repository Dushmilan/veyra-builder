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
