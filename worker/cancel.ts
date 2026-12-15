import { getDb, runMigrations } from "../lib/db";
import { assertValidSlug } from "../lib/git";
import {
  canTransition,
  getFeedback,
  transitionFeedback,
  type FeedbackRow,
  type FeedbackStatus,
} from "../lib/feedback";
import { transitionIteration, type IterationStatus } from "../lib/pipeline-state";
import { discardCandidate as realDiscardCandidate } from "./publish";

/**
 * Operator cancellation for stuck/slow iterations.
 *
 * `customization_iterations.status` is a closed set enforced in
 * lib/pipeline-state.ts (no `cancelled` value exists in the schema or
 * transition table). Cancellation therefore uses the existing terminal
 * `failed` status (legal from both `running` and `paused`) and records an
 * explicit operator-cancelled marker in `error` + `phase`. Terminal status
 * frees the org's single-flight slot immediately and prevents the UI from
 * offering Resume/Retry on the cancelled run.
 *
 * `isIterationCancelled(id)` is the stable predicate the pipeline loop can
 * call between stages (and before mutating/promoting) to observe the
 * cancellation and stop cooperatively without settling feedback as
 * completed.
 *
 * Cancellation is idempotent: re-cancelling an already-cancelled iteration
 * is a no-op that returns an `alreadyCancelled: true` outcome. Linked
 * feedback that has not reached a terminal state is settled to
 * `needs-clarification` with a cancellation note (never falsely completed);
 * terminal feedback rows (completed/rejected) are left alone. A staged
 * candidate version owned by the iteration is discarded through
 * worker/publish.discardCandidate only when it is neither active nor
 * promoted; errors are recorded as warnings so the DB transition still
 * succeeds and a repeat call can be made safely. The active preview route
 * and its processes are never touched.
 */

/** Prefix/error recorded on operator-cancelled iteration rows. */
export const OPERATOR_CANCELLED_ERROR = "cancelled by operator";
/** Phase recorded alongside the terminal cancelled status. */
export const OPERATOR_CANCELLED_PHASE = "cancelled";

const CANCELLED_FEEDBACK_NOTE = "iteration cancelled by operator";

export interface CancelDeps {
  /** Candidate discard seam (default: worker/publish.discardCandidate). */
  discardCandidate?: (versionId: number) => Promise<void>;
}

export interface CancelledIterationOutcome {
  iterationId: number;
  previousStatus: string;
  status: "failed";
  alreadyCancelled: boolean;
  feedbackIds: number[];
  discardedVersionId: number | null;
  warnings: string[];
}

export interface CancelResult {
  orgId: number;
  slug: string;
  results: CancelledIterationOutcome[];
  cancelledCount: number;
}

interface IterationCancelRow {
  id: number;
  status: string;
  phase: string | null;
  error: string | null;
  version_id: number | null;
}

