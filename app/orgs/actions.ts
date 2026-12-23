"use server";

import { enqueueJob, getDb } from "../../lib/db";
import {
  iterationOperatorDetailByIdFor,
  iterationStatusByIdFor,
  latestIterationByStatusFor,
} from "../../lib/loop-status";
import { createOrganization, getOrganization, type BusinessType } from "../../lib/orgs";
import { listFeedback } from "../../lib/feedback";
import { listUnbridgedApprovedSpecs } from "../../lib/specs";
import { generateInitialVersion } from "../../worker/generate";
import { startIteration } from "../../worker/iterations";
import { cancelIteration } from "../../worker/cancel";
import { overrideEscalation, resumeIteration, retryEscalated } from "../../worker/pipeline";
import { getVersionContext } from "../../worker/publish";
import {
  approveVersion,
  isBudgetExhausted,
  releaseToProduction,
  rollbackProduction,
} from "../../worker/release";
import { resetPreviewData } from "../../lib/seed";

/**
 * Task 4: working org server actions + the polling behind the dashboard.
 *
 * Contract (from the Task 3 report — export names and this file path are
 * fixed; the pages bind these with `.bind(null, slug[, versionId])`):
 *
 * - `createOrgAction(formData)` — validate server-side, return
 *   `{ ok: true, slug } | { error }`. Never throws to the client.
 * - `generateAction(slug)` / `iterateAction(slug)` — budget-gate, then
 *   launch the long pipeline in the background and return fast; the
 *   dashboard polls job rows via the status route.
 * - `approveAction(slug, versionId)` — re-resolve the version from the DB
 *   (client ids are never trusted: the version must belong to the slug),
 *   then freeze.
 * - `releaseAction(slug, versionId)` / `rollbackAction(slug)` — same
 *   version check; release launches in the background, rollback awaits.
 * - `resetPreviewAction(slug)` — explicit only: requires a `confirm=true`
 *   field, otherwise returns an error and never touches preview data.
 * - `resumeIterationAction(slug)` / `retryEscalationAction(slug)` — resolve
 *   the org's latest paused / escalated iteration server-side, synchronously
 *   re-check the single-flight slot + status, then launch the model pipeline
 *   in the background (generate pattern; return fast).
 * - `overrideEscalationAction(slug, reason)` — reason (trimmed, ≥10 chars)
 *   and visual-only eligibility are pre-validated synchronously (rejections
 *   surface as `{ error }` before any launch), then the restage+promote runs
 *   in the background behind a job row (releaseAction pattern).
 * - `cancelIterationAction(slug[, iterationId])` — resolves active
 *   running/paused iteration(s) server-side (optional explicit id is
 *   ownership/status checked), transitions them to the terminal
 *   operator-cancelled state, settles linked feedback, fails their active
 *   jobs, and discards non-active staged candidates. No token-budget gate.
 *
 * `.bind`-bound actions used as `<form action>` receive a trailing FormData
 * arg — every action accepts and ignores it, except `resetPreviewAction`
 * which reads `confirm` from it. Every action catches everything and
 * returns `{ error }` — nothing here throws to the client.
 */

export type OrgActionOk = { ok: true; slug?: string; [key: string]: unknown };
export type OrgActionResult = OrgActionOk | { error: string };

function err(message: unknown): { error: string } {
  return { error: message instanceof Error ? message.message : String(message) };
}

function formString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value.trim() : "";
}

const BUSINESS_TYPES: BusinessType[] = ["consulting", "agency", "services"];

/** Latest `customization_iterations` row for one org (null when none). */

function markJobDone(jobId: number): void {
  getDb().prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(jobId);
}

/** Stash the failure on the job row (jobs has no error column — same convention as worker/generate.ts). */
function markJobFailed(jobId: number, cause: unknown): void {
  const message = cause instanceof Error ? cause.message : String(cause);
  const db = getDb();
  const row = db.prepare("SELECT payload_json FROM jobs WHERE id = ?").get(jobId) as
    | { payload_json: string }
    | undefined;
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(row?.payload_json ?? "{}") as Record<string, unknown>;
  } catch {
    // Corrupt payload never blocks failure bookkeeping.
  }
  payload.error = message.slice(0, 2000);
  db.prepare("UPDATE jobs SET status = 'failed', payload_json = ? WHERE id = ?").run(
    JSON.stringify(payload),
    jobId
  );
}

