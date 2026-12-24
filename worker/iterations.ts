import { existsSync } from "node:fs";
import { getDb, runMigrations } from "../lib/db";
import { assertValidSlug } from "../lib/git";
import { getOrganization } from "../lib/orgs";
import { seedPreviewDb } from "../lib/seed";
import {
  getLatestBriefRevision as defaultGetLatestBriefRevision,
  type BriefRevision,
} from "../lib/customization-brief";
import { transitionIteration } from "../lib/pipeline-state";
import { collectRequirementContext } from "../lib/requirement-context";
import {
  enrichRequirement,
  feedbackRequirementSource,
  specRequirementSource,
} from "../lib/requirement-enrichment";
import {
  getEffectiveRequirement,
  openBlockingClarificationsFor,
  saveRequirementEnrichment,
} from "../lib/requirement-store";
import {
  listUnbridgedApprovedSpecs,
  linkSpecsToIteration,
  readSpecPayload,
  specsForIteration,
  unlinkSpecsFromIteration,
  type SpecRow,
} from "../lib/specs";
import { estimateTokens, reserveTokens } from "../lib/tokens";
import {
  canTransition,
  getFeedback,
  transitionFeedback,
  type FeedbackRow,
  type FeedbackStatus,
} from "../lib/feedback";
import { ensureDbSession } from "./agent";
import {
  enforceEntryPointAdmission,
  formatAdmissionRefusal,
} from "../lib/admission-barrier";
import {
  buildIterationPrompt,
  diffStatFor,
  parseDiffStat,
  resolveIterationBudget,
  runPipeline,
  type FileChangeStat,
  type PipelineDeps,
} from "./pipeline";
import type { ValidationResult } from "./validate";
import {
  getVersionContext,
  publishVersion,
  releaseDirFor,
  type PublishDeps,
  type PublishResult,
} from "./publish";
import { captureScreenshot } from "./screenshots";
import { finishJob } from "./index";

export { buildIterationPrompt, diffStatFor, parseDiffStat, resolveIterationBudget };
export type { FileChangeStat };

/**
 * Task 9 iteration engine: closes the Preview → Feedback → Iteration loop.
 *
 * Pipeline per iteration: collect pending → analyze (here) → the shared
 * multi-agent pipeline (worker/pipeline.ts: plan → implement → gates →
 * stage → capture → review → promote, with corrections/escalation) →
 * mark items completed (or needs-clarification with a reason — never
 * silently dropped) → new version. Single-flight per org is enforced by
 * the `idx_iterations_single_flight` partial unique index (one `running`
 * row per org; paused/escalated rows do not block new work, and the
 * index backstops resume/retry transitions): a second `startIteration`
 * while one runs records its items on a `queued` iteration row and
 * rejects with a `/queued/i` error.
 *
 * `startIteration` resolves with the iteration id as soon as the batch is
 * claimed (status `running`); the pipeline continues in the background so
 * callers (and the verbatim queueing test) observe the running state.
 * Await `waitForIteration` for the terminal outcome (completed / failed /
 * paused / escalated — the latter two await an explicit operator action).
 */

export type OrgRef = string | number;

export type IterationStatus = "queued" | "running" | "paused" | "escalated" | "completed" | "failed";

