import type {
  BrowserObservation,
  BrowserActorSession,
  InteractionEvent,
} from "./browser-executor";
import type { ScenarioActor, SimulationRole } from "./contracts";

export const SIMULATION_MAX_STEPS = 12;

export interface SimulationContext {
  role: SimulationRole;
  task: string;
  actor: Pick<ScenarioActor, "role" | "permissions">;
  observation: BrowserObservation;
  history: SimulationHistoryEntry[];
  remainingSteps: number;
}

export interface SimulationHistoryEntry {
  tool: string;
  status: "ok" | "failed" | "rejected";
  detail?: string;
}

export type SimulationToolCall =
  | { tool: "observe" }
  | { tool: "navigate"; target: { navigation?: string; name?: string; path?: string } }
  | { tool: "activate"; target: { role?: string; name?: string; label?: string; text?: string } }
  | { tool: "fill"; target: { role?: string; name?: string; label?: string }; value: string }
  | { tool: "select"; target: { role?: string; name?: string; label?: string }; value: string }
  | { tool: "finish"; summary: string };

export interface SimulationDecision {
  toolCall: SimulationToolCall;
  usage?: { inputTokens: number; outputTokens: number };
}

/**
 * Model adapter boundary. A live model receives only SimulationContext and
 * returns a tool call. It never receives oracle assertions, scenario files,
 * source code, database handles, or expected outcomes.
 */
export interface SimulationModel {
  readonly modelId: string;
  decide(context: SimulationContext): Promise<SimulationDecision>;
}

export interface SimulationRunResult {
  completed: boolean;
  summary: string | null;
  steps: number;
  rejectedToolCalls: number;
  inputTokens: number;
  outputTokens: number;
  events: InteractionEvent[];
  history: SimulationHistoryEntry[];
}

const ROLE_ALLOWED_TOOLS: Record<Exclude<SimulationRole, "independent_evaluator">, Set<SimulationToolCall["tool"]>> = {
  business_operator: new Set(["observe", "navigate", "activate", "fill", "select", "finish"]),
  domain_specialist: new Set(["observe", "navigate", "finish"]),
  end_user: new Set(["observe", "navigate", "activate", "fill", "select", "finish"]),
  exception_tester: new Set(["observe", "navigate", "activate", "fill", "select", "finish"]),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Execute a model-directed interaction. Completion is a claim recorded for
 * evidence only; acceptance is decided later by the independent evaluator.
 */
export async function runSimulatedUser(input: {
  session: BrowserActorSession;
  actor: ScenarioActor;
  role: SimulationRole;
  task: string;
  model: SimulationModel;
  maxSteps?: number;
  screenshot?: () => Promise<void>;
}): Promise<SimulationRunResult> {
  const maxSteps = Math.max(1, Math.min(input.maxSteps ?? SIMULATION_MAX_STEPS, SIMULATION_MAX_STEPS));
  const history: SimulationHistoryEntry[] = [];
  const events: InteractionEvent[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let rejectedToolCalls = 0;
  let completed = false;
  let summary: string | null = null;

  if (input.role === "independent_evaluator") {
    return {
      completed: false,
      summary: null,
      steps: 0,
      rejectedToolCalls: 1,
      inputTokens: 0,
      outputTokens: 0,
      events,
      history: [{ tool: "browser", status: "rejected", detail: "independent evaluator has no browser authority" }],
    };
  }
  const allowed = ROLE_ALLOWED_TOOLS[input.role];

  for (let step = 0; step < maxSteps; step += 1) {
    const observation = await input.session.observe();
    let decision: SimulationDecision;
    try {
      decision = await input.model.decide({
        role: input.role,
        task: input.task,
        actor: { role: input.actor.role, permissions: [...input.actor.permissions] },
        observation,
        history: [...history],
        remainingSteps: maxSteps - step,
      });
    } catch (error) {
      history.push({
        tool: "model",
        status: "failed",
        detail: error instanceof Error ? error.message : String(error),
      });
      break;
    }
    inputTokens += decision.usage?.inputTokens ?? 0;
    outputTokens += decision.usage?.outputTokens ?? 0;
    const call = decision.toolCall;
    if (!isRecord(call) || typeof call.tool !== "string" || !allowed.has(call.tool as SimulationToolCall["tool"])) {
      rejectedToolCalls += 1;
      history.push({
        tool: typeof call?.tool === "string" ? call.tool : "unknown",
        status: "rejected",
        detail: "tool is not permitted for this simulation role",
      });
      continue;
    }
    if (call.tool === "finish") {
      completed = true;
      summary = typeof call.summary === "string" ? call.summary : "";
      history.push({ tool: "finish", status: "ok", detail: summary.slice(0, 500) });
      break;
    }
    if (call.tool === "observe") {
      history.push({ tool: "observe", status: "ok" });
      if (input.screenshot) await input.screenshot();
      continue;
    }
    const stepId = `agent-${step + 1}`;
    let outcome;
    if (call.tool === "navigate") {
      outcome = await input.session.perform(stepId, {
        type: "navigate",
        target: {
          ...(call.target.path ? { path: call.target.path } : {}),
          ...(call.target.navigation ? { navigation: call.target.navigation } : {}),
          ...(call.target.name ? { name: call.target.name } : {}),
        },
      });
    } else if (call.tool === "activate") {
      outcome = await input.session.perform(stepId, { type: "activate", target: call.target });
    } else if (call.tool === "fill") {
      outcome = await input.session.perform(stepId, { type: "fill", target: call.target, value: call.value });
    } else {
      outcome = await input.session.perform(stepId, { type: "select", target: call.target, value: call.value });
    }
    history.push({
      tool: call.tool,
      status: outcome.ok ? "ok" : "failed",
      ...(outcome.error ? { detail: outcome.error.slice(0, 500) } : {}),
    });
  }

  events.push(...input.session.events());
  return {
    completed,
    summary,
    steps: history.filter((entry) => entry.tool !== "finish" && entry.status !== "rejected").length,
    rejectedToolCalls,
    inputTokens,
    outputTokens,
    events,
    history,
  };
}

/** Deterministic test model; not a production simulated user. */
export class ScriptedSimulationModel implements SimulationModel {
  readonly modelId = "scripted-test-model";
  private index = 0;

  constructor(private readonly script: SimulationToolCall[]) {}

  async decide(): Promise<SimulationDecision> {
    const toolCall = this.script[this.index] ?? { tool: "finish", summary: "script exhausted" };
    this.index += 1;
    return { toolCall };
  }
}
