import { getDb, runMigrations } from "./db";
import { getOrganization } from "./orgs";
import { ITERATION_STAGES } from "./pipeline-state";
import {
  buildIterationProgress,
  type PipelineProgress,
} from "./pipeline-progress";
import { getGenerationStatus } from "../worker/generate";
import { listVersions } from "../worker/iterations";
import {
  blockingDefects as blockingDefectsOf,
  validateReviewReport,
  type ReviewDefect,
  type ReviewReport,
} from "../worker/review";

/**
 * Shared loop-status reader behind the org dashboard poller
 * (`app/api/orgs/[slug]/status/route.ts`). Plain module (NOT "use server":
 * App Router server-action modules may only export async functions).
 */

export interface LoopIterationStatus {
  id: number;
  status: string;
  versionId: number | null;
  error: string | null;
  /** Current pipeline stage (plan/implement/gates/stage/capture/review/promote), or null. */
  phase: string | null;
  /** Current pipeline attempt (0 = original, 1–2 = corrections). */
  attempt: number;
  /** True while the iteration awaits an operator decision post-escalation. */
  escalated: boolean;
  /** True while the iteration is paused after an infrastructure failure. */
  paused: boolean;
  /**
   * Live pipeline diagnostics derived from iteration/stage/agent/version
   * rows: current stage/attempt, last activity, elapsed vs timeout budget,
   * pause reason, candidate state and explicit resume state.
   */
  progress: PipelineProgress;
}

export interface OrgLoopStatus {
  generation: { status: string; jobId: number | null; error: string | null };
  iteration: LoopIterationStatus | null;
  activeVersion: number | null;
}

type LoopIterationRow = Omit<LoopIterationStatus, "progress"> & { escalated?: unknown; paused?: unknown };

function toLoopIterationStatus(row: LoopIterationRow): LoopIterationStatus {
  const base = {
    id: row.id,
    status: row.status,
    versionId: row.versionId,
    error: row.error,
    phase: row.phase ?? null,
    attempt: typeof row.attempt === "number" ? row.attempt : 0,
    escalated: row.status === "escalated",
    paused: row.status === "paused",
  };
  return {
    ...base,
    progress: buildIterationProgress(base),
  };
}

const LOOP_ITERATION_COLUMNS = "id, status, version_id AS versionId, error, phase, attempt";

/** Latest `customization_iterations` row for one org (null when none). */
export function latestIterationFor(organizationId: number): LoopIterationStatus | null {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT ${LOOP_ITERATION_COLUMNS}
       FROM customization_iterations WHERE organization_id = ? ORDER BY id DESC LIMIT 1`
    )
    .get(organizationId) as LoopIterationRow | undefined;
  return row ? toLoopIterationStatus(row) : null;
}

/**
 * Latest iteration for one org with a specific status (null when none).
 * "Latest" is the highest id: ids are autoincrement (creation order) and
 * `customization_iterations` has no updated_at column, so id DESC is the
 * most-recent-first order available. This is the server-side resolution
 * behind the operator actions (app/orgs/actions.ts): the client supplies
 * only the org slug, never an iteration id.
 */
export function latestIterationByStatusFor(
  organizationId: number,
  status: string
): LoopIterationStatus | null {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT ${LOOP_ITERATION_COLUMNS}
       FROM customization_iterations WHERE organization_id = ? AND status = ? ORDER BY id DESC LIMIT 1`
    )
    .get(organizationId, status) as LoopIterationRow | undefined;
  return row ? toLoopIterationStatus(row) : null;
}

/** Preserved worktree snapshot metadata recorded on a failed implement stage. */
export interface OperatorStageSnapshot {
  ref: string;
  commitSha: string;
  baseSha: string;
  createdAt?: string;
}

/** One stage of an iteration's current attempt (latest row per stage). */
export interface OperatorStageRow {
  stage: string;
  status: string;
  /** Display-only label when status alone is misleading (e.g. gates corrected). */
  displayStatus?: "corrected";
  error: string | null;
  /** Present when a failed implement stage preserved uncommitted edits. */
  snapshot?: OperatorStageSnapshot;
  /** Failure classification from the stage artifact (timeout/stagnation/failed). */
  failureKind?: string;
}

