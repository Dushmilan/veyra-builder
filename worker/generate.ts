import { getDb, runMigrations, enqueueJob } from "../lib/db";
import { getOrganization } from "../lib/orgs";
import { appUrlFor, provisionOrg as defaultProvisionOrg } from "../lib/provision";
import {
  assertAgentCredential as defaultAssertAgentCredential,
  runAgent as defaultRunAgent,
  type AgentResult,
  type RunAgentArgs,
} from "./agent";
import {
  recordVersion as defaultRecordVersion,
  validateCommit as defaultValidateCommit,
  type RecordVersionInput,
  type ValidationResult,
} from "./validate";
import {
  publishVersion as defaultPublishVersion,
  type PublishResult,
} from "./publish";
import {
  seedPreviewDb as defaultSeedPreviewDb,
  type SeedResult,
} from "../lib/seed";
import type { BusinessProfile } from "../lib/seed-templates/types";
import { isBudgetExhausted as defaultIsBudgetExhausted } from "./release";
import {
  estimateTokens as defaultEstimateTokens,
  reserveTokens as defaultReserveTokens,
} from "../lib/tokens";

/**
 * Task 2 initial-generation pipeline: org business profile → first
 * published preview version (v1).
 *
 * Order: resolve org → budget gate (BEFORE the agent turn) →
 * provisionOrg (idempotent) → first-build prompt → reserve estimate →
 * runAgent → validateCommit (failure records a validation_runs row, no
 * version row, no publish) → recordVersion (inactive) → seedPreviewDb →
 * publishVersion (flips active). Every run is wrapped in a `generate`
 * jobs-table row so getGenerationStatus can report progress; any failure
 * marks the job failed with the log excerpt and rethrows.
 *
 * All external effects go through GenerateDeps with real defaults —
 * mirrors the IterationDeps pattern in worker/iterations.ts.
 */

export interface GenerateDeps {
  /** Per-org provision (default: real provisionOrg — idempotent). */
  provisionOrg?: (slug: string) => Promise<{ worktree: string }>;
  /** Sandboxed agent turn (default: real runAgent). */
  runAgent?: (args: RunAgentArgs) => Promise<AgentResult>;
  /** Validation gates (default: real validateCommit without its own row — generate.ts owns the row). */
  validateCommit?: (sha: string) => ValidationResult;
  /** Version record (default: real recordVersion, inactive until publish). */
  recordVersion?: (input: RecordVersionInput) => number;
  /** Preview DB seed (default: real seedPreviewDb). */
  seedPreviewDb?: (slug: string, profile: BusinessProfile) => Promise<SeedResult>;
  /** Atomic publish (default: real publishVersion). */
  publishVersion?: (versionId: number) => Promise<PublishResult>;
  /** Token budget gate (default: real isBudgetExhausted). */
  isBudgetExhausted?: (slug: string) => boolean;
  /** Wall-clock cap for the agent turn (default: 30 min — first builds are long). */
  timeoutMs?: number;
  /** Ledger reserve (default: real reserveTokens). */
  reserveTokens?: (sessionId: number, n: number) => number;
  /** Pre-run estimate (default: real estimateTokens). */
  estimateTokens?: (prompt: string) => number;
  /** Preview URL (default: real appUrlFor — pure, no I/O). */
  appUrlFor?: (slug: string) => string;
  /** Credential preflight (default: real assertAgentCredential — fails the job before any spend). */
  assertAgentCredential?: () => string;
}

export interface GenerateResult {
  versionId: number;
  commitSha: string;
  previewUrl: string;
}

export type GenerationStatus = "queued" | "running" | "done" | "failed" | "none";

export interface GenerationStatusInfo {
  status: GenerationStatus;
  jobId: number | null;
  error: string | null;
}

const VALIDATION_LOG_EXCERPT = 2000;
const JOB_ERROR_EXCERPT = 2000;

/**
 * First-build prompt from the stored project profile. Constrains the
 * agent: work only in the worktree, respect protected paths, commit when
 * done, output the commit SHA.
 */
export function buildFirstBuildPrompt(
  profile: BusinessProfile,
  ctx: { slug: string; worktree: string }
): string {
  return [
    `You are customizing the VEYRA app for a new customer organization "${ctx.slug}". This is the initial build — scaffold their customized preview.`,
    `Business name: ${profile.businessName}`,
    `Business type: ${profile.businessType}`,
    ...(profile.tagline ? [`Tagline: ${profile.tagline}`] : []),
    "Constraints:",
    `- Work only in the worktree at ${ctx.worktree}. Do not touch files outside it.`,
    "- Respect protected paths: never modify Makefile, .github/, deploy/, scripts/, any next.config.ts, .opencode/, or landed files under backend/migrations/ (new migration files are allowed but must be append-only).",
    "- Keep the existing test suite green.",
    "When done, commit the result and output the commit SHA of your commit.",
  ].join("\n\n");
}

function setJobRunning(jobId: number): void {
  getDb().prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(jobId);
}