/** Run a long pipeline without blocking the action; job rows carry the outcome. */
function launchInBackground(jobId: number, run: () => Promise<unknown>): void {
  run().then(
    () => markJobDone(jobId),
    (cause: unknown) => markJobFailed(jobId, cause)
  );
}

export async function createOrgAction(formData: FormData): Promise<OrgActionResult> {
  try {
    const name = formString(formData, "name");
    const slug = formString(formData, "slug");
    const businessType = formString(formData, "businessType");
    const tagline = formString(formData, "tagline");
    const businessDescription = formString(formData, "businessDescription");
    const budgetRaw = formString(formData, "tokenBudget");
    if (!name) return { error: "organization name is required" };
    if (!slug) return { error: "organization slug is required" };
    if (!(BUSINESS_TYPES as string[]).includes(businessType)) {
      return { error: `unknown businessType ${JSON.stringify(businessType)}: want one of consulting, agency, services` };
    }
    const tokenBudget = Number(budgetRaw);
    if (!Number.isInteger(tokenBudget) || tokenBudget < 1) {
      return { error: `tokenBudget must be a positive integer (got ${JSON.stringify(budgetRaw)})` };
    }
    // createOrganization reuses the shared assertValidSlug rule and rejects
    // duplicates — its throw becomes a returned error, never a client crash.
    const org = createOrganization({
      name,
      slug,
      businessType: businessType as BusinessType,
      ...(tagline ? { tagline } : {}),
      ...(businessDescription ? { businessDescription } : {}),
      tokenBudget,
    });
    return { ok: true, slug: org.slug };
  } catch (e) {
    return err(e);
  }
}

export async function generateAction(slug: string, _formData?: FormData): Promise<OrgActionResult> {
  try {
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}: create the organization first` };
    if (isBudgetExhausted(slug)) {
      return { error: `token budget exhausted for org ${JSON.stringify(slug)}: generation paused, preview untouched` };
    }
    // Long op: the pipeline writes its own `generate` job row
    // (see getGenerationStatus) and the UI polls it — return fast.
    const bg = generateInitialVersion(slug);
    bg.catch(() => {
      // Failure bookkeeping lives in generateInitialVersion (failed job row
      // with the log excerpt); never an unhandled rejection.
    });
    return { ok: true, started: true };
  } catch (e) {
    return err(e);
  }
}

export async function iterateAction(slug: string, _formData?: FormData): Promise<OrgActionResult> {
  try {
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}: create the organization first` };
    if (isBudgetExhausted(slug)) {
      return { error: `token budget exhausted for org ${JSON.stringify(slug)}: iteration paused, preview keeps serving` };
    }
    const pending = listFeedback({ slug, status: "pending" }).map((f) => f.id);
    const approvedSpecs = listUnbridgedApprovedSpecs(slug);
    if (pending.length === 0 && approvedSpecs.length === 0) {
      return {
        error: `no pending feedback or approved specs for org ${JSON.stringify(slug)}: nothing to iterate on`,
      };
    }
    // startIteration claims the batch and runs the pipeline in the
    // background — this await only covers the fast claim, not the agent turn.
    const iterationId = await startIteration(slug, pending);
    return { ok: true, iterationId };
  } catch (e) {
    return err(e);
  }
}

/** Re-resolve the client-supplied version id server-side: unknown ids and cross-org ids are rejected. */
function checkedVersionContext(slug: string, versionId: number): { error: string } | { versionId: number } {
  if (!Number.isInteger(versionId) || versionId < 1) {
    return { error: `invalid version id ${JSON.stringify(versionId)}` };
  }
  let ctx: { slug: string };
  try {
    ctx = getVersionContext(versionId);
  } catch (e) {
    return err(e);
  }
  if (ctx.slug !== slug) {
    return { error: `version ${versionId} belongs to org ${JSON.stringify(ctx.slug)}, not ${JSON.stringify(slug)}` };
  }
  return { versionId };
}

export async function approveAction(
  slug: string,
  versionId: number,
  _formData?: FormData
): Promise<OrgActionResult> {
  try {
    if (!getOrganization(slug)) return { error: `unknown org ${JSON.stringify(slug)}` };
    const checked = checkedVersionContext(slug, versionId);
    if ("error" in checked) return checked;
    if (isBudgetExhausted(slug)) {
      return { error: `token budget exhausted for org ${JSON.stringify(slug)}: approvals paused, preview keeps serving` };
    }
    const approvalId = await approveVersion(versionId);
    return { ok: true, approvalId };
  } catch (e) {
    return err(e);
  }
}