export interface IterationDeps {
  /** Validation gates, passed through to the pipeline (default: real validateCommit). */
  validateCommit?: (sha: string) => ValidationResult;
  /** Screenshot capture for batched items (default: real captureScreenshot). */
  captureScreenshot?: (feedbackId: number) => Promise<string>;
  /** Diff text for the agent commit, passed through (default: git show in the org worktree). */
  diffStat?: (slug: string, sha: string) => string;
  /** Token budget reserved at iteration start (default 500k, see resolveIterationBudget). */
  tokenBudget?: number;
  /** Model override forwarded to pipeline agent turns. */
  model?: string;
  /** Pipeline-wide wall-clock cap forwarded to plan/implement/review turns. */
  timeoutMs?: number;
  /** Optional per-stage wall-clock overrides (plan/implement/review). */
  stageTimeouts?: PipelineDeps["stageTimeouts"];
  /** Latest customization brief resolver (default: real getLatestBriefRevision). */
  getLatestBriefRevision?: (organizationId: number) => BriefRevision | null;
  /** Candidate app-spec/seed apply seam (default: pipeline's real HTTP apply). */
  applyAppSpec?: PipelineDeps["applyAppSpec"];
  /**
   * Shared-pipeline stage seams (Task 10). Agent/publish fakes belong
   * here, scripted per role with the real stage/promote/discard split —
   * there is no legacy single-turn compat shim (fix round 1, I3).
   */
  pipeline?: PipelineDeps;
}

export interface IterationSummary {
  id: number;
  organizationId: number;
  status: IterationStatus;
  versionId: number | null;
  error: string | null;
  createdAt: string;
  feedbackIds: number[];
  /** Current pipeline stage (customization_iterations.phase), or null. */
  phase: string | null;
  /** Current pipeline attempt (0 = original, 1–2 = corrections). */
  attempt: number;
  /** True while the iteration awaits an operator decision post-escalation. */
  escalated: boolean;
  /** True while the iteration is paused after an infrastructure failure. */
  paused: boolean;
}

export interface VersionHistoryEntry {
  id: number;
  slug: string;
  commitSha: string;
  artifactDigest: string | null;
  isActive: boolean;
  validationOk: boolean | null;
  validationChecks: { name: string; ok: boolean }[];
  createdAt: string;
  feedbackIds: number[];
  iterationIds: number[];
}

/** In-flight background pipelines (observability only; DB is the arbiter). */
const inFlight = new Set<Promise<void>>();

export function __resetIterationsForTests(): void {
  inFlight.clear();
}

function resolveOrg(org: OrgRef): { id: number; slug: string } {
  runMigrations();
  const db = getDb();
  if (typeof org === "number") {
    const row = db
      .prepare("SELECT id, slug FROM organizations WHERE id = ?")
      .get(org) as { id: number; slug: string } | undefined;
    if (!row) throw new Error(`unknown organization id ${org}`);
    return row;
  }
  assertValidSlug(org);
  const row = db
    .prepare("SELECT id, slug FROM organizations WHERE slug = ?")
    .get(org) as { id: number; slug: string } | undefined;
  if (!row) throw new Error(`unknown org slug ${JSON.stringify(org)}`);
  return row;
}

function setItemNote(iterationId: number, feedbackId: number, note: string): void {
  getDb()
    .prepare("UPDATE iteration_feedback SET note = ? WHERE iteration_id = ? AND feedback_id = ?")
    .run(note, iterationId, feedbackId);
}

/**
 * Step one item toward a terminal status through the operator status
 * machine (accepted can only reach needs-clarification via implementing).
 * Terminal items are left in place — the note is still recorded.
 */
function settleItem(iterationId: number, feedbackId: number, target: "completed" | "needs-clarification", note: string): void {
  setItemNote(iterationId, feedbackId, note);
  const current = getFeedback(feedbackId);
  if (!current || current.status === target) return;
  let status = current.status;
  for (let i = 0; i < 4 && status !== target; i++) {
    let next: FeedbackStatus = target;
    if (!canTransition(status, target)) {
      if (status === "accepted") next = "implementing";
      else return;
    }
    transitionFeedback(feedbackId, next);
    status = next;
  }
}

function failIteration(iterationId: number, items: FeedbackRow[], reason: string): void {
  // Status changes go through the transition table (worker/pipeline.ts
  // owns completed/paused/escalated for its paths; this is only the
  // claim-failure / unexpected-escape fallback, from running/paused).
  try {
    transitionIteration(iterationId, "failed", { error: reason });
  } catch {
    // Already terminal (or escalated, which cannot fail): leave the row
    // for the operator, still settle the items with the reason.
  }
  for (const item of items) settleItem(iterationId, item.id, "needs-clarification", reason);
}