interface OrgRefRow {
  id: number;
  slug: string;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resolveOrg(orgRef: string | number): OrgRefRow {
  runMigrations();
  const db = getDb();
  if (typeof orgRef === "number") {
    if (!Number.isInteger(orgRef) || orgRef < 1) {
      throw new Error(`invalid organization id ${JSON.stringify(orgRef)}`);
    }
    const row = db.prepare("SELECT id, slug FROM organizations WHERE id = ?").get(orgRef) as
      | OrgRefRow
      | undefined;
    if (!row) throw new Error(`unknown organization id ${orgRef}`);
    return row;
  }
  if (typeof orgRef !== "string" || orgRef.length === 0) {
    throw new Error(`unknown org ${JSON.stringify(orgRef)}: create the organization first`);
  }
  assertValidSlug(orgRef);
  const row = db.prepare("SELECT id, slug FROM organizations WHERE slug = ?").get(orgRef) as
    | OrgRefRow
    | undefined;
  if (!row) throw new Error(`unknown org ${JSON.stringify(orgRef)}: create the organization first`);
  return row;
}

function isCancelledRow(row: { status: string; error: string | null; phase?: string | null } | undefined): boolean {
  if (!row || row.status !== "failed") return false;
  if (row.phase === OPERATOR_CANCELLED_PHASE) return true;
  return typeof row.error === "string" && row.error.startsWith(OPERATOR_CANCELLED_ERROR);
}

/**
 * True when an iteration was stopped by the operator cancel action (rather
 * than a pipeline failure or crash). Safe for the pipeline loop to poll;
 * unknown ids return false.
 */
export function isIterationCancelled(iterationId: number): boolean {
  runMigrations();
  const row = getDb()
    .prepare("SELECT status, error, phase FROM customization_iterations WHERE id = ?")
    .get(iterationId) as { status: string; error: string | null; phase: string | null } | undefined;
  return isCancelledRow(row);
}

function linkedFeedbackIds(iterationId: number): number[] {
  return (
    getDb()
      .prepare("SELECT feedback_id FROM iteration_feedback WHERE iteration_id = ? ORDER BY feedback_id")
      .all(iterationId) as { feedback_id: number }[]
  ).map((r) => r.feedback_id);
}

function setItemNote(iterationId: number, feedbackId: number, note: string): void {
  getDb()
    .prepare("UPDATE iteration_feedback SET note = ? WHERE iteration_id = ? AND feedback_id = ?")
    .run(note, iterationId, feedbackId);
}

/**
 * Settle one linked feedback row on cancel. Completed/rejected rows are
 * terminal and left untouched (never downgraded or overwritten); pending
 * rows stay pending so they remain available for a future iteration.
 * Everything else walks the feedback status machine to
 * `needs-clarification` with the cancellation note.
 */
function settleCancelledFeedback(iterationId: number, feedback: FeedbackRow, warnings: string[]): void {
  if (feedback.status === "completed" || feedback.status === "rejected") return;
  if (feedback.status === "pending") return;

  let status: FeedbackStatus = feedback.status;
  try {
    setItemNote(iterationId, feedback.id, CANCELLED_FEEDBACK_NOTE);
    for (let i = 0; i < 4 && status !== "needs-clarification"; i++) {
      let next: FeedbackStatus;
      if (canTransition(status, "needs-clarification")) {
        next = "needs-clarification";
      } else if (status === "accepted") {
        // accepted -> implementing -> needs-clarification is the legal walk.
        next = "implementing";
      } else {
        break;
      }
      transitionFeedback(feedback.id, next);
      status = next;
    }
    if (status !== "needs-clarification") {
      warnings.push(
        `feedback ${feedback.id} left in status ${status}: cannot transition to needs-clarification`
      );
    }
  } catch (err) {
    warnings.push(`could not settle feedback ${feedback.id}: ${errMessage(err)}`);
  }
}

/**
 * Fail any active orchestration job that owns this iteration so the UI's
 * job-backed status (generation/override) does not stay "running" after
 * cancellation. Generate jobs carry only `slug`; they are only marked when
 * the cancelled row held the running single-flight slot and no running
 * iteration remains for the org.
 */
function markActiveJobsFailed(
  slug: string,
  iteration: IterationCancelRow,
  previousStatus: string,
  stillRunningForOrg: boolean
): void {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, kind, payload_json FROM jobs WHERE status IN ('queued', 'running') AND kind IN ('generate', 'override')")
    .all() as { id: number; kind: string; payload_json: string }[];
  for (const row of rows) {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(row.payload_json ?? "{}") as Record<string, unknown>;
    } catch {
      continue;
    }
    let matches = false;
    if (row.kind === "override") {
      matches = payload.iterationId === iteration.id;
    } else if (row.kind === "generate") {
      matches = payload.slug === slug && previousStatus === "running" && !stillRunningForOrg;
    }
    if (!matches) continue;
    payload.error = OPERATOR_CANCELLED_ERROR;
    db.prepare("UPDATE jobs SET status = 'failed', payload_json = ? WHERE id = ?").run(
      JSON.stringify(payload),
      row.id
    );
  }
}

/**
 * Discard the iteration's staged candidate when it is not the active/promoted
 * version. Idempotent and error-tolerant: a missing/already-discarded/
 * superseded/active version is skipped; discard failures become warnings.
 */
async function discardStagedCandidate(
  versionId: number | null,
  discard: (versionId: number) => Promise<void>,
  warnings: string[]
): Promise<number | null> {
  if (typeof versionId !== "number") return null;
  const db = getDb();
  let row: { id: number; state: string; isActive: number } | undefined;
  try {
    row = db
      .prepare("SELECT id, state, is_active AS isActive FROM preview_versions WHERE id = ?")
      .get(versionId) as { id: number; state: string; isActive: number } | undefined;
  } catch (err) {
    warnings.push(`could not inspect version ${versionId}: ${errMessage(err)}`);
    return null;
  }
  if (!row) {
    warnings.push(`candidate version ${versionId} no longer exists`);
    return null;
  }
  // Never discard the promoted/active version, even if state metadata is odd.
  if (row.isActive === 1 || row.state === "active") return null;
  if (row.state === "discarded") return null;
  if (row.state !== "candidate") return null;
  try {
    await discard(versionId);
    return versionId;
  } catch (err) {
    // Handle a race where another actor already discarded it (idempotent).
    let now: { state: string; isActive: number } | undefined;
    try {
      now = db
        .prepare("SELECT state, is_active AS isActive FROM preview_versions WHERE id = ?")
        .get(versionId) as { state: string; isActive: number } | undefined;
    } catch {
      now = undefined;
    }
    if (now?.state === "discarded") return null;
    warnings.push(`could not discard candidate version ${versionId}: ${errMessage(err)}`);
    return null;
  }
}

