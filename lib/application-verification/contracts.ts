/**
 * Versioned contracts for evaluator-owned application verification.
 *
 * Scenario definitions live outside the generated application. They describe
 * business goals and observable outcomes without importing candidate source,
 * React component names, or implementation tests.
 */

export const SCENARIO_SCHEMA = "veyra-application-scenario-1" as const;
export const SCENARIO_SCHEMA_VERSION = 1;
export const VERIFICATION_REPORT_SCHEMA = "veyra-application-verification-report-1" as const;
export const VERIFICATION_REPORT_VERSION = 1;
export const EVIDENCE_MANIFEST_SCHEMA = "veyra-application-verification-evidence-1" as const;

export const SCENARIO_KINDS = [
  "deterministic_browser",
  "agent_browser",
  "multi_step_workflow",
  "negative_adversarial",
  "cross_role",
  "cross_module",
  "regression",
] as const;
export type ScenarioKind = (typeof SCENARIO_KINDS)[number];

export type ScenarioSeverity = "critical" | "high" | "medium" | "low";
export type ExecutionMode = "deterministic" | "agent";

export type SimulationRole =
  | "business_operator"
  | "domain_specialist"
  | "end_user"
  | "exception_tester"
  | "independent_evaluator";

export interface ScenarioActor {
  id: string;
  role: string;
  description?: string;
  permissions: string[];
  /** Environment-specific credential lookup key; never a credential value. */
  credentialRef?: string;
}

export interface ScenarioPrecondition {
  id: string;
  kind: "dataset" | "state" | "capability" | "session";
  description: string;
  ref?: string;
  required?: boolean;
}

export interface InitialDatasetRequirement {
  id: string;
  datasetRef: string;
  description: string;
  entities?: string[];
  required?: boolean;
}

export interface SemanticTarget {
  role?: string;
  name?: string;
  label?: string;
  text?: string;
  navigation?: string;
  path?: string;
}

export type BrowserAction =
  | { type: "navigate"; target: SemanticTarget }
  | { type: "fill"; target: SemanticTarget; value: string }
  | { type: "select"; target: SemanticTarget; value: string }
  | { type: "activate"; target: SemanticTarget }
  | { type: "agent_task"; simulationRole: SimulationRole; task: string; maxSteps?: number }
  | { type: "attempt_operation"; operation: string; input?: Record<string, unknown> };

export interface ScenarioStep {
  id: string;
  actor: string;
  intent: string;
  action: BrowserAction;
  expect?: "completed" | "rejected";
  timeoutMs?: number;
  screenshot?: boolean;
}

export interface StateSubject {
  entity: string;
  match: Record<string, unknown>;
}

export interface EntityExistsAssertion {
  id: string;
  kind: "entity_exists";
  description: string;
  entity: string;
  match: Record<string, unknown>;
  count?: number;
  severity?: ScenarioSeverity;
}

export interface EntityAbsentAssertion {
  id: string;
  kind: "entity_absent";
  description: string;
  entity: string;
  match: Record<string, unknown>;
  severity?: ScenarioSeverity;
}

export interface RecordCountAssertion {
  id: string;
  kind: "record_count";
  description: string;
  entity: string;
  match?: Record<string, unknown>;
  equals: number;
  severity?: ScenarioSeverity;
}

export interface FieldEqualsAssertion {
  id: string;
  kind: "field_equals";
  description: string;
  entity: string;
  match: Record<string, unknown>;
  field: string;
  value: unknown;
  severity?: ScenarioSeverity;
}

export interface RelationshipAssertion {
  id: string;
  kind: "relationship";
  description: string;
  entity: string;
  match: Record<string, unknown>;
  field: string;
  targetEntity: string;
  targetMatch: Record<string, unknown>;
  severity?: ScenarioSeverity;
}

export interface WorkflowStateAssertion {
  id: string;
  kind: "workflow_state";
  description: string;
  entity: string;
  match: Record<string, unknown>;
  field: string;
  equals: string;
  severity?: ScenarioSeverity;
}

export interface WorkflowTransitionAssertion {
  id: string;
  kind: "state_transition";
  description: string;
  entity: string;
  match: Record<string, unknown>;
  field: string;
  from: string;
  to: string;
  severity?: ScenarioSeverity;
}

export interface UnchangedAssertion {
  id: string;
  kind: "unchanged";
  description: string;
  entity: string;
  match: Record<string, unknown>;
  fields?: string[];
  severity?: ScenarioSeverity;
}

export type StateAssertion =
  | EntityExistsAssertion
  | EntityAbsentAssertion
  | RecordCountAssertion
  | FieldEqualsAssertion
  | RelationshipAssertion
  | WorkflowStateAssertion
  | WorkflowTransitionAssertion
  | UnchangedAssertion;

export type UiAssertion =
  | { id: string; kind: "visible_text"; description: string; text: string; stepId?: string }
  | { id: string; kind: "hidden_text"; description: string; text: string; stepId?: string }
  | { id: string; kind: "url_contains"; description: string; value: string; stepId?: string }
  | { id: string; kind: "element_visible"; description: string; target: SemanticTarget; stepId?: string }
  | { id: string; kind: "element_hidden"; description: string; target: SemanticTarget; stepId?: string };