function getIterationItems(iterationId: number): FeedbackRow[] {
  const ids = getDb()
    .prepare("SELECT feedback_id FROM iteration_feedback WHERE iteration_id = ? ORDER BY feedback_id")
    .all(iterationId) as { feedback_id: number }[];
  const items: FeedbackRow[] = [];
  for (const { feedback_id } of ids) {
    const fb = getFeedback(feedback_id);
    if (fb) items.push(fb);
  }
  return items;
}

/**
 * Claim this iteration's queued `screenshot` jobs (Task 8 enqueues one per
 * submitted item) and capture them via worker/screenshots.ts. Best-effort:
 * a failed capture fails its job, never the iteration.
 */
async function claimItemScreenshots(iterationId: number, deps: IterationDeps): Promise<void> {
  const capture = deps.captureScreenshot ?? captureScreenshot;
  const wanted = new Set(getIterationItems(iterationId).map((i) => i.id));
  if (wanted.size === 0) return;
  const db = getDb();
  const jobs = db
    .prepare("SELECT id, payload_json FROM jobs WHERE kind = 'screenshot' AND status = 'queued'")
    .all() as { id: number; payload_json: string }[];
  const mine: { jobId: number; feedbackId: number }[] = [];
  for (const job of jobs) {
    let feedbackId: unknown;
    try {
      feedbackId = (JSON.parse(job.payload_json) as { feedbackId?: unknown }).feedbackId;
    } catch {
      continue;
    }
    if (typeof feedbackId !== "number" || !wanted.has(feedbackId)) continue;
    const claimed = db
      .prepare("UPDATE jobs SET status = 'running' WHERE id = ? AND status = 'queued'")
      .run(job.id);
    if (claimed.changes === 1) mine.push({ jobId: job.id, feedbackId });
  }
  for (const m of mine) {
    try {
      await capture(m.feedbackId);
      finishJob(m.jobId, "done");
    } catch {
      try {
        finishJob(m.jobId, "failed");
      } catch {
        // Job bookkeeping must never fail the iteration.
      }
    }
  }
}

/**
 * Assemble PipelineDeps from IterationDeps: explicit `deps.pipeline`
 * fields win; the top-level fields below are honest pass-throughs with
 * identical signatures in PipelineDeps (validateCommit, diffStat,
 * tokenBudget, model). There is deliberately NO legacy single-turn
 * compat shim (fix round 1, I3): agent/publish fakes must be
 * pipeline-shaped fakes/scripts per role. Production callers inject
 * nothing here and get the real pipeline.
 */
function buildPipelineDeps(deps: IterationDeps): PipelineDeps {
  const out: PipelineDeps = { ...(deps.pipeline ?? {}) };
  out.tokenBudget ??= deps.tokenBudget;
  out.validateCommit ??= deps.validateCommit;
  out.diffStat ??= deps.diffStat;
  out.model ??= deps.model;
  out.timeoutMs ??= deps.timeoutMs;
  out.stageTimeouts ??= deps.stageTimeouts;
  out.latestBrief ??= deps.getLatestBriefRevision ?? deps.pipeline?.latestBrief ?? defaultGetLatestBriefRevision;
  if (deps.applyAppSpec) out.applyAppSpec ??= deps.applyAppSpec;
  return out;
}

/**
 * Workstream B: hybrid requirement enrichment before the pipeline plans.
 *
 * Any feedback item or linked approved spec that has no effective structured
 * requirement yet goes through `enrichRequirement` (LLM when configured, else
 * the deterministic explicit-only fallback) and the result is persisted.
 * Answers already in the store are never overwritten. Returns the blocking
 * questions that stop implementation until the customer answers them.
 */
