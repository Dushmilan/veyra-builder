import type {
  AssertionResult,
  FailureClassification,
  Scenario,
  ScenarioValidationIssue,
  VerificationBinding,
  VerificationOutcome,
  VerificationReport,
  VerificationReport as Report,
} from "./contracts";
import { VERIFICATION_REPORT_SCHEMA, VERIFICATION_REPORT_VERSION } from "./contracts";
import type { EvidenceManifest, EvidenceVerification } from "./evidence";

export const APPLICATION_EVALUATOR_VERSION = "application-verifier-1";

export const QUALITY_DIMENSIONS = [
  "domain_fidelity",
  "business_workflow_completion",
  "business_rule_enforcement",
  "data_integrity",
  "role_permission_correctness",
  "user_experience_usability",
  "ui_consistency",
  "accessibility",
  "operational_reliability",
  "security_tenant_isolation",
  "evolution_regression_safety",
] as const;

export type QualityDimension = (typeof QUALITY_DIMENSIONS)[number];

export type DimensionStatus = "pass" | "fail" | "inconclusive" | "not_evaluated";

export interface DimensionAssessment {
  dimension: QualityDimension;
  status: DimensionStatus;
  evidenceRefs: string[];
  note?: string;
}

export interface QualityAssessment {
  dimensions: DimensionAssessment[];
  /** Informational scores must never decide a hard gate. */
  informational: true;
}

const NON_APPLICATION_FAILURES = new Set<FailureClassification>([
  "scenario_validation_failure",
  "build_failure",
  "deployment_failure",
  "browser_infrastructure_failure",
  "simulation_agent_failure",
  "incomplete_evidence",
  "evaluation_error",
]);

const APPLICATION_FAILURES = new Set<FailureClassification>([
  "business_workflow_failure",
  "domain_invariant_failure",
  "ui_usability_failure",
  "security_failure",
]);

export function isHardGateFailure(classification: FailureClassification): boolean {
  return classification === "security_failure" || classification === "domain_invariant_failure";
}

export function scenarioCoverage(scenario: Scenario): Report["coverage"] {
  const stateKinds = new Set([
    "entity_exists",
    "entity_absent",
    "record_count",
    "field_equals",
    "relationship",
    "workflow_state",
    "state_transition",
    "unchanged",
  ]);
  const persisted = [
    ...scenario.expectedState.map((assertion) => assertion.id),
    ...(scenario.unchangedState ?? []).map((assertion) => assertion.id),
    ...(scenario.businessInvariants ?? [])
      .filter((invariant) => stateKinds.has(invariant.assertion.kind))
      .map((invariant) => invariant.assertion.id),
    ...(scenario.traceability.persistedStateAssertionRefs ?? []),
  ];
  return {
    requirements: [...new Set(scenario.traceability.requirementRefs)].sort(),
    entities: [...new Set(scenario.traceability.domainRefs.entities ?? [])].sort(),
    workflows: [...new Set(scenario.traceability.domainRefs.workflows ?? [])].sort(),
    roles: [
      ...new Set([
        ...(scenario.traceability.domainRefs.roles ?? []),
        ...scenario.actors.map((actor) => actor.role),
      ]),
    ].sort(),
    invariants: [...new Set((scenario.businessInvariants ?? []).map((invariant) => invariant.id))].sort(),
    negativeConditions: [...new Set((scenario.negativeConditions ?? []).map((condition) => condition.id))].sort(),
    persistedStateAssertions: [...new Set(persisted)].sort(),
  };
}

