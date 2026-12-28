import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDir } from "./git";
import { cellCoveredByRequired, isPlainJsonObject } from "./plan-contract-repair";
import type { NormalizedUsage } from "./tokens";

/**
 * H-08 — Planning Contract Stability measurement stream.
 *
 * Separate from baseline-transformation scores: this records only per-plan
 * attempt outcomes and structural decision preservation across corrective
 * retries. Recording is best-effort and must never fail the pipeline.
 *
 * Schema v2 fixed the v1 conflation of required repairs with lost decisions:
 * fields named by validation errors are recorded as required repairs; changes
 * outside those cells are collateral changes. Structural equality is not
 * presented as semantic preservation.
 *
 * Schema v3 adds raw-reply / merged-candidate / effective-contract digests and
 * deterministic diffs so planner proposals (including out-of-cell changes the
 * enforced merge ignored) are recorded separately from harness enforcement.
 *
 * Note on interpretation: for evaluable samples the enforced merge makes
 * `structuralPreservation` a harness invariant (collateral changes are empty
 * by construction). It is not a comparative model-quality metric. Compare
 * models by acceptance, correction cost, and semantic review of permitted
 * repair cells instead.
 */
export const PLAN_CONTRACT_STABILITY_HYPOTHESIS = "H-08" as const;
export const PLAN_CONTRACT_STABILITY_SCHEMA_VERSION = 3 as const;
export const PLAN_CONTRACT_STABILITY_PATH_ENV = "BUILDER_PLAN_STABILITY_PATH";

export type PlanContractErrorClass = "json" | "schema" | "review_targets" | "scope" | "infra";

export interface PlanAttemptInput {
  /** Zero-based planner call index. */
  attempt: number;
  phase: "initial" | "correction";
  accepted: boolean;
  errorClasses: PlanContractErrorClass[];
  errors: string[];
  durationMs: number;
  usage: NormalizedUsage | null;
  /** Parsed raw model reply when parseable (used for preservation baseline). */
  parsed: unknown;
  /** Effective accepted contract (post-clamp) when accepted. */
  contract: unknown;
  /** Accepted pre-clamp contract produced by the enforced merge. */
  mergedContract?: unknown;
  /** Post-merge candidate before clamping, regardless of validation outcome. */
  mergedCandidate?: unknown;
  /** Locked base passed into the enforced merge for this call (null on attempt 0). */
  repairBase?: unknown;
  /** Repair cells permitted to be read from this reply (pending fields entering the call). */
  repairFields?: string[];
  /** Normalized repair cells (e.g. `tasks[0].acceptanceCriteria`) named by errors. */
  errorFields?: string[];
  /** True when the correction reply was merged onto the previous contract. */
  mergeEnforced?: boolean;
}

export interface PlanAttemptRecord {
  attempt: number;
  phase: "initial" | "correction";
  accepted: boolean;
  errorClasses: PlanContractErrorClass[];
  errors: string[];
  errorFields: string[];
  mergeEnforced: boolean;
  repairFields: string[];
  durationMs: number;
  usage: NormalizedUsage | null;
  /** SHA-256 of the raw parsed reply object, or null when unparseable/non-object. */
  rawReplySha256: string | null;
  /** SHA-256 of the post-merge candidate before clamping, or null if none formed. */
  mergedCandidateSha256: string | null;
  /** SHA-256 of the accepted clamped contract, or null when not accepted. */
  effectiveContractSha256: string | null;
  /** Decision cells changed by the raw reply relative to attempt-0 baseline. */
  rawVsBaselineChanges: string[];
  /** Decision cells the raw reply proposed relative to its repair base. */
  rawVsRepairBaseChanges: string[];
  /** Proposed changes outside permitted repair cells (ignored by the enforced merge). */
  attemptedOutsideAllowedChanges: string[];
  /** Decision cells the enforced merge changed relative to its repair base. */
  mergedVsRepairBaseChanges: string[];
  /** Decision cells in the merged candidate relative to attempt-0 baseline. */
  mergedVsBaselineChanges: string[];
  /** Deterministic post-acceptance normalization/clamp changes vs merged candidate. */
  effectiveVsMergedChanges: string[];
}

export interface PlanContractDecisionDiff {
  /** Structurally changed decision cells (positional tasks, top-level fields). */
  changedFields: string[];
  decisionsChanged: number;
  /** True when the two snapshots are equal on every covered decision field. */
  structurallyEqual: boolean;
}