async function enrichIterationRequirements(
  slug: string,
  items: FeedbackRow[],
  specs: SpecRow[]
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const pendingFeedback = items.filter(
    (item) => getEffectiveRequirement("feedback", item.id) === null
  );
  const pendingSpecs = specs.filter(
    (spec) => getEffectiveRequirement("spec", spec.id) === null
  );
  if (pendingFeedback.length > 0 || pendingSpecs.length > 0) {
    const context = collectRequirementContext(slug);
    for (const item of pendingFeedback) {
      const result = await enrichRequirement({
        slug,
        context,
        source: feedbackRequirementSource([item]),
      });
      saveRequirementEnrichment({
        slug,
        subjectKind: "feedback",
        subjectId: item.id,
        mode: result.mode,
        contextHash: result.contextHash,
        requirement: result.requirement,
      });
    }
    for (const spec of pendingSpecs) {
      const result = await enrichRequirement({
        slug,
        context,
        source: specRequirementSource({
          id: spec.id,
          title: spec.title,
          payload: readSpecPayload(spec),
        }),
      });
      saveRequirementEnrichment({
        slug,
        subjectKind: "spec",
        subjectId: spec.id,
        mode: result.mode,
        contextHash: result.contextHash,
        requirement: result.requirement,
      });
    }
  }
  const blockers: string[] = [];
  for (const item of items) {
    const open = openBlockingClarificationsFor("feedback", item.id);
    if (open.length > 0) {
      blockers.push(
        `feedback #${item.id}: ${open.map((c) => `${c.id} — ${c.question}`).join("; ")}`
      );
    }
  }
  for (const spec of specs) {
    const open = openBlockingClarificationsFor("spec", spec.id);
    if (open.length > 0) {
      blockers.push(`spec #${spec.id}: ${open.map((c) => `${c.id} — ${c.question}`).join("; ")}`);
    }
  }
  if (blockers.length > 0) {
    return { ok: false, reason: `needs clarification: ${blockers.join(" | ")}`.slice(0, 4000) };
  }
  return { ok: true };
}

async function runIterationAsync(iterationId: number, slug: string, deps: IterationDeps): Promise<void> {
  const iterationOrg = getDb()
    .prepare("SELECT organization_id AS id FROM customization_iterations WHERE id = ?")
    .get(iterationId) as { id: number } | undefined;
  if (iterationOrg) {
    const admission = enforceEntryPointAdmission({
      organizationId: iterationOrg.id,
      entryPoint: "runIterationAsync",
      operationKind: "iteration_pipeline",
      iterationId,
    });
    if (!admission.proceed) {
      // Refusal leaves state untouched; the already-created iteration remains
      // visible to the operator instead of being failed/marked verified.
      return;
    }
  }
  try {
    await claimItemScreenshots(iterationId, deps);
    const items = getIterationItems(iterationId);
    const specs = specsForIteration(iterationId);

    // Enrich requirements before accepting the batch: a blocking question
    // parks the iteration instead of letting the planner guess an answer.
    let enrichment: { ok: true } | { ok: false; reason: string };
    try {
      enrichment = await enrichIterationRequirements(slug, items, specs);
    } catch (err) {
      if (specs.length > 0) unlinkSpecsFromIteration(iterationId);
      failIteration(
        iterationId,
        items,
        `requirement enrichment failed: ${(err as Error).message}`
      );
      return;
    }
    if (!enrichment.ok) {
      // Un-bridge specs so they bridge again once the customer answers.
      if (specs.length > 0) unlinkSpecsFromIteration(iterationId);
      failIteration(iterationId, items, enrichment.reason);
      return;
    }

    // startIteration already moved pending→analyzing; accept here (the
    // pipeline walks accepted→implementing at the implement stage).
    for (const item of items) {
      const current = getFeedback(item.id);
      if (current?.status === "analyzing") transitionFeedback(item.id, "accepted");
    }
    const pipelineDeps = buildPipelineDeps(deps);
    // Production iterations (no injected pipeline) still ensure the
    // preview DB exists before capture; injected fakes stay respected.
    if (!deps.pipeline && !pipelineDeps.prepareCandidate) {
      const profile = getOrganization(slug)?.project?.profile;
      if (profile) {
        pipelineDeps.prepareCandidate = async () => {
          await seedPreviewDb(slug, profile);
        };
      }
    }
    const iterationOrg = getDb()
      .prepare("SELECT organization_id AS id FROM customization_iterations WHERE id = ?")
      .get(iterationId) as { id: number } | undefined;
    const resolveBrief =
      deps.getLatestBriefRevision ?? deps.pipeline?.latestBrief ?? defaultGetLatestBriefRevision;
    const brief = iterationOrg ? resolveBrief(iterationOrg.id) : null;
    await runPipeline({
      iterationId,
      slug,
      kind: "iteration",
      feedbackIds: items.map((i) => i.id),
      brief,
      deps: pipelineDeps,
    });
  } catch (err) {
    try {
      failIteration(iterationId, getIterationItems(iterationId), `iteration crashed: ${(err as Error).message}`);
    } catch {
      // Last resort: the DB row keeps its running status for the operator.
    }
  }
}