export interface BusinessInvariant {
  id: string;
  description: string;
  assertion: StateAssertion;
  requirementRefs?: string[];
  severity?: ScenarioSeverity;
}

export interface NegativeCondition {
  id: string;
  description: string;
  stepId: string;
  kind:
    | "invalid_input"
    | "duplicate_record"
    | "invalid_transition"
    | "unauthorized_operation"
    | "cross_tenant_access"
    | "invalid_relationship"
    | "boundary_condition"
    | "partial_failure"
    | "concurrent_update";
  expectedEnforcement: "rejected_by_backend" | "rejected_by_application" | "no_state_change";
  requirementRefs?: string[];
  severity?: ScenarioSeverity;
}

export interface EvidenceRequirement {
  kind:
    | "screenshot"
    | "interaction_trace"
    | "state_snapshot_before"
    | "state_snapshot_after"
    | "console_errors"
    | "network_failures"
    | "oracle_results"
    | "agent_trace"
    | "accessibility_audit";
  required: boolean;
  checkpoint?: string;
  description?: string;
}

export interface ScenarioTraceability {
  requirementRefs: string[];
  domainRefs: {
    capabilities?: string[];
    entities?: string[];
    workflows?: string[];
    rules?: string[];
    roles?: string[];
  };
  negativeConditionRefs?: string[];
  persistedStateAssertionRefs?: string[];
}

export interface ScenarioProvenance {
  author: "evaluator" | "domain_fixture" | string;
  sourceRefs: string[];
  /** Reviewed scenarios are eligible to execute; approved + authoritative may gate. */
  reviewStatus: "draft" | "candidate" | "reviewed" | "approved";
  reviewer?: string;
  approvalDigest?: string;
  authority: "authoritative" | "provisional";
}

export interface UnresolvedExpectation {
  id: string;
  description: string;
  requirementRefs?: string[];
}

export interface Scenario {
  schema: typeof SCENARIO_SCHEMA;
  schemaVersion: number;
  id: string;
  version: string;
  domain: string;
  title: string;
  objective: string;
  kind: ScenarioKind;
  executionMode: ExecutionMode;
  severity: ScenarioSeverity;
  actors: ScenarioActor[];
  preconditions: ScenarioPrecondition[];
  initialData: InitialDatasetRequirement[];
  steps: ScenarioStep[];
  expectedState: StateAssertion[];
  unchangedState?: UnchangedAssertion[];
  expectedUi?: UiAssertion[];
  businessInvariants?: BusinessInvariant[];
  negativeConditions?: NegativeCondition[];
  evidenceRequirements: EvidenceRequirement[];
  traceability: ScenarioTraceability;
  provenance: ScenarioProvenance;
  unresolvedExpectations?: UnresolvedExpectation[];
}

export interface StateRecord {
  entity: string;
  id: string;
  data: Record<string, unknown>;
  deletedAt?: string | null;
}

export interface StateSnapshot {
  schema: "veyra-application-state-1";
  datasetIdentity: string | null;
  capturedAt: string;
  records: StateRecord[];
}

export interface ScenarioValidationIssue {
  code: string;
  path: string;
  message: string;
}

export interface ScenarioValidationResult {
  ok: boolean;
  issues: ScenarioValidationIssue[];
  scenario: Scenario | null;
  digest: string | null;
}

export interface VerificationBinding {
  candidateRevision: string;
  baseCommit: string | null;
  domainBundleDigest: string;
  appSpecDigest: string;
  scenarioSuiteDigest: string;
  datasetIdentity: string;
  oracleVersion: string;
  evaluatorVersion: string;
}

export type FailureClassification =
  | "scenario_validation_failure"
  | "build_failure"
  | "deployment_failure"
  | "browser_infrastructure_failure"
  | "simulation_agent_failure"
  | "business_workflow_failure"
  | "domain_invariant_failure"
  | "ui_usability_failure"
  | "security_failure"
  | "incomplete_evidence"
  | "evaluation_error";

export type VerificationOutcome = "passed" | "failed" | "inconclusive";

export interface AssertionResult {
  assertionId: string;
  kind: StateAssertion["kind"] | UiAssertion["kind"] | "negative_condition" | "step_execution";
  passed: boolean;
  description: string;
  evidenceArtifact?: string;
  detail?: unknown;
}

export interface VerificationReport {
  schema: typeof VERIFICATION_REPORT_SCHEMA;
  schemaVersion: number;
  runId: string;
  binding: VerificationBinding;
  outcome: VerificationOutcome;
  hardFailure: boolean;
  scenarioId: string;
  scenarioVersion: string;
  scenarioDigest: string;
  scenarioValidation: { ok: boolean; issueCodes: string[] };
  assertions: AssertionResult[];
  failureClassifications: FailureClassification[];
  coverage: {
    requirements: string[];
    entities: string[];
    workflows: string[];
    roles: string[];
    invariants: string[];
    negativeConditions: string[];
    persistedStateAssertions: string[];
  };
  evidenceManifestDigest: string | null;
  evidenceComplete: boolean;
  evidenceGaps: string[];
  sealValid: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}