/**
 * Operator view of an org's latest iteration: phase/attempt/status plus
 * the current attempt's stage list and the parsed review defects.
 * `overrideEligible` mirrors the pipeline's visual-only rule
 * (worker/pipeline.ts `overrideEscalation`) for the UI's disabled state:
 * escalated, at least one blocking (critical/high) defect, and the final
 * gates artifact not failed. The pipeline re-enforces all of it.
 */
export interface IterationOperatorDetail {
  id: number;
  status: string;
  phase: string | null;
  attempt: number;
  versionId: number | null;
  error: string | null;
  escalated: boolean;
  paused: boolean;
  /** Latest row per stage in the current attempt, canonical pipeline order. */
  stages: OperatorStageRow[];
  defects: ReviewDefect[];
  /** Critical/high defects (block promotion; the override-eligible set). */
  blocking: ReviewDefect[];
  /** Medium/low defects (recorded notes). */
  nonBlocking: ReviewDefect[];
  /** Set when a stored review report exists but cannot be parsed/validated. */
  defectError: string | null;
  overrideEligible: boolean;
  /** Live pipeline progress / pause-resume diagnostics (issue #5). */
  progress: PipelineProgress;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseArtifactRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    return asRecord(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/**
 * Parse the stored review report defensively: `review_json` first (the
 * pipeline's precedence), then the current attempt's latest review stage
 * artifact. Returns the validated report plus — when a report was stored
 * but neither source parses — an error string for the UI to show instead
 * of crashing. A legitimately absent report (early stages) is neither.
 */
function loadOperatorReport(
  reviewJson: string | null,
  reviewArtifact: Record<string, unknown> | null
): { report: ReviewReport | null; defectError: string | null } {
  let parseError: string | null = null;
  if (reviewJson) {
    try {
      return { report: validateReviewReport(JSON.parse(reviewJson) as unknown), defectError: null };
    } catch (e) {
      parseError = e instanceof Error ? e.message : String(e);
    }
  }
  const artifactReport = reviewArtifact?.report;
  if (artifactReport !== undefined && artifactReport !== null) {
    try {
      return { report: validateReviewReport(artifactReport), defectError: null };
    } catch (e) {
      parseError ??= e instanceof Error ? e.message : String(e);
    }
  }
  if (reviewJson) {
    return {
      report: null,
      defectError: `review report could not be parsed: ${parseError ?? "malformed review_json"}`,
    };
  }
  return { report: null, defectError: null };
}

type OperatorIterationRow = LoopIterationStatus & { reviewJson: string | null };

const OPERATOR_ITERATION_COLUMNS =
  "id, status, version_id AS versionId, error, phase, attempt, review_json AS reviewJson";

/** One iteration by id (null when none) — the pre-launch status re-check seam. */
export function iterationStatusByIdFor(iterationId: number): LoopIterationStatus | null {
  runMigrations();
  const row = getDb()
    .prepare(`SELECT ${LOOP_ITERATION_COLUMNS} FROM customization_iterations WHERE id = ?`)
    .get(iterationId) as LoopIterationRow | undefined;
  return row ? toLoopIterationStatus(row) : null;
}

function gatesArtifactFailed(artifact: Record<string, unknown> | null): boolean {
  return (
    !!artifact &&
    (artifact.ok === false || (Array.isArray(artifact.failures) && artifact.failures.length > 0))
  );
}

function buildOperatorDetail(row: OperatorIterationRow): IterationOperatorDetail {
  const base = toLoopIterationStatus(row);
  const stageRows = getDb()
    .prepare(
      `SELECT stage, status, error, artifact_json AS artifactJson
       FROM iteration_stages WHERE iteration_id = ? AND attempt = ? ORDER BY id ASC`
    )
    .all(row.id, base.attempt) as { stage: string; status: string; error: string | null; artifactJson: string | null }[];

  // Latest row per stage wins (a rerun supersedes its earlier row).
  const latestByStage = new Map<string, { status: string; error: string | null; artifactJson: string | null }>();
  const seenOrder: string[] = [];
  for (const stageRow of stageRows) {
    if (!latestByStage.has(stageRow.stage)) seenOrder.push(stageRow.stage);
    latestByStage.set(stageRow.stage, stageRow);
  }
  const orderedStages = [
    ...(ITERATION_STAGES as readonly string[]).filter((stage) => latestByStage.has(stage)),
    // Non-canonical rows (e.g. the `override` audit row) follow in first-seen order.
    ...seenOrder.filter((stage) => !(ITERATION_STAGES as readonly string[]).includes(stage)),
  ];
  const stages: OperatorStageRow[] = orderedStages.map((stage) => {
    const latest = latestByStage.get(stage)!;
    const row: OperatorStageRow = { stage, status: latest.status, error: latest.error };
    const artifact = parseArtifactRecord(latest.artifactJson ?? null);
    const snap = asRecord(artifact?.worktreeSnapshot);
    if (
      snap &&
      typeof snap.ref === "string" &&
      typeof snap.commitSha === "string" &&
      typeof snap.baseSha === "string"
    ) {
      row.snapshot = {
        ref: snap.ref,
        commitSha: snap.commitSha,
        baseSha: snap.baseSha,
        ...(typeof snap.createdAt === "string" ? { createdAt: snap.createdAt } : {}),
      };
    }
    const failure = asRecord(artifact?.failure);
    if (failure && typeof failure.kind === "string") row.failureKind = failure.kind;
    if (stage === "gates" && latest.status === "passed" && gatesArtifactFailed(artifact)) {
      row.displayStatus = "corrected";
    }
    return row;
  });

  const { report, defectError } = loadOperatorReport(
    row.reviewJson,
    parseArtifactRecord(latestByStage.get("review")?.artifactJson ?? null)
  );
  const defects = report ? report.defects : [];
  const blocking = report ? blockingDefectsOf(report) : [];

  const gates = parseArtifactRecord(latestByStage.get("gates")?.artifactJson ?? null);
  const gatesFailed = gatesArtifactFailed(gates);

  return {
    ...base,
    stages,
    defects,
    blocking,
    nonBlocking: defects.filter((d) => d.severity !== "critical" && d.severity !== "high"),
    defectError,
    overrideEligible: base.status === "escalated" && blocking.length > 0 && !gatesFailed,
  };
}

/** Latest iteration for one org with its stage list + defects (null when none). */
export function iterationOperatorDetailFor(organizationId: number): IterationOperatorDetail | null {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT ${OPERATOR_ITERATION_COLUMNS}
       FROM customization_iterations WHERE organization_id = ? ORDER BY id DESC LIMIT 1`
    )
    .get(organizationId) as OperatorIterationRow | undefined;
  return row ? buildOperatorDetail(row) : null;
}

/**
 * Operator detail for one specific iteration (null when unknown). The
 * override action's synchronous eligibility pre-check reads the resolved
 * iteration through this (mirroring the pipeline's pre-claim checks)
 * instead of the org-latest view.
 */
export function iterationOperatorDetailByIdFor(iterationId: number): IterationOperatorDetail | null {
  runMigrations();
  const row = getDb()
    .prepare(`SELECT ${OPERATOR_ITERATION_COLUMNS} FROM customization_iterations WHERE id = ?`)
    .get(iterationId) as OperatorIterationRow | undefined;
  return row ? buildOperatorDetail(row) : null;
}

/** Latest generation/iteration/job state for one org slug. */
export function orgLoopStatus(slug: string): OrgLoopStatus {
  const generation = getGenerationStatus(slug);
  const org = getOrganization(slug);
  const iteration = org ? latestIterationFor(org.id) : null;
  const activeVersion = listVersions(slug).find((v) => v.isActive)?.id ?? null;
  return { generation, iteration, activeVersion };
}