/** Load and validate a batch: all ids must exist, belong to the org, and be pending. */
function loadBatchForOrg(orgId: number, ids: number[]): FeedbackRow[] {
  return ids.map((id) => {
    const fb = getFeedback(id);
    if (!fb) throw new Error(`unknown feedback id ${id}`);
    if (fb.organization_id !== orgId) {
      throw new Error(`feedback ${id} belongs to another organization`);
    }
    if (fb.status !== "pending") {
      throw new Error(`feedback ${id} is ${fb.status}: only pending items can start an iteration`);
    }
    // A blocking clarification is an unanswered requirement question: the
    // batch waits until the customer answers instead of letting the planner
    // guess. Non-blocking questions never gate.
    const blocking = openBlockingClarificationsFor("feedback", id);
    if (blocking.length > 0) {
      throw new Error(
        `feedback ${id} needs clarification before an iteration can start: ${blocking
          .map((c) => c.id)
          .join(", ")}`
      );
    }
    return fb;
  });
}

/** Ids already linked to a non-terminal iteration in one of `statuses`. */
function linkedToNonTerminal(ids: number[], statuses: IterationStatus[]): Set<number> {
  if (ids.length === 0) return new Set();
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT DISTINCT f.feedback_id AS id FROM iteration_feedback f
       JOIN customization_iterations i ON i.id = f.iteration_id
       WHERE f.feedback_id IN (${ids.map(() => "?").join(",")})
         AND i.status IN (${statuses.map(() => "?").join(",")})`
    )
    .all(...ids, ...statuses) as { id: number }[];
  return new Set(rows.map((r) => r.id));
}

/**
 * Throw when any id is already linked to a non-terminal iteration in one
 * of `statuses` (e.g. a running iteration is servicing it). Called inside
 * the claim transactions so overlapping starts cannot double-claim.
 */
function assertNotClaimed(ids: number[], statuses: IterationStatus[], reason: string): void {
  const claimed = linkedToNonTerminal(ids, statuses);
  if (claimed.size > 0) {
    throw new Error(`feedback ${[...claimed].join(", ")} is ${reason}`);
  }
}

/**
 * Start one iteration over pending feedback items and any approved change
 * specs that have not been bridged into an iteration yet. Claims the batch
 * under a `running` iteration row (single-flight per org), reserves the
 * token estimate up front, and kicks the pipeline off in the background —
 * resolves with the iteration id while it is still running.
 *
 * Approved specs with open blocking clarifications are refused up front
 * (their questions are answered on the customer spec page), same as
 * feedback carrying blocking questions.
 *
 * When an iteration is already running for the org, fresh feedback items are
 * recorded on a `queued` iteration row instead (ids already queued are
 * merged, never re-linked) and the call rejects with a `queued` error —
 * the batch is preserved, nothing is silently dropped. Approved specs stay
 * unbridged until a running claim succeeds. Drain queued feedback later
 * with `startIteration(org, await queuedFor(org))` once the runner
 * finishes.
 */
export async function startIteration(
  org: OrgRef,
  feedbackIds: number[],
  deps: IterationDeps = {}
): Promise<number> {
  runMigrations();
  const { id: orgId, slug } = resolveOrg(org);
  const ids = [...new Set(feedbackIds)];
  const bridgedSpecIds = listUnbridgedApprovedSpecs(slug).map((spec) => spec.id);
  if (ids.length === 0 && bridgedSpecIds.length === 0) {
    throw new Error("startIteration requires at least one feedback id or approved spec");
  }
  for (const specId of bridgedSpecIds) {
    const blocking = openBlockingClarificationsFor("spec", specId);
    if (blocking.length > 0) {
      throw new Error(
        `spec ${specId} needs clarification before an iteration can start: ${blocking
          .map((c) => c.id)
          .join(", ")}`
      );
    }
  }
  // Pre-check (fail fast on bad batches). Freshness is re-verified inside
  // each claim transaction below, which is the guard that actually counts.
  const items = ids.length > 0 ? loadBatchForOrg(orgId, ids) : [];
  const budget = deps.tokenBudget ?? resolveIterationBudget();
  const prompt = buildIterationPrompt(items, { slug });

  const db = getDb();
  let iterationId: number;
  try {
    const tx = db.transaction(() => {
      // Re-verify inside the transaction: closes the check-then-act gap
      // against overlapping claims (cross-process or future awaits).
      if (ids.length > 0) loadBatchForOrg(orgId, ids);
      if (bridgedSpecIds.length > 0) {
        const stillUnbridged = new Set(listUnbridgedApprovedSpecs(slug).map((s) => s.id));
        for (const specId of bridgedSpecIds) {
          if (!stillUnbridged.has(specId)) {
            throw new Error(`spec ${specId} was bridged by another iteration already`);
          }
        }
      }
      assertNotClaimed(ids, ["running"], "already claimed by a running iteration");
      const row = db
        .prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'running') RETURNING id")
        .get(orgId) as { id: number };
      const admission = enforceEntryPointAdmission({
        organizationId: orgId,
        entryPoint: "startIteration",
        operationKind: "iteration_start",
        iterationId: row.id,
      });
      if (!admission.proceed) {
        throw new Error(formatAdmissionRefusal("startIteration", admission));
      }
      const link = db.prepare("INSERT INTO iteration_feedback (iteration_id, feedback_id) VALUES (?, ?)");
      for (const id of ids) link.run(row.id, id);
      if (bridgedSpecIds.length > 0) linkSpecsToIteration(row.id, bridgedSpecIds);
      return row.id;
    });
    iterationId = tx();
  } catch (err) {
    if ((err as { code?: string })?.code === "SQLITE_CONSTRAINT_UNIQUE") {
      if (ids.length === 0) {
        throw new Error(
          `iteration already running for org ${JSON.stringify(slug)}: approved specs stay queued for the next start`
        );
      }
      const queuedId = db.transaction(() => {
        loadBatchForOrg(orgId, ids);
        assertNotClaimed(ids, ["running"], "already claimed by a running iteration; not queued");
        // Merge: ids already sitting on a queued iteration stay there —
        // re-linking would double-claim them when the queue drains.
        const alreadyQueued = linkedToNonTerminal(ids, ["queued"]);
        const freshIds = ids.filter((id) => !alreadyQueued.has(id));
        if (freshIds.length === 0) {
          const existing = db
            .prepare(
              `SELECT f.iteration_id AS id FROM iteration_feedback f
               JOIN customization_iterations i ON i.id = f.iteration_id
               WHERE f.feedback_id = ? AND i.organization_id = ? AND i.status = 'queued'
               ORDER BY f.iteration_id LIMIT 1`
            )
            .get(ids[0], orgId) as { id: number };
          throw new Error(
            `iteration already running for org ${JSON.stringify(slug)}: feedback already queued (iteration ${existing.id})`
          );
        }
        const row = db
          .prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'queued') RETURNING id")
          .get(orgId) as { id: number };
        const link = db.prepare("INSERT INTO iteration_feedback (iteration_id, feedback_id) VALUES (?, ?)");
        for (const id of freshIds) link.run(row.id, id);
        return row.id;
      })();
      throw new Error(
        `iteration already running for org ${JSON.stringify(slug)}: feedback queued (iteration ${queuedId})`
      );
    }
    throw err;
  }

  // Token budget: reserve the batch estimate only once the running claim
  // succeeded — a queued (or rejected) start must not touch the ledger.
  // Actuals are recorded per agent run by runAgent itself (Tasks 4/10 own
  // the ledger — reused here, not reinvented).
  const sessionId = ensureDbSession(slug, budget);
  reserveTokens(sessionId, estimateTokens(prompt));

  try {
    for (const item of items) transitionFeedback(item.id, "analyzing");
  } catch (err) {
    failIteration(iterationId, items, `could not claim batch: ${(err as Error).message}`);
    throw err;
  }

  const bg = runIterationAsync(iterationId, slug, deps);
  inFlight.add(bg);
  bg.finally(() => inFlight.delete(bg));
  // Rejections are funneled into failIteration above; this guard only
  // protects against unexpected throws escaping the pipeline.
  bg.catch(() => {});
  return iterationId;
}

/** Feedback ids still waiting on `queued` iterations for one org (still pending — serviced items drop out). */
export function queuedFor(org: OrgRef): number[] {
  const { id: orgId } = resolveOrg(org);
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT f.feedback_id AS id FROM iteration_feedback f
       JOIN customization_iterations i ON i.id = f.iteration_id
       JOIN feedback_items fi ON fi.id = f.feedback_id
       WHERE i.organization_id = ? AND i.status = 'queued' AND fi.status = 'pending'
       ORDER BY f.feedback_id`
    )
    .all(orgId) as { id: number }[];
  return rows.map((r) => r.id);
}