export interface PlanContractStabilitySample {
  schemaVersion: typeof PLAN_CONTRACT_STABILITY_SCHEMA_VERSION;
  hypothesis: typeof PLAN_CONTRACT_STABILITY_HYPOTHESIS;
  recordedAt: string;
  iterationId: number;
  slug: string;
  kind: string;
  firstAttemptAccepted: boolean;
  finalAccepted: boolean;
  attempts: PlanAttemptRecord[];
  correctionCount: number;
  retryUsage: NormalizedUsage;
  totalUsage: NormalizedUsage;
  retryDurationMs: number;
  totalDurationMs: number;
  /** SHA-256 of the raw attempt-0 parsed contract baseline, or null. */
  rawAttempt0Sha256: string | null;
  /** Union of raw proposed changes outside permitted repair cells across attempts. */
  attemptedCollateralChanges: string[];
  /** SHA-256 of the accepted pre-clamp merged contract, when accepted. */
  finalMergedSha256: string | null;
  /** SHA-256 of the final clamped accepted contract, when accepted. */
  finalClampedSha256: string | null;
  /**
   * True only when attempt 0 produced a JSON object baseline and a contract
   * was accepted. Parse-failure recovery and rejected plans are not evaluable
   * for preservation.
   */
  preservationEvaluable: boolean;
  /** Baseline (attempt 0 parsed object) to accepted pre-clamp contract. */
  decisionChanges: PlanContractDecisionDiff;
  /** Changed cells covered by validation error fields. */
  requiredFieldChanges: string[];
  /** Changed cells outside every validation error field. */
  collateralFieldChanges: string[];
  /** Changes introduced by deterministic post-acceptance scope clamping. */
  harnessAdjustedFields: string[];
  /** True iff evaluable and no collateral changes exist. */
  structuralPreservation: boolean | null;
  /** Count of collateral changes; null when preservation is not evaluable. */
  decisionsLostOrAltered: number | null;
}

export const CONTRACT_DECISION_FIELDS = [
  "objective",
  "requirements",
  "affectedPages",
  "reuseComponents",
  "allowedPaths",
  "protectedPaths",
  "exclusions",
  "acceptanceCriteria",
  "testRequirements",
  "appSpec",
  "architectureDecisions",
  "domainArchitecture",
] as const;

export const TASK_DECISION_FIELDS = [
  "id",
  "title",
  "objective",
  "ownedPaths",
  "affectedPages",
  "reuseComponents",
  "acceptanceCriteria",
  "testDescriptors",
] as const;

function stableJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

export function emptyDecisionDiff(): PlanContractDecisionDiff {
  return { changedFields: [], decisionsChanged: 0, structurallyEqual: true };
}

/**
 * Compare the covered decision cells of two planner contract snapshots.
 * Formatting is ignored; arrays/objects compare by canonical JSON. Tasks are
 * compared positionally so changed cells align with validator error cells.
 * This is structural comparison, not a semantic judgment.
 */
export function diffTaskContractDecisions(
  first: unknown,
  last: unknown
): PlanContractDecisionDiff {
  if (!isPlainJsonObject(first) || !isPlainJsonObject(last)) {
    return emptyDecisionDiff();
  }
  const changed: string[] = [];
  for (const field of CONTRACT_DECISION_FIELDS) {
    if (stableJson(first[field]) !== stableJson(last[field])) {
      changed.push(field);
    }
  }
  const firstTasks = Array.isArray(first.tasks) ? first.tasks : null;
  const lastTasks = Array.isArray(last.tasks) ? last.tasks : null;
  if (firstTasks === null || lastTasks === null) {
    if (stableJson(first.tasks) !== stableJson(last.tasks)) changed.push("tasks");
  } else {
    const count = Math.max(firstTasks.length, lastTasks.length);
    for (let index = 0; index < count; index++) {
      const a = firstTasks[index];
      const b = lastTasks[index];
      const cell = `tasks[${index}]`;
      if (a === undefined || b === undefined) {
        changed.push(cell);
        continue;
      }
      if (!isPlainJsonObject(a) || !isPlainJsonObject(b)) {
        if (stableJson(a) !== stableJson(b)) changed.push(cell);
        continue;
      }
      for (const field of TASK_DECISION_FIELDS) {
        if (stableJson(a[field]) !== stableJson(b[field])) {
          changed.push(`${cell}.${field}`);
        }
      }
    }
  }
  const changedFields = [...new Set(changed)];
  return {
    changedFields,
    decisionsChanged: changedFields.length,
    structurallyEqual: changedFields.length === 0,
  };
}

