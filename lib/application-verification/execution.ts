import { randomUUID } from "node:crypto";
import type {
  AssertionResult,
  Scenario,
  ScenarioActor,
  ScenarioValidationIssue,
  StateAssertion,
  StateSnapshot,
  UiAssertion,
  VerificationBinding,
  VerificationReport,
} from "./contracts";
import { validateScenario } from "./scenario-validation";
import { evaluateStateAssertions, changedRecords } from "./oracle";
import type { StateConnector } from "./state-connector";
import { EvidenceBundleBuilder, EvidenceIncompleteError, EvidenceStore, type EvidenceManifest, type EvidenceVerification } from "./evidence";
import { evaluateVerification } from "./evaluator";
import type { BrowserActorSession, BrowserActorSessionFactory } from "./browser-executor";
import { runSimulatedUser, type SimulationModel } from "./simulation";

export interface OperationAttemptResult {
  rejected: boolean;
  status?: number;
  detail?: unknown;
}

export interface CandidateEnvironment {
  readonly provider: string;
  readonly environmentId: string;
  readonly organizationId: string;
  readonly datasetIdentity: string;
  attemptOperation(actor: ScenarioActor, operation: string, input: Record<string, unknown>): Promise<OperationAttemptResult>;
  dispose(): Promise<void>;
}

export interface CandidateEnvironmentProvider {
  readonly name: string;
  provision(input: {
    runId: string;
    scenario: Scenario;
    binding: VerificationBinding;
  }): Promise<CandidateEnvironment>;
}

export interface ScenarioRunOptions {
  runId?: string;
  binding: VerificationBinding;
  provider: CandidateEnvironmentProvider;
  connector: StateConnector;
  browserFactory: BrowserActorSessionFactory;
  evidenceStore?: EvidenceStore;
  validationMode?: "execution" | "gate";
  domain?: import("../domain-architecture/domain-model").DomainModel | null;
  simulationModel?: (role: import("./contracts").SimulationRole, stepId: string) => SimulationModel | null;
}

export interface ScenarioRunResult {
  status: "scenario_validation_failed" | "executed";
  runId: string;
  validationIssues: ScenarioValidationIssue[];
  scenario: Scenario | null;
  scenarioDigest: string | null;
  report: VerificationReport | null;
  manifest: EvidenceManifest | null;
  evidenceVerification: EvidenceVerification | null;
  events: Awaited<ReturnType<BrowserActorSession["events"]>>;
}

function entitiesForScenario(scenario: Scenario): string[] {
  const entities = new Set<string>();
  const addAssertion = (assertion: StateAssertion): void => {
    entities.add(assertion.entity);
    if (assertion.kind === "relationship") entities.add(assertion.targetEntity);
  };
  scenario.expectedState.forEach(addAssertion);
  (scenario.unchangedState ?? []).forEach(addAssertion);
  (scenario.businessInvariants ?? []).forEach((invariant) => addAssertion(invariant.assertion));
  for (const entity of scenario.traceability.domainRefs.entities ?? []) entities.add(entity);
  for (const item of scenario.initialData) {
    for (const entity of item.entities ?? []) entities.add(entity);
  }
  return [...entities].sort();
}

function scenarioStateAssertions(scenario: Scenario): StateAssertion[] {
  return [
    ...scenario.expectedState,
    ...(scenario.unchangedState ?? []),
    ...(scenario.businessInvariants ?? []).map((invariant) => invariant.assertion),
  ];
}

function isUiRejection(message: string | undefined): boolean {
  if (!message) return false;
  return !/no visible semantic target|timeout|locator|strict mode violation|waiting for/i.test(message);
}

function stepIdFromUiAssertion(assertion: UiAssertion): string | null {
  return assertion.stepId ?? null;
}