/** Load one iteration with its batched feedback ids (null when unknown). */
export function getIteration(id: number): IterationSummary | null {
  runMigrations();
  const row = getDb()
    .prepare("SELECT * FROM customization_iterations WHERE id = ?")
    .get(id) as
    | {
        id: number;
        organization_id: number;
        status: IterationStatus;
        version_id: number | null;
        error: string | null;
        created_at: string;
        phase: string | null;
        attempt: number;
      }
    | undefined;
  if (!row) return null;
  const links = getDb()
    .prepare("SELECT feedback_id FROM iteration_feedback WHERE iteration_id = ? ORDER BY feedback_id")
    .all(id) as { feedback_id: number }[];
  return {
    id: row.id,
    organizationId: row.organization_id,
    status: row.status,
    versionId: row.version_id,
    error: row.error,
    createdAt: row.created_at,
    feedbackIds: links.map((l) => l.feedback_id),
    phase: row.phase ?? null,
    attempt: typeof row.attempt === "number" ? row.attempt : 0,
    escalated: row.status === "escalated",
    paused: row.status === "paused",
  };
}

/**
 * Poll until an iteration reaches a settled status (for tests/operators):
 * completed/failed are terminal; paused/escalated are settled-for-now
 * (the run ended; an operator resumes/retries/overrides explicitly).
 */