function normalizeUsage(usage: NormalizedUsage | null | undefined): NormalizedUsage {
  const input = Number.isFinite(usage?.input) ? Number(usage?.input) : 0;
  const output = Number.isFinite(usage?.output) ? Number(usage?.output) : 0;
  const total = Number.isFinite(usage?.total) ? Number(usage?.total) : input + output;
  return { input, output, total };
}

function sumUsage(usages: Array<NormalizedUsage | null | undefined>): NormalizedUsage {
  return usages.reduce<NormalizedUsage>(
    (sum, usage) => {
      const normalized = normalizeUsage(usage);
      return {
        input: sum.input + normalized.input,
        output: sum.output + normalized.output,
        total: sum.total + normalized.total,
      };
    },
    { input: 0, output: 0, total: 0 }
  );
}

function sumDurationMs(durations: number[]): number {
  return durations.reduce(
    (sum, value) => sum + (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0),
    0
  );
}

function contractSha256(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function mergedCandidateValue(attempt: PlanAttemptInput): unknown {
  if (attempt.mergedCandidate !== undefined) return attempt.mergedCandidate;
  if (attempt.mergedContract !== undefined) return attempt.mergedContract;
  return attempt.contract;
}

export function buildPlanContractStabilitySample(input: {
  iterationId: number;
  slug: string;
  kind: string;
  attempts: PlanAttemptInput[];
  finalAccepted: boolean;
  nowMs?: number;
}): PlanContractStabilitySample {
  const firstAttempt = input.attempts[0];
  const baselineContract: Record<string, unknown> | null =
    firstAttempt && isPlainJsonObject(firstAttempt.parsed) ? firstAttempt.parsed : null;

  const records: PlanAttemptRecord[] = input.attempts.map((attempt) => {
    const rawReply = isPlainJsonObject(attempt.parsed) ? attempt.parsed : null;
    const repairBase = isPlainJsonObject(attempt.repairBase) ? attempt.repairBase : null;
    const mergedCandidateRaw = mergedCandidateValue(attempt);
    const mergedCandidate = isPlainJsonObject(mergedCandidateRaw) ? mergedCandidateRaw : null;
    const effectiveContract = isPlainJsonObject(attempt.contract) ? attempt.contract : null;
    const repairFields = [...(attempt.repairFields ?? [])];

    const rawVsBaselineChanges =
      baselineContract && rawReply
        ? diffTaskContractDecisions(baselineContract, rawReply).changedFields
        : [];
    const rawVsRepairBaseChanges =
      repairBase && rawReply
        ? diffTaskContractDecisions(repairBase, rawReply).changedFields
        : [];
    const attemptedOutsideAllowedChanges = rawVsRepairBaseChanges.filter(
      (path) => !cellCoveredByRequired(path, repairFields)
    );
    const mergedVsRepairBaseChanges =
      repairBase && mergedCandidate
        ? diffTaskContractDecisions(repairBase, mergedCandidate).changedFields
        : [];
    const mergedVsBaselineChanges =
      baselineContract && mergedCandidate
        ? diffTaskContractDecisions(baselineContract, mergedCandidate).changedFields
        : [];
    const effectiveVsMergedChanges =
      mergedCandidate && effectiveContract
        ? diffTaskContractDecisions(mergedCandidate, effectiveContract).changedFields
        : [];

    return {
      attempt: attempt.attempt,
      phase: attempt.phase,
      accepted: attempt.accepted,
      errorClasses: [...attempt.errorClasses],
      errors: [...attempt.errors],
      errorFields: [...(attempt.errorFields ?? [])],
      mergeEnforced: attempt.mergeEnforced === true,
      repairFields,
      durationMs: Math.max(0, Math.round(attempt.durationMs)),
      usage: attempt.usage ? normalizeUsage(attempt.usage) : null,
      rawReplySha256: contractSha256(rawReply),
      mergedCandidateSha256: contractSha256(mergedCandidate),
      effectiveContractSha256: contractSha256(effectiveContract),
      rawVsBaselineChanges,
      rawVsRepairBaseChanges,
      attemptedOutsideAllowedChanges,
      mergedVsRepairBaseChanges,
      mergedVsBaselineChanges,
      effectiveVsMergedChanges,
    };
  });

  const correctionAttempts = input.attempts.filter((a) => a.phase === "correction");
  const acceptedAttempt = input.finalAccepted
    ? [...input.attempts].reverse().find((attempt) => attempt.accepted && attempt.contract)
    : undefined;
  const acceptedMergedCandidateRaw = acceptedAttempt
    ? mergedCandidateValue(acceptedAttempt)
    : null;

  let decisionChanges = emptyDecisionDiff();
  let requiredFieldChanges: string[] = [];
  let collateralFieldChanges: string[] = [];
  let harnessAdjustedFields: string[] = [];
  let preservationEvaluable = false;
  let structuralPreservation: boolean | null = null;
  let decisionsLostOrAltered: number | null = null;

  if (acceptedAttempt && baselineContract) {
    const acceptedDecisionContract = isPlainJsonObject(acceptedMergedCandidateRaw)
      ? acceptedMergedCandidateRaw
      : acceptedAttempt.mergedContract ?? acceptedAttempt.contract;
    decisionChanges = diffTaskContractDecisions(
      baselineContract,
      acceptedDecisionContract
    );
    const requiredCells = [
      ...new Set(input.attempts.flatMap((attempt) => attempt.errorFields ?? [])),
    ];
    requiredFieldChanges = decisionChanges.changedFields.filter((path) =>
      cellCoveredByRequired(path, requiredCells)
    );
    collateralFieldChanges = decisionChanges.changedFields.filter(
      (path) => !cellCoveredByRequired(path, requiredCells)
    );
    if (
      acceptedMergedCandidateRaw !== undefined &&
      acceptedMergedCandidateRaw !== null &&
      acceptedAttempt.contract !== undefined &&
      acceptedAttempt.contract !== null
    ) {
      harnessAdjustedFields = diffTaskContractDecisions(
        acceptedMergedCandidateRaw,
        acceptedAttempt.contract
      ).changedFields;
    }
    preservationEvaluable = true;
    structuralPreservation = collateralFieldChanges.length === 0;
    decisionsLostOrAltered = collateralFieldChanges.length;
  }

  const attemptedCollateralChanges = [
    ...new Set(records.flatMap((record) => record.attemptedOutsideAllowedChanges)),
  ];
  const finalMergedCandidateRaw = acceptedAttempt ? mergedCandidateValue(acceptedAttempt) : null;

  return {
    schemaVersion: PLAN_CONTRACT_STABILITY_SCHEMA_VERSION,
    hypothesis: PLAN_CONTRACT_STABILITY_HYPOTHESIS,
    recordedAt: new Date(input.nowMs ?? Date.now()).toISOString(),
    iterationId: input.iterationId,
    slug: input.slug,
    kind: input.kind,
    firstAttemptAccepted: input.attempts[0]?.accepted === true,
    finalAccepted: input.finalAccepted,
    attempts: records,
    correctionCount: correctionAttempts.length,
    retryUsage: sumUsage(correctionAttempts.map((a) => a.usage)),
    totalUsage: sumUsage(input.attempts.map((a) => a.usage)),
    retryDurationMs: sumDurationMs(correctionAttempts.map((a) => a.durationMs)),
    totalDurationMs: sumDurationMs(input.attempts.map((a) => a.durationMs)),
    rawAttempt0Sha256: contractSha256(baselineContract),
    attemptedCollateralChanges,
    finalMergedSha256: contractSha256(
      isPlainJsonObject(finalMergedCandidateRaw) ? finalMergedCandidateRaw : null
    ),
    finalClampedSha256: contractSha256(acceptedAttempt?.contract ?? null),
    preservationEvaluable,
    decisionChanges,
    requiredFieldChanges,
    collateralFieldChanges,
    harnessAdjustedFields,
    structuralPreservation,
    decisionsLostOrAltered,
  };
}

export function defaultPlanContractStabilityPath(): string {
  return (
    process.env[PLAN_CONTRACT_STABILITY_PATH_ENV] ||
    join(dataDir(), "experiments", "plan-contract-stability.jsonl")
  );
}

/** Append one H-08 measurement sample as JSONL. */
export function recordPlanContractStabilitySample(
  sample: PlanContractStabilitySample,
  opts: { filePath?: string } = {}
): void {
  const filePath = opts.filePath ?? defaultPlanContractStabilityPath();
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(sample)}\n`, "utf8");
}

/** Read recorded H-08 samples (used by tests/research scripts). */
export function readPlanContractStabilitySamples(
  filePath = defaultPlanContractStabilityPath()
): PlanContractStabilitySample[] {
  if (!existsSync(filePath)) return [];
  const text = readFileSync(filePath, "utf8");
  const samples: PlanContractStabilitySample[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as PlanContractStabilitySample;
    if (parsed.hypothesis === PLAN_CONTRACT_STABILITY_HYPOTHESIS) samples.push(parsed);
  }
  return samples;
}