export async function runScenario(input: {
  scenario: unknown;
  options: ScenarioRunOptions;
}): Promise<ScenarioRunResult> {
  const validation = validateScenario(input.scenario, {
    domain: input.options.domain ?? null,
    mode: input.options.validationMode ?? "execution",
  });
  const runId = input.options.runId ?? `run_${randomUUID().replace(/-/g, "")}`;
  if (!validation.ok || !validation.scenario || !validation.digest) {
    return {
      status: "scenario_validation_failed",
      runId,
      validationIssues: validation.issues,
      scenario: null,
      scenarioDigest: null,
      report: null,
      manifest: null,
      evidenceVerification: null,
      events: [],
    };
  }

  const scenario = validation.scenario;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const store = input.options.evidenceStore ?? new EvidenceStore();
  const assertionResults: AssertionResult[] = [];
  const negativeResults: AssertionResult[] = [];
  const failureClassifications: import("./contracts").FailureClassification[] = [];
  const pendingGaps: string[] = [];
  const stepOutcomes = new Map<
    string,
    { ok: boolean; rejected: boolean; error?: string; operation?: OperationAttemptResult }
  >();
  const actorSessions = new Map<string, BrowserActorSession>();
  const events: ScenarioRunResult["events"] = [];
  let executionStatus: "completed" | "blocked" = "completed";
  let environment: CandidateEnvironment | null = null;
  let environmentMeta = {
    provider: input.options.provider.name,
    environmentId: "unprovisioned",
    datasetIdentity: input.options.binding.datasetIdentity,
  };
  let builder: EvidenceBundleBuilder | null = null;
  let manifest: EvidenceManifest | null = null;
  let evidenceVerification: EvidenceVerification | null = null;

  const openActor = async (actorId: string): Promise<BrowserActorSession> => {
    const existing = actorSessions.get(actorId);
    if (existing) return existing;
    const actor = scenario.actors.find((item) => item.id === actorId);
    if (!actor) throw new Error(`unknown scenario actor ${actorId}`);
    const session = await input.options.browserFactory.open(actor);
    await session.authenticate();
    actorSessions.set(actorId, session);
    return session;
  };

  try {
    environment = await input.options.provider.provision({ runId, scenario, binding: input.options.binding });
    environmentMeta = {
      provider: environment.provider,
      environmentId: environment.environmentId,
      datasetIdentity: environment.datasetIdentity,
    };
    builder = new EvidenceBundleBuilder(store, {
      runId,
      binding: input.options.binding,
      scenario: { id: scenario.id, version: scenario.version, digest: validation.digest },
      environment: environmentMeta,
      startedAt,
    });
    for (const gap of pendingGaps) builder.addGap(gap);

    if (environment.datasetIdentity !== input.options.binding.datasetIdentity) {
      builder.addGap("environment dataset identity does not match the verification binding");
      executionStatus = "blocked";
    }

    const entities = entitiesForScenario(scenario);
    const unsupported = input.options.connector.unsupportedEntities(entities);
    if (unsupported.length > 0) {
      builder.addGap(`state connector does not support entities: ${unsupported.join(", ")}`);
      executionStatus = "blocked";
    }

    let before: StateSnapshot | null = null;
    let after: StateSnapshot | null = null;

    if (executionStatus === "completed") {
      before = await input.options.connector.read(entities, {
        organizationId: environment.organizationId,
        datasetIdentity: environment.datasetIdentity,
      });
      builder.addJson("state_snapshot_before", "before", before);
    }

    if (executionStatus === "completed") {
      for (const step of scenario.steps) {
        const actor = scenario.actors.find((item) => item.id === step.actor)!;
        const action = step.action;

        if (action.type === "attempt_operation") {
          let outcome: OperationAttemptResult;
          try {
            outcome = await environment.attemptOperation(actor, action.operation, action.input ?? {});
          } catch (error) {
            builder.addGap(`operation attempt failed to execute: ${error instanceof Error ? error.message : String(error)}`);
            failureClassifications.push("evaluation_error");
            executionStatus = "blocked";
            break;
          }
          builder.addJson("operation_result", step.id, {
            stepId: step.id,
            actorId: actor.id,
            operation: action.operation,
            rejected: outcome.rejected,
            status: outcome.status ?? null,
            detail: outcome.detail ?? null,
          });
          stepOutcomes.set(step.id, { ok: !outcome.rejected, rejected: outcome.rejected, operation: outcome });
          if (step.expect === "rejected" && !outcome.rejected) {
            assertionResults.push({
              assertionId: `step:${step.id}`,
              kind: "step_execution",
              passed: false,
              description: step.intent,
              detail: { expectedRejection: true, actual: "operation accepted", status: outcome.status ?? null },
            });
          } else if (step.expect !== "rejected" && outcome.rejected) {
            assertionResults.push({
              assertionId: `step:${step.id}`,
              kind: "step_execution",
              passed: false,
              description: step.intent,
              detail: { rejected: true, status: outcome.status ?? null },
            });
          }
          continue;
        }

        if (action.type === "agent_task") {
          const model = input.options.simulationModel?.(action.simulationRole, step.id) ?? null;
          if (!model) {
            builder.addGap(`simulation agent unavailable for step ${step.id}`);
            failureClassifications.push("simulation_agent_failure");
            executionStatus = "blocked";
            break;
          }
          let session: BrowserActorSession;
          try {
            session = await openActor(actor.id);
          } catch (error) {
            builder.addGap(`browser session failed for actor ${actor.id}: ${error instanceof Error ? error.message : String(error)}`);
            failureClassifications.push("browser_infrastructure_failure");
            executionStatus = "blocked";
            break;
          }
          const simulated = await runSimulatedUser({
            session,
            actor,
            role: action.simulationRole,
            task: action.task,
            model,
            maxSteps: action.maxSteps,
          });
          builder.addJson("agent_trace", step.id, {
            role: action.simulationRole,
            task: action.task,
            ...simulated,
          });
          events.push(...simulated.events);
          stepOutcomes.set(step.id, { ok: simulated.completed, rejected: false });
          if (!simulated.completed) {
            failureClassifications.push("simulation_agent_failure");
            executionStatus = "blocked";
            break;
          }
          continue;
        }

        let session: BrowserActorSession;
        try {
          session = await openActor(actor.id);
        } catch (error) {
          builder.addGap(`browser session failed for actor ${actor.id}: ${error instanceof Error ? error.message : String(error)}`);
          failureClassifications.push("browser_infrastructure_failure");
          executionStatus = "blocked";
          break;
        }
        let outcome;
        try {
          outcome = await session.perform(step.id, action);
        } catch (error) {
          builder.addGap(`browser action failed unexpectedly at step ${step.id}: ${error instanceof Error ? error.message : String(error)}`);
          failureClassifications.push("browser_infrastructure_failure");
          executionStatus = "blocked";
          break;
        }
        const rejected = !outcome.ok && step.expect === "rejected" && isUiRejection(outcome.error);
        stepOutcomes.set(step.id, { ok: outcome.ok, rejected, error: outcome.error });
        if (step.expect === "rejected") {
          if (outcome.ok) {
            assertionResults.push({
              assertionId: `step:${step.id}`,
              kind: "step_execution",
              passed: false,
              description: step.intent,
              detail: { expectedRejection: true, actual: "interaction completed" },
            });
            break;
          }
          if (!rejected) {
            builder.addGap(`browser rejection at step ${step.id} could not be distinguished from an interaction failure`);
            executionStatus = "blocked";
            break;
          }
          continue;
        }
        if (!outcome.ok) {
          assertionResults.push({
            assertionId: `step:${step.id}`,
            kind: "step_execution",
            passed: false,
            description: step.intent,
            detail: { error: outcome.error ?? "action failed" },
          });
          break;
        }
        if (step.screenshot !== false) {
          try {
            const png = await session.screenshot();
            builder.addBuffer("screenshot", step.id, png);
          } catch (error) {
            builder.addGap(`screenshot failed after step ${step.id}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }

    if (executionStatus === "completed") {
      for (const ui of scenario.expectedUi ?? []) {
        const targetStep = stepIdFromUiAssertion(ui);
        if (targetStep && !stepOutcomes.has(targetStep)) continue;
        const actorId = targetStep
          ? scenario.steps.find((step) => step.id === targetStep)?.actor
          : scenario.steps[0]?.actor;
        if (!actorId) continue;
        const session = actorSessions.get(actorId);
        if (!session) continue;
        const checked = await session.checkUi(ui);
        assertionResults.push({
          assertionId: ui.id,
          kind: ui.kind,
          passed: checked.passed,
          description: ui.description,
          ...(checked.detail !== undefined ? { detail: checked.detail } : {}),
        });
      }

      for (const condition of scenario.negativeConditions ?? []) {
        const outcome = stepOutcomes.get(condition.stepId);
        if (!outcome) continue;
        const passed = outcome.rejected === true;
        negativeResults.push({
          assertionId: condition.id,
          kind: "negative_condition",
          passed,
          description: condition.description,
          detail: {
            stepId: condition.stepId,
            expectedEnforcement: condition.expectedEnforcement,
            actual: outcome.operation
              ? { rejected: outcome.operation.rejected, status: outcome.operation.status ?? null }
              : { rejected: outcome.rejected, error: outcome.error ?? null },
          },
        });
      }
    }

    if (executionStatus === "completed" && before) {
      after = await input.options.connector.read(entities, {
        organizationId: environment.organizationId,
        datasetIdentity: environment.datasetIdentity,
      });
      builder.addJson("state_snapshot_after", "after", after);
      builder.addJson("state_diff", "before_after", changedRecords(before, after));
      const oracle = evaluateStateAssertions(scenarioStateAssertions(scenario), after, before);
      const oracleRef = builder.addJson("oracle_results", "oracle", oracle);
      for (const result of oracle.results) {
        assertionResults.push({ ...result, evidenceArtifact: oracleRef.id });
      }
    }

    for (const session of actorSessions.values()) {
      events.push(...session.events());
    }
    const diagnostics = [...actorSessions.values()].map((session) => ({
      actorId: session.actor.id,
      ...session.diagnostics(),
    }));
    builder.addJson("interaction_trace", "steps", events);
    builder.addJson("console_errors", "all", diagnostics.flatMap((item) => item.consoleErrors));
    builder.addJson("network_failures", "all", diagnostics.flatMap((item) => item.failedRequests));

    if (
      scenario.evidenceRequirements.some((requirement) => requirement.kind === "accessibility_audit") &&
      executionStatus === "completed"
    ) {
      const session = actorSessions.values().next().value as BrowserActorSession | undefined;
      if (session?.auditAccessibility) {
        try {
          const audit = await session.auditAccessibility();
          builder.addJson("accessibility_audit", "final", audit);
        } catch (error) {
          builder.addGap(
            `accessibility audit failed: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    }

    if (!builder.artifacts.some((artifact) => artifact.kind === "screenshot")) {
      const session = actorSessions.values().next().value as BrowserActorSession | undefined;
      if (session) {
        try {
          builder.addBuffer("screenshot", "final", await session.screenshot());
        } catch (error) {
          builder.addGap(`final screenshot failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  } catch (error) {
    failureClassifications.push("deployment_failure");
    const message = error instanceof Error ? error.message : String(error);
    if (!builder) {
      builder = new EvidenceBundleBuilder(store, {
        runId,
        binding: input.options.binding,
        scenario: { id: scenario.id, version: scenario.version, digest: validation.digest },
        environment: environmentMeta,
        startedAt,
      });
    }
    builder.addGap(`execution blocked: ${message}`);
    executionStatus = "blocked";
  } finally {
    for (const session of actorSessions.values()) await session.close().catch(() => undefined);
    if (environment) {
      try {
        await environment.dispose();
      } catch (error) {
        if (builder) builder.addGap(`environment cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        failureClassifications.push("deployment_failure");
      }
    }
  }

  const finishedAt = new Date().toISOString();
  if (!builder) {
    builder = new EvidenceBundleBuilder(store, {
      runId,
      binding: input.options.binding,
      scenario: { id: scenario.id, version: scenario.version, digest: validation.digest },
      environment: environmentMeta,
      startedAt,
    });
    builder.addGap("verification did not produce an evidence bundle");
  }
  try {
    manifest = builder.seal(finishedAt, scenario.evidenceRequirements);
    evidenceVerification = store.verifyManifest(manifest);
  } catch (error) {
    if (error instanceof EvidenceIncompleteError) {
      manifest = builder.manifest(finishedAt, scenario.evidenceRequirements);
      manifest.gaps = error.gaps;
      store.writeManifest(manifest);
      evidenceVerification = store.verifyManifest(manifest);
    } else {
      builder.addGap(`evidence sealing failed: ${error instanceof Error ? error.message : String(error)}`);
      manifest = builder.manifest(finishedAt, scenario.evidenceRequirements);
      store.writeManifest(manifest);
      evidenceVerification = store.verifyManifest(manifest);
    }
  }

  const report = evaluateVerification({
    runId,
    binding: input.options.binding,
    scenario,
    scenarioDigest: validation.digest,
    scenarioValidation: { ok: true, issues: [] },
    assertionResults,
    negativeResults,
    executionStatus,
    failureClassifications,
    evidenceManifest: manifest,
    evidenceVerification,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, Date.now() - startedMs),
  });

  return {
    status: "executed",
    runId,
    validationIssues: [],
    scenario,
    scenarioDigest: validation.digest,
    report,
    manifest,
    evidenceVerification,
    events,
  };
}