export async function releaseAction(
  slug: string,
  versionId: number,
  _formData?: FormData
): Promise<OrgActionResult> {
  try {
    if (!getOrganization(slug)) return { error: `unknown org ${JSON.stringify(slug)}` };
    const checked = checkedVersionContext(slug, versionId);
    if ("error" in checked) return checked;
    if (isBudgetExhausted(slug)) {
      return { error: `token budget exhausted for org ${JSON.stringify(slug)}: release paused, preview keeps serving` };
    }
    // Long op (clean rebuild, snapshot, proc starts, readyz gate): enqueue
    // a `release` job and run in the background — return fast.
    const jobId = enqueueJob("release", { slug, versionId });
    getDb().prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(jobId);
    launchInBackground(jobId, () => releaseToProduction(versionId));
    return { ok: true, started: true, jobId };
  } catch (e) {
    return err(e);
  }
}

export async function rollbackAction(slug: string, _formData?: FormData): Promise<OrgActionResult> {
  try {
    if (!getOrganization(slug)) return { error: `unknown org ${JSON.stringify(slug)}` };
    // Restore + prior-release restart in the background (pg_restore,
    // rebuild, readyz gate); the active production release row carries the
    // outcome and the UI re-reads it.
    const jobId = enqueueJob("rollback", { slug });
    getDb().prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(jobId);
    launchInBackground(jobId, () => rollbackProduction(slug));
    return { ok: true, started: true, jobId };
  } catch (e) {
    return err(e);
  }
}

export async function resetPreviewAction(slug: string, formData?: FormData): Promise<OrgActionResult> {
  try {
    // Explicit-only gate first: without confirm=true nothing is resolved
    // and nothing is touched — return an error, never reset.
    const confirm = formData?.get("confirm");
    if (confirm !== "true") {
      return { error: `preview data reset for org ${JSON.stringify(slug)} requires confirm=true: pass an explicit confirmation to proceed` };
    }
    if (!getOrganization(slug)) return { error: `unknown org ${JSON.stringify(slug)}` };
    const counts = await resetPreviewData(slug);
    return { ok: true, slug, counts };
  } catch (e) {
    return err(e);
  }
}

// ---------------------------------------------------------------------------
// Operator surface (Task 11): resume / override / retry
// ---------------------------------------------------------------------------

/**
 * These actions have no authenticated user identity (the dashboard is
 * localhost/no-auth — see app/api/orgs/[slug]/status/route.ts), so the
 * override actor recorded on the stage artifact is the stable "operator".
 */
const OPERATOR_ACTOR = "operator";

/**
 * Synchronous single-flight pre-check: the pipeline functions claim the
 * org's `running` slot as their first step, and that claim throws if
 * another iteration holds it. Checking here — in the same synchronous
 * stretch as the launch invocation below (no `await` between check and
 * launch, and the pipeline's claim runs in its synchronous prefix) —
 * surfaces that failure as `{ error }` instead of a swallowed background
 * rejection after `{ ok: true }` already returned.
 */
function runningSlotError(slug: string, organizationId: number): { error: string } | null {
  const running = latestIterationByStatusFor(organizationId, "running");
  if (!running) return null;
  return {
    error:
      `iteration ${running.id} is already running for org ${JSON.stringify(slug)}: ` +
      `the single-flight slot is held — wait for it to settle, then retry`,
  };
}

/** Synchronous status re-check of a just-resolved iteration id (see above). */
function staleStatusError(
  slug: string,
  iterationId: number,
  expected: "paused" | "escalated",
  verb: string
): { error: string } | null {
  const current = iterationStatusByIdFor(iterationId);
  if (current?.status === expected) return null;
  return {
    error:
      `iteration ${iterationId} is no longer ${expected} for org ${JSON.stringify(slug)} ` +
      `(status ${current?.status ?? "missing"}): nothing to ${verb}`,
  };
}