export async function waitForIteration(id: number, timeoutMs = 15_000): Promise<IterationSummary> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = getIteration(id);
    if (!current) throw new Error(`unknown iteration id ${id}`);
    if (
      current.status === "completed" ||
      current.status === "failed" ||
      current.status === "paused" ||
      current.status === "escalated"
    ) {
      return current;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for iteration ${id}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Revert: re-flip the preview route (DB active pointer + in-memory route)
 * to a prior version. Reuses the atomic publish machinery with the
 * version's persisted ports and existing release dir, so the flip only
 * happens after the old procs pass readyz again.
 */
export async function setActiveVersion(
  versionId: number,
  deps: PublishDeps = {}
): Promise<PublishResult & { versionId: number }> {
  const ctx = getVersionContext(versionId);
  const row = getDb()
    .prepare("SELECT api_port, web_port FROM preview_versions WHERE id = ?")
    .get(versionId) as { api_port: number | null; web_port: number | null } | undefined;
  if (row?.api_port == null || row?.web_port == null) {
    throw new Error(`cannot revert to version ${versionId}: no persisted ports (publish it first)`);
  }
  const releaseDir = releaseDirFor(versionId);
  const buildRelease = deps.buildRelease ?? (async () => {
    if (!existsSync(releaseDir)) {
      throw new Error(
        `cannot revert to version ${versionId}: release dir ${releaseDir} is gone (republish it first)`
      );
    }
    return releaseDir;
  });
  const findPorts = deps.findPorts ?? (async () => ({ apiPort: row.api_port as number, webPort: row.web_port as number }));
  // skipLiveWorktreeAssert: revert re-serves the previously staged
  // releases/<v> bundle verbatim — nothing is built from the live tree,
  // so the I-1 HEAD/clean assertion (which guards live builds) is skipped
  // here; asserting live HEAD == an older version's SHA would also make
  // every real revert refuse.
  const result = await publishVersion(versionId, { ...deps, buildRelease, findPorts, skipLiveWorktreeAssert: true });
  void ctx;
  return { ...result, versionId };
}

/** Version history for the versions page: newest first. */
export function listVersions(slug?: string): VersionHistoryEntry[] {
  runMigrations();
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT v.id, v.commit_sha, v.artifact_digest, v.is_active, v.validation_result, v.created_at, o.slug
       FROM preview_versions v
       JOIN preview_environments e ON e.id = v.environment_id
       JOIN organizations o ON o.id = e.organization_id
       WHERE (? IS NULL OR o.slug = ?)
       ORDER BY v.id DESC`
    )
    .all(slug ?? null, slug ?? null) as {
    id: number;
    commit_sha: string;
    artifact_digest: string | null;
    is_active: number;
    validation_result: string | null;
    created_at: string;
    slug: string;
  }[];
  const feedbackByVersion = db.prepare(
    "SELECT preview_version_id, id FROM feedback_items ORDER BY id"
  );
  const iterationsByVersion = db.prepare(
    "SELECT id, version_id FROM customization_iterations WHERE version_id IS NOT NULL"
  );
  const feedbackRows = feedbackByVersion.all() as { preview_version_id: number; id: number }[];
  const iterationRows = iterationsByVersion.all() as { id: number; version_id: number }[];
  return rows.map((v) => {
    let validationOk: boolean | null = null;
    let validationChecks: { name: string; ok: boolean }[] = [];
    try {
      const parsed = JSON.parse(v.validation_result ?? "null") as {
        ok?: unknown;
        checks?: unknown;
      } | null;
      if (parsed && typeof parsed.ok === "boolean") {
        validationOk = parsed.ok;
        if (Array.isArray(parsed.checks)) {
          validationChecks = (parsed.checks as { name?: unknown; ok?: unknown }[]).map((c) => ({
            name: String(c.name ?? "check"),
            ok: c.ok === true,
          }));
        }
      }
    } catch {
      // Corrupt validation JSON reads as unknown, never crashes the page.
    }
    return {
      id: v.id,
      slug: v.slug,
      commitSha: v.commit_sha,
      artifactDigest: v.artifact_digest,
      isActive: v.is_active === 1,
      validationOk,
      validationChecks,
      createdAt: v.created_at,
      feedbackIds: feedbackRows.filter((f) => f.preview_version_id === v.id).map((f) => f.id),
      iterationIds: iterationRows.filter((i) => i.version_id === v.id).map((i) => i.id),
    };
  });
}