export interface VerificationEvaluationInput {
  runId: string;
  binding: VerificationBinding;
  scenario: Scenario;
  scenarioDigest: string;
  scenarioValidation: { ok: boolean; issues: ScenarioValidationIssue[] };
  assertionResults: AssertionResult[];
  negativeResults: AssertionResult[];
  executionStatus: "completed" | "blocked" | "invalid_scenario";
  failureClassifications: FailureClassification[];
  evidenceManifest: EvidenceManifest | null;
  evidenceVerification: EvidenceVerification | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

function hardFailureFor(input: VerificationEvaluationInput, failed: AssertionResult[]): boolean {
  if (failed.length === 0) return false;
  if (input.scenario.severity === "critical") return true;
  const criticalInvariantIds = new Set([
    ...input.scenario.expectedState
      .filter((assertion) => assertion.severity === "critical")
      .map((assertion) => assertion.id),
    ...(input.scenario.businessInvariants ?? [])
      .filter((invariant) => invariant.severity === "critical" || invariant.assertion.severity === "critical")
      .map((invariant) => invariant.assertion.id),
  ]);
  const criticalNegativeIds = new Set(
    (input.scenario.negativeConditions ?? [])
      .filter(
        (condition) =>
          condition.severity === "critical" ||
          condition.kind === "unauthorized_operation" ||
          condition.kind === "cross_tenant_access"
      )
      .map((condition) => condition.id)
  );
  return failed.some(
    (result) => criticalInvariantIds.has(result.assertionId) || criticalNegativeIds.has(result.assertionId)
  );
}

function deriveClassifications(input: VerificationEvaluationInput, failed: AssertionResult[]): FailureClassification[] {
  const classes = new Set<FailureClassification>(input.failureClassifications);
  if (!input.scenarioValidation.ok) classes.add("scenario_validation_failure");
  if (input.executionStatus === "invalid_scenario") classes.add("scenario_validation_failure");
  if (failed.length > 0) {
    for (const result of failed) {
      if (result.kind === "negative_condition") {
        const condition = (input.scenario.negativeConditions ?? []).find(
          (item) => item.id === result.assertionId
        );
        if (
          condition?.kind === "unauthorized_operation" ||
          condition?.kind === "cross_tenant_access"
        ) {
          classes.add("security_failure");
        } else {
          classes.add("business_workflow_failure");
        }
      } else if (result.kind === "step_execution") {
        classes.add("business_workflow_failure");
      } else if (
        result.kind === "visible_text" ||
        result.kind === "hidden_text" ||
        result.kind === "url_contains" ||
        result.kind === "element_visible" ||
        result.kind === "element_hidden"
      ) {
        classes.add("ui_usability_failure");
      } else {
        classes.add("domain_invariant_failure");
      }
    }
  }
  return [...classes].sort();
}

export function evaluateVerification(input: VerificationEvaluationInput): Report {
  const failed = [...input.assertionResults, ...input.negativeResults].filter((result) => !result.passed);
  const evidenceValid = input.evidenceVerification?.valid === true;
  const evidenceSealed = input.evidenceVerification?.sealed === true;
  const evidenceComplete = evidenceValid && evidenceSealed && input.evidenceVerification?.complete === true;
  const classifications = deriveClassifications(input, failed);
  const applicationFailure = failed.length > 0 || classifications.some((item) => APPLICATION_FAILURES.has(item));
  const nonApplicationBlock = classifications.some((item) => NON_APPLICATION_FAILURES.has(item));
  const invalidScenario = !input.scenarioValidation.ok || input.executionStatus === "invalid_scenario";

  let outcome: VerificationOutcome;
  if (invalidScenario) {
    outcome = "inconclusive";
  } else if (applicationFailure) {
    outcome = "failed";
  } else if (
    input.executionStatus !== "completed" ||
    !evidenceComplete ||
    nonApplicationBlock ||
    input.failureClassifications.length > 0
  ) {
    outcome = "inconclusive";
    if (!evidenceComplete && !classifications.includes("incomplete_evidence")) {
      classifications.push("incomplete_evidence");
    }
  } else {
    outcome = "passed";
  }

  const hardFailure = outcome === "failed" && hardFailureFor(input, failed);
  const gaps = [
    ...(input.evidenceManifest?.gaps ?? []),
    ...(input.evidenceVerification?.issues ?? []),
  ];

  return {
    schema: VERIFICATION_REPORT_SCHEMA,
    schemaVersion: VERIFICATION_REPORT_VERSION,
    runId: input.runId,
    binding: input.binding,
    outcome,
    hardFailure,
    scenarioId: input.scenario.id,
    scenarioVersion: input.scenario.version,
    scenarioDigest: input.scenarioDigest,
    scenarioValidation: {
      ok: input.scenarioValidation.ok,
      issueCodes: input.scenarioValidation.issues.map((issue) => issue.code),
    },
    assertions: [...input.assertionResults, ...input.negativeResults],
    failureClassifications: [...new Set(classifications)].sort(),
    coverage: scenarioCoverage(input.scenario),
    evidenceManifestDigest: input.evidenceManifest?.seal?.digest ?? null,
    evidenceComplete,
    evidenceGaps: [...new Set(gaps)],
    sealValid: evidenceValid && evidenceSealed,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    durationMs: input.durationMs,
  };
}

/**
 * Dimensions are reported independently. Their status is derived from
 * evidence-bearing assertion kinds, not from a weighted score that could
 * override a hard failure.
 */
export function assessQuality(input: VerificationEvaluationInput, report: Report): QualityAssessment {
  const results = [...input.assertionResults, ...input.negativeResults];
  const evidence = results.map((result) => result.evidenceArtifact ?? result.assertionId);
  const failedKinds = new Set(results.filter((result) => !result.passed).map((result) => result.kind));
  const has = (kind: string): boolean =>
    results.some((result) => result.kind === kind) || report.failureClassifications.some((item) => item === kind);

  const stateFailure = [...failedKinds].some(
    (kind) =>
      kind === "entity_exists" ||
      kind === "entity_absent" ||
      kind === "record_count" ||
      kind === "field_equals" ||
      kind === "relationship" ||
      kind === "workflow_state" ||
      kind === "state_transition" ||
      kind === "unchanged"
  );
  const uiFailure = [...failedKinds].some(
    (kind) =>
      kind === "visible_text" ||
      kind === "hidden_text" ||
      kind === "url_contains" ||
      kind === "element_visible" ||
      kind === "element_hidden"
  );
  const stepFailure = failedKinds.has("step_execution");
  const securityFailure = report.failureClassifications.includes("security_failure");
  const accessibilityEvidence =
    input.evidenceManifest?.artifacts.some((artifact) => artifact.kind === "accessibility_audit") ?? false;

  const dimension = (
    name: QualityDimension,
    status: DimensionStatus,
    note?: string,
    refs: string[] = []
  ): DimensionAssessment => ({ dimension: name, status, evidenceRefs: refs, ...(note ? { note } : {}) });

  const notEvaluated = (name: QualityDimension, note: string): DimensionAssessment =>
    dimension(name, "not_evaluated", note);

  return {
    informational: true,
    dimensions: [
      dimension(
        "domain_fidelity",
        stateFailure ? "fail" : results.length > 0 ? "pass" : "inconclusive",
        stateFailure ? "persisted business state diverged from declared expectations" : undefined,
        evidence
      ),
      dimension(
        "business_workflow_completion",
        results.length > 0 && !stateFailure && !uiFailure && !stepFailure && !securityFailure
          ? "pass"
          : results.length === 0
            ? "inconclusive"
            : "fail",
        undefined,
        evidence
      ),
      dimension(
        "business_rule_enforcement",
        securityFailure || stateFailure ? "fail" : results.length > 0 ? "pass" : "inconclusive",
        undefined,
        evidence
      ),
      dimension(
        "data_integrity",
        stateFailure ? "fail" : results.length > 0 ? (report.evidenceComplete ? "pass" : "inconclusive") : "inconclusive",
        undefined,
        evidence
      ),
      dimension(
        "role_permission_correctness",
        securityFailure ? "fail" : has("negative_condition") ? "pass" : "not_evaluated",
        has("negative_condition") ? undefined : "no authorization or negative-control assertions were executed",
        evidence
      ),
      notEvaluated("user_experience_usability", "requires human calibration; not inferred from interaction success"),
      notEvaluated("ui_consistency", "requires design-system comparison and human calibration"),
      accessibilityEvidence || has("accessibility")
        ? dimension(
            "accessibility",
            "inconclusive",
            "automated accessibility findings are evidence only, not a complete accessibility verdict",
            evidence
          )
        : notEvaluated("accessibility", "no accessibility evidence collected"),
      report.outcome === "passed"
        ? dimension("operational_reliability", "pass", "single run only; reliability requires repeated runs", evidence)
        : dimension("operational_reliability", report.failureClassifications.includes("browser_infrastructure_failure") ? "inconclusive" : "fail", undefined, evidence),
      securityFailure ? dimension("security_tenant_isolation", "fail", undefined, evidence) : notEvaluated("security_tenant_isolation", "requires explicit role and tenant isolation scenarios"),
      dimension(
        "evolution_regression_safety",
        "not_evaluated",
        "requires baseline and candidate regression comparison",
        evidence
      ),
    ],
  };
}