async function cancelOne(
  slug: string,
  row: IterationCancelRow,
  deps: CancelDeps
): Promise<CancelledIterationOutcome> {
  const feedbackIds = linkedFeedbackIds(row.id);
  const warnings: string[] = [];
  const previousStatus = row.status;

  // Record the terminal status first, synchronously, so the single-flight
  // slot is released and the pipeline's cooperative cancellation predicate
  // observes it before any async cleanup (candidate discard/proc stop).
  try {
    transitionIteration(row.id, "failed", {
      phase: OPERATOR_CANCELLED_PHASE,
      error: OPERATOR_CANCELLED_ERROR,
    });
  } catch (err) {
    const current = getDb()
      .prepare("SELECT status, phase, error, version_id FROM customization_iterations WHERE id = ?")
      .get(row.id) as IterationCancelRow | undefined;
    if (isCancelledRow(current ?? undefined)) {
      return {
        iterationId: row.id,
        previousStatus,
        status: "failed",
        alreadyCancelled: true,
        feedbackIds,
        discardedVersionId: null,
        warnings,
      };
    }
    throw err;
  }

  const stillRunning =
    (getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM customization_iterations WHERE organization_id = (SELECT organization_id FROM customization_iterations WHERE id = ?) AND status = 'running'"
      )
      .get(row.id) as { n: number }).n > 0;
  try {
    markActiveJobsFailed(slug, row, previousStatus, stillRunning);
  } catch (err) {
    warnings.push(`could not update active jobs: ${errMessage(err)}`);
  }

  for (const feedbackId of feedbackIds) {
    const feedback = getFeedback(feedbackId);
    if (!feedback) continue;
    settleCancelledFeedback(row.id, feedback, warnings);
  }

  const discardedVersionId = await discardStagedCandidate(
    row.version_id,
    deps.discardCandidate ?? realDiscardCandidate,
    warnings
  );

  return {
    iterationId: row.id,
    previousStatus,
    status: "failed",
    alreadyCancelled: false,
    feedbackIds,
    discardedVersionId,
    warnings,
  };
}

function alreadyCancelledOutcome(row: IterationCancelRow): CancelledIterationOutcome {
  return {
    iterationId: row.id,
    previousStatus: row.status,
    status: "failed",
    alreadyCancelled: true,
    feedbackIds: linkedFeedbackIds(row.id),
    discardedVersionId: null,
    warnings: [],
  };
}

/**
 * Cancel active (`running`/`paused`) iteration(s) for one org. With an
 * explicit iteration id only that iteration is targeted (it must belong to
 * the org and be running or paused). Without an id every active running/
 * paused iteration for the org is cancelled, newest first. Repeating the
 * call after cancellation is idempotent and returns `alreadyCancelled`.
 */
export async function cancelIteration(
  orgRef: string | number,
  iterationId?: number,
  deps: CancelDeps = {}
): Promise<CancelResult> {
  runMigrations();
  if (iterationId !== undefined && (!Number.isInteger(iterationId) || iterationId < 1)) {
    throw new Error(`invalid iteration id ${JSON.stringify(iterationId)}`);
  }
  const org = resolveOrg(orgRef);
  const db = getDb();

  if (iterationId !== undefined) {
    const row = db
      .prepare(
        "SELECT id, status, phase, error, version_id FROM customization_iterations WHERE id = ? AND organization_id = ?"
      )
      .get(iterationId, org.id) as IterationCancelRow | undefined;
    if (!row) {
      throw new Error(`unknown iteration ${iterationId} for org ${JSON.stringify(org.slug)}`);
    }
    if (isCancelledRow(row)) {
      return {
        orgId: org.id,
        slug: org.slug,
        results: [alreadyCancelledOutcome(row)],
        cancelledCount: 0,
      };
    }
    if (row.status !== "running" && row.status !== "paused") {
      throw new Error(
        `iteration ${iterationId} is ${row.status}: only running or paused iterations can be cancelled`
      );
    }
    const result = await cancelOne(org.slug, row, deps);
    return { orgId: org.id, slug: org.slug, results: [result], cancelledCount: 1 };
  }

  const rows = db
    .prepare(
      "SELECT id, status, phase, error, version_id FROM customization_iterations WHERE organization_id = ? AND status IN ('running', 'paused') ORDER BY id DESC"
    )
    .all(org.id) as IterationCancelRow[];
  if (rows.length === 0) {
    const latest = db
      .prepare(
        "SELECT id, status, phase, error, version_id FROM customization_iterations WHERE organization_id = ? ORDER BY id DESC LIMIT 1"
      )
      .get(org.id) as IterationCancelRow | undefined;
    if (latest && isCancelledRow(latest)) {
      return {
        orgId: org.id,
        slug: org.slug,
        results: [alreadyCancelledOutcome(latest)],
        cancelledCount: 0,
      };
    }
    throw new Error(
      `no active iteration (running or paused) for org ${JSON.stringify(org.slug)}: nothing to cancel`
    );
  }

  const results: CancelledIterationOutcome[] = [];
  for (const row of rows) {
    results.push(await cancelOne(org.slug, row, deps));
  }
  return {
    orgId: org.id,
    slug: org.slug,
    results,
    cancelledCount: results.filter((r) => !r.alreadyCancelled).length,
  };
}

/** Type guard for callers that only need to know whether a row is cancellable. */
export function isCancellableIterationStatus(status: string): status is IterationStatus {
  return status === "running" || status === "paused";
}
