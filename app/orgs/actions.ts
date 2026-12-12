"use server";

import { enqueueJob, getDb } from "../../lib/db";
import { createOrganization, getOrganization, type BusinessType } from "../../lib/orgs";
import { listFeedback } from "../../lib/feedback";
import { generateInitialVersion } from "../../worker/generate";
import { startIteration } from "../../worker/iterations";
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
    if (pending.length === 0) {
      return { error: `no pending feedback for org ${JSON.stringify(slug)}: nothing to iterate on` };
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