/** Mark the job failed and stash the log excerpt in its payload (jobs has no error column). */
function failJob(jobId: number, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  const db = getDb();
  const row = db
    .prepare("SELECT payload_json FROM jobs WHERE id = ?")
    .get(jobId) as { payload_json: string } | undefined;
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(row?.payload_json ?? "{}") as Record<string, unknown>;
  } catch {
    // Corrupt payload never blocks failure bookkeeping.
  }
  payload.error = message.slice(0, JOB_ERROR_EXCERPT);
  db.prepare("UPDATE jobs SET status = 'failed', payload_json = ? WHERE id = ?").run(
    JSON.stringify(payload),
    jobId
  );
}

function markJobDone(jobId: number): void {
  getDb().prepare("UPDATE jobs SET status = 'done' WHERE id = ?").run(jobId);
}

function persistValidationFailure(commitSha: string, result: ValidationResult): void {
  runMigrations();
  getDb()
    .prepare("INSERT INTO validation_runs (commit_sha, ok, checks_json, build_log) VALUES (?, 0, ?, ?)")
    .run(commitSha, JSON.stringify(result.checks), result.buildLog);
}

function summarizeValidation(result: ValidationResult): string {
  const bad = result.checks.filter((c) => !c.ok).map((c) => c.name);
  return bad.length > 0 ? `failing checks: ${bad.join(", ")}` : "validation failed";
}

/**
 * Generate the org's initial preview version: provision → agent →
 * validate → record → seed → publish. Throws when the org is unknown or
 * its token budget is exhausted (before any agent spend).
 */
export async function generateInitialVersion(
  slug: string,
  deps: GenerateDeps = {}
): Promise<GenerateResult> {
  runMigrations();
  const org = getOrganization(slug);
  if (!org || !org.project || !org.session) {
    throw new Error(`unknown org ${JSON.stringify(slug)}: create the organization first`);
  }
  const sessionId = org.session.id;
  const tokenBudget = org.session.token_budget;
  const profile: BusinessProfile = {
    businessName: org.project.profile.businessName,
    businessType: org.project.profile.businessType,
    ...(org.project.profile.tagline !== undefined ? { tagline: org.project.profile.tagline } : {}),
  };

  const jobId = enqueueJob("generate", { slug });
  setJobRunning(jobId);
  try {
    const credential = deps.assertAgentCredential ?? defaultAssertAgentCredential;
    credential();

    const exhausted = deps.isBudgetExhausted ?? defaultIsBudgetExhausted;
    if (exhausted(slug)) {
      throw new Error(
        `token budget exhausted for org ${JSON.stringify(slug)}: generation paused before the agent turn, preview untouched`
      );
    }

    const provision = deps.provisionOrg ?? defaultProvisionOrg;
    const { worktree } = await provision(slug);

    const prompt = buildFirstBuildPrompt(profile, { slug, worktree });
    const estimate = deps.estimateTokens ?? defaultEstimateTokens;
    const reserve = deps.reserveTokens ?? defaultReserveTokens;
    reserve(sessionId, estimate(prompt));

    const agent = deps.runAgent ?? defaultRunAgent;
    const result = await agent({
      slug,
      prompt,
      budget: tokenBudget,
      timeoutMs: deps.timeoutMs ?? 30 * 60_000,
    });

    const validate = deps.validateCommit ?? ((sha: string) => defaultValidateCommit(sha, { recordRun: false }));
    const validation = validate(result.commitSha);
    if (!validation.ok) {
      persistValidationFailure(result.commitSha, validation);
      throw new Error(
        `validation failed for ${result.commitSha} (${summarizeValidation(validation)}): ${validation.buildLog.slice(0, VALIDATION_LOG_EXCERPT)}`
      );
    }

    const record = deps.recordVersion ?? defaultRecordVersion;
    const versionId = record({
      slug,
      commitSha: result.commitSha,
      result: validation,
      artifactDigest: null,
    });

    const seed = deps.seedPreviewDb ?? defaultSeedPreviewDb;
    await seed(slug, profile);

    const publish = deps.publishVersion ?? defaultPublishVersion;
    await publish(versionId);

    const urlFor = deps.appUrlFor ?? appUrlFor;
    markJobDone(jobId);
    return { versionId, commitSha: result.commitSha, previewUrl: urlFor(slug) };
  } catch (err) {
    failJob(jobId, err);
    throw err;
  }
}

/** Latest `generate` job for one org (by payload slug): queued/running/done/failed, or none. */
export function getGenerationStatus(slug: string): GenerationStatusInfo {
  runMigrations();
  const rows = getDb()
    .prepare("SELECT id, payload_json, status FROM jobs WHERE kind = 'generate' ORDER BY id DESC")
    .all() as { id: number; payload_json: string; status: string }[];
  for (const row of rows) {
    let payload: { slug?: unknown; error?: unknown };
    try {
      payload = JSON.parse(row.payload_json) as { slug?: unknown; error?: unknown };
    } catch {
      continue;
    }
    if (payload.slug === slug) {
      return {
        status: row.status as GenerationStatus,
        jobId: row.id,
        error: typeof payload.error === "string" ? payload.error : null,
      };
    }
  }
  return { status: "none", jobId: null, error: null };
}