/**
 * Explicit resume of the org's latest paused iteration. The iteration is
 * resolved server-side from the slug (latest = highest id among `paused`
 * rows — see latestIterationByStatusFor); the client never supplies an id.
 * Slot + status are re-checked synchronously immediately before launch
 * (no `await` in between), then the resumed pipeline — model stages for
 * minutes — launches in the background like generateAction: infra
 * failures re-pause the iteration (recorded on its row) and the dashboard
 * pill shows the settled state.
 */
export async function resumeIterationAction(
  slug: string,
  _formData?: FormData
): Promise<OrgActionResult> {
  try {
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}` };
    const paused = latestIterationByStatusFor(org.id, "paused");
    if (!paused) {
      return { error: `no paused iteration for org ${JSON.stringify(slug)}: nothing to resume` };
    }
    if (isBudgetExhausted(slug)) {
      return { error: `token budget exhausted for org ${JSON.stringify(slug)}: resume paused, preview keeps serving` };
    }
    const slotError = runningSlotError(slug, org.id);
    if (slotError) return slotError;
    const staleError = staleStatusError(slug, paused.id, "paused", "resume");
    if (staleError) return staleError;
    const bg = resumeIteration(paused.id);
    bg.catch(() => {
      // Failure bookkeeping lives on the iteration row (paused/escalated
      // with the stage error); never an unhandled rejection.
    });
    return { ok: true, started: true, iterationId: paused.id };
  } catch (e) {
    return err(e);
  }
}

/**
 * The override reason from whichever shape the caller used: an explicit
 * string argument (programmatic/page-wrapper calls), the reason field of
 * a FormData passed as the second argument (direct `.bind(null, slug)`
 * form actions receive FormData there), or the trailing form's field.
 */
function overrideReasonText(reason: unknown, formData?: FormData): string {
  if (typeof reason === "string" && reason.trim().length > 0) return reason.trim();
  if (reason instanceof FormData) {
    const fromForm = formString(reason, "reason");
    if (fromForm) return fromForm;
  }
  if (typeof reason === "string") return reason.trim();
  return formData ? formString(formData, "reason") : "";
}

/**
 * Promote past a visual-only escalation with a recorded reason. All
 * validation is synchronous and happens **before any launch**:
 * (1) the reason gate (explicit-only, like resetPreviewAction's confirm):
 * trimmed, at least 10 characters; (2) visual-only eligibility, mirroring
 * the pipeline's pre-claim checks in `overrideEscalation` — escalated,
 * blocking defects in the stored review report, final gates artifact not
 * failed — via the loop-status operator detail (strict report validation,
 * review_json-then-artifact precedence). Ineligible ⇒ `{ error }` with
 * the pipeline's own message, `overrideEscalation` never called.
 * Eligible ⇒ launched in the background behind a job row exactly like
 * releaseAction (restage is a full rebuild+spawn — minutes — and must not
 * tie the HTTP request to the pipeline's `running` claim; the job row
 * carries the outcome, the pipeline restores `escalated` on caught
 * failures, and boot recovery pauses any stranded `running` row).
 * No token-budget gate: override spends no model tokens.
 */
export async function overrideEscalationAction(
  slug: string,
  reason: string,
  _formData?: FormData
): Promise<OrgActionResult> {
  try {
    const reasonText = overrideReasonText(reason, _formData);
    if (reasonText.length < 10) {
      return {
        error:
          `override reason is required (at least 10 characters): record why this visual-only ` +
          `escalation is being overridden (got ${reasonText.length})`,
      };
    }
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}` };
    const escalated = latestIterationByStatusFor(org.id, "escalated");
    if (!escalated) {
      return { error: `no escalated iteration for org ${JSON.stringify(slug)}: nothing to override` };
    }
    const detail = iterationOperatorDetailByIdFor(escalated.id);
    if (!detail || !detail.overrideEligible) {
      return {
        error:
          "override is only allowed for escalations caused by blocking visual defects (critical/high review defects); " +
          "gate failures (protected path, secret scan, migration safety, scope, type, test, build) cannot be overridden",
      };
    }
    const slotError = runningSlotError(slug, org.id);
    if (slotError) return slotError;
    const jobId = enqueueJob("override", { slug, iterationId: escalated.id });
    getDb().prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(jobId);
    launchInBackground(jobId, () => overrideEscalation(escalated.id, OPERATOR_ACTOR, reasonText));
    return { ok: true, started: true, iterationId: escalated.id, jobId };
  } catch (e) {
    return err(e);
  }
}

