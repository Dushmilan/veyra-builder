import { canonicalJson, sha256Hex } from "../learning/util";
import type {
  FailureClassification,
  VerificationBinding,
  VerificationReport,
} from "./contracts";

export const APPLICATION_VERIFICATION_MODE_ENV = "BUILDER_APPLICATION_VERIFICATION";

export type VerificationMode = "off" | "report" | "gate";

export const VERIFICATION_MODES: readonly VerificationMode[] = ["off", "report", "gate"];

/**
 * Resolve the opt-in mode. Unset defaults to off. An unrecognized explicit
 * value fails closed instead of silently enabling or disabling verification.
 */
export function resolveVerificationMode(
  env: Record<string, string | undefined> = process.env
): VerificationMode {
  const raw = env[APPLICATION_VERIFICATION_MODE_ENV];
  if (raw === undefined || raw.trim() === "") return "off";
  const normalized = raw.trim().toLowerCase();
  if ((VERIFICATION_MODES as readonly string[]).includes(normalized)) {
    return normalized as VerificationMode;
  }
  throw new Error(
    `${APPLICATION_VERIFICATION_MODE_ENV} must be one of off, report, gate (got ${JSON.stringify(raw)})`
  );
}

export function verificationBindingDigest(binding: VerificationBinding): string {
  return sha256Hex(canonicalJson(binding));
}

export function bindingsEqual(left: VerificationBinding, right: VerificationBinding): boolean {
  return verificationBindingDigest(left) === verificationBindingDigest(right);
}

export interface PromotionVerificationDecision {
  allowed: boolean;
  evaluated: boolean;
  reason: string;
}

/**
 * Pure promotion guard. `report` never influences promotion. `gate` requires
 * a passing, sealed, evidence-complete report bound to the exact candidate
 * inputs; absence or inconclusive evidence blocks.
 */
export function evaluatePromotionVerification(input: {
  mode: VerificationMode;
  report: VerificationReport | null;
  candidateBinding: VerificationBinding;
}): PromotionVerificationDecision {
  if (input.mode === "off") {
    return { allowed: true, evaluated: false, reason: "application verification disabled" };
  }
  if (input.mode === "report") {
    return { allowed: true, evaluated: false, reason: "report mode does not affect promotion" };
  }
  const report = input.report;
  if (!report) {
    return { allowed: false, evaluated: true, reason: "gate mode requires a verification report" };
  }
  if (!bindingsEqual(report.binding, input.candidateBinding)) {
    return {
      allowed: false,
      evaluated: true,
      reason: "verification report binding does not match the candidate inputs",
    };
  }
  if (report.outcome === "inconclusive") {
    return { allowed: false, evaluated: true, reason: "verification is inconclusive" };
  }
  if (report.outcome !== "passed") {
    return { allowed: false, evaluated: true, reason: "verification outcome is not passed" };
  }
  if (!report.evidenceComplete || !report.sealValid) {
    return { allowed: false, evaluated: true, reason: "verification evidence is incomplete or unsealed" };
  }
  if (!report.scenarioValidation.ok || report.hardFailure) {
    return { allowed: false, evaluated: true, reason: "verification contains a hard failure or invalid scenario" };
  }
  return { allowed: true, evaluated: true, reason: "verification passed for the exact candidate binding" };
}

export interface VerificationSuiteResult {
  binding: VerificationBinding;
  reports: VerificationReport[];
}

/**
 * Gate requires every scenario in the suite to pass with sealed evidence and
 * the exact same binding. Any inconclusive or missing report blocks.
 */
export function evaluateSuitePromotion(input: {
  mode: VerificationMode;
  candidateBinding: VerificationBinding;
  suite: VerificationSuiteResult | null;
}): PromotionVerificationDecision {
  if (input.mode === "off") {
    return { allowed: true, evaluated: false, reason: "application verification disabled" };
  }
  if (input.mode === "report") {
    return { allowed: true, evaluated: false, reason: "report mode does not affect promotion" };
  }
  if (!input.suite || input.suite.reports.length === 0) {
    return { allowed: false, evaluated: true, reason: "gate mode requires a complete verification suite" };
  }
  if (!bindingsEqual(input.suite.binding, input.candidateBinding)) {
    return { allowed: false, evaluated: true, reason: "verification suite binding does not match the candidate inputs" };
  }
  for (const report of input.suite.reports) {
    const decision = evaluatePromotionVerification({
      mode: "gate",
      report,
      candidateBinding: input.candidateBinding,
    });
    if (!decision.allowed) return decision;
  }
  return { allowed: true, evaluated: true, reason: "all verification scenarios passed for the exact candidate binding" };
}

export interface VerificationCorrectionTask {
  runId: string;
  scenarioId: string;
  scenarioVersion: string;
  scenarioDigest: string;
  binding: VerificationBinding;
  outcome: VerificationReport["outcome"];
  failures: Array<{
    assertionId: string;
    kind: string;
    description: string;
    detail?: unknown;
  }>;
  failureClassifications: FailureClassification[];
  evidenceManifestDigest: string | null;
}

/**
 * Build the bounded correction handoff. It contains only failing acceptance
 * conditions and evidence references, never the scenario suite or oracle.
 */
export function verificationCorrectionTask(report: VerificationReport): VerificationCorrectionTask {
  return {
    runId: report.runId,
    scenarioId: report.scenarioId,
    scenarioVersion: report.scenarioVersion,
    scenarioDigest: report.scenarioDigest,
    binding: report.binding,
    outcome: report.outcome,
    failures: report.assertions
      .filter((assertion) => !assertion.passed)
      .slice(0, 10)
      .map((assertion) => ({
        assertionId: assertion.assertionId,
        kind: assertion.kind,
        description: assertion.description,
        ...(assertion.detail !== undefined ? { detail: assertion.detail } : {}),
      })),
    failureClassifications: [...report.failureClassifications],
    evidenceManifestDigest: report.evidenceManifestDigest,
  };
}