/**
 * Operator retry of the org's latest escalated iteration (fresh pipeline
 * cycle, attempt reset by the pipeline). Resolved server-side from the
 * slug like resume, with the same synchronous slot + status re-checks
 * immediately before launch; the fresh run is a full model pipeline, so
 * it launches in the background and returns fast.
 */
export async function retryEscalationAction(
  slug: string,
  _formData?: FormData
): Promise<OrgActionResult> {
  try {
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}` };
    const escalated = latestIterationByStatusFor(org.id, "escalated");
    if (!escalated) {
      return { error: `no escalated iteration for org ${JSON.stringify(slug)}: nothing to retry` };
    }
    if (isBudgetExhausted(slug)) {
      return { error: `token budget exhausted for org ${JSON.stringify(slug)}: retry paused, preview keeps serving` };
    }
    const slotError = runningSlotError(slug, org.id);
    if (slotError) return slotError;
    const staleError = staleStatusError(slug, escalated.id, "escalated", "retry");
    if (staleError) return staleError;
    const bg = retryEscalated(escalated.id);
    bg.catch(() => {
      // Failure bookkeeping lives on the iteration row (paused/escalated
      // with the stage error); never an unhandled rejection.
    });
    return { ok: true, started: true, iterationId: escalated.id };
  } catch (e) {
    return err(e);
  }
}

/**
 * Parse an optional explicit iteration id from the second argument, a
 * FormData `iterationId` field, or the trailing bound-form FormData. The
 * caller's id is never trusted blindly: worker/cancel resolves it server-
 * side against the org and only accepts a running/paused iteration owned
 * by that org.
 */
function cancelIterationIdFrom(
  iterationIdArg: unknown,
  formData?: FormData
): { iterationId?: number } | { error: string } {
  const parseRaw = (raw: unknown): { iterationId?: number } | { error: string } => {
    if (raw === undefined || raw === null) return {};
    if (typeof raw === "number") {
      if (!Number.isInteger(raw) || raw < 1) {
        return { error: `invalid iteration id ${JSON.stringify(raw)}` };
      }
      return { iterationId: raw };
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) return {};
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 1) {
        return { error: `invalid iteration id ${JSON.stringify(raw)}` };
      }
      return { iterationId: parsed };
    }
    return { error: `invalid iteration id ${JSON.stringify(raw)}` };
  };
  let form: FormData | undefined;
  if (iterationIdArg instanceof FormData) {
    form = iterationIdArg;
  } else if (formData instanceof FormData) {
    form = formData;
  }
  if (iterationIdArg instanceof FormData) {
    const fromForm = parseRaw(formString(iterationIdArg, "iterationId"));
    if ("error" in fromForm || fromForm.iterationId !== undefined) return fromForm;
    return {};
  }
  const direct = parseRaw(iterationIdArg);
  if ("error" in direct || direct.iterationId !== undefined) return direct;
  if (!form) return {};
  return parseRaw(formString(form, "iterationId"));
}

/**
 * Operator cancel of active (running or paused) iteration(s) for an org.
 * Resolves target(s) server-side like resume/retry (an optional explicit id
 * is validated for ownership + active status); cancellation is synchronous
 * with the DB state transition and returns immediately with the outcome —
 * no model launch and no token-budget gate. A staged non-active candidate
 * is discarded best-effort; warnings are returned alongside `{ ok: true }`
 * rather than hiding the successful cancel.
 */
export async function cancelIterationAction(
  slug: string,
  iterationIdArg?: number | string | FormData,
  formData?: FormData
): Promise<OrgActionResult> {
  try {
    const idParsed = cancelIterationIdFrom(iterationIdArg, formData);
    if ("error" in idParsed) return idParsed;
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}` };
    const result = await cancelIteration(org.id, idParsed.iterationId);
    const outcomes = result.results;
    const primary = outcomes[0];
    return {
      ok: true,
      slug,
      iterationId: primary?.iterationId,
      iterationIds: outcomes.map((o) => o.iterationId),
      cancelled: result.cancelledCount,
      alreadyCancelled: outcomes.some((o) => o.alreadyCancelled),
      discardedVersionIds: outcomes
        .map((o) => o.discardedVersionId)
        .filter((v): v is number => typeof v === "number"),
      warnings: outcomes.flatMap((o) => o.warnings),
    };
  } catch (e) {
    return err(e);
  }
}
