import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDb, runMigrations, enqueueJob } from "../lib/db";
import { dataDir } from "../lib/git";
import type { TaskContract } from "../lib/contracts";
import { getOrganization } from "../lib/orgs";
import { runPipeline, type PipelineDeps } from "./pipeline";
import { appUrlFor, provisionOrg as defaultProvisionOrg } from "../lib/provision";
import {
  assertAgentCredential as defaultAssertAgentCredential,
  type AgentResult,
  type RunAgentArgs,
} from "./agent";
import {
  validateCommit as defaultValidateCommit,
  type RecordVersionInput,
  type ValidationResult,
} from "./validate";
import type { PublishResult } from "./publish";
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
 * published preview version (v1), delegating to the shared multi-agent
 * pipeline (worker/pipeline.ts, Task 10) after creating a
 * `customization_iterations` row — first builds get the same
 * plan/review/corrections/resume/escalation as feedback iterations.
 *
 * Order: resolve org → budget gate (BEFORE the agent turn) →
 * provisionOrg (idempotent) → reserve estimate → create the iteration
 * row (running) → runPipeline(kind="generate", no feedback, profile).
 * The preview DB seed runs as the pipeline's prepareCandidate hook
 * (after gates pass, before staging — preserving the old "no seed on
 * validation failure" invariant). Validation failures record one
 * validation_runs row here (the pipeline's validateCommit runs with
 * recordRun:false, as before). Every run is wrapped in a `generate`
 * jobs-table row so getGenerationStatus can report progress; any
 * failure (including pipeline pause/escalation) marks the job failed
 * with the log excerpt and rethrows.
 *
 * All external effects go through GenerateDeps with real defaults —
 * mirrors the IterationDeps pattern in worker/iterations.ts. Legacy
 * single-turn fakes (runAgent/publishVersion) keep working through the
 * compat mapping in buildPipelineDeps; `deps.pipeline` wins per-field.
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
  /** Shared-pipeline stage fakes (Task 10); explicit fields win over legacy fields. */
  pipeline?: PipelineDeps;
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

const LEGACY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function syntheticLegacyContract(slug: string, profile: BusinessProfile): TaskContract {
  return {
    objective: `Initial build for ${profile.businessName} (${profile.businessType}) for organization ${slug}`,
    requirements: [`Scaffold the customized preview for ${profile.businessName}`],
    affectedPages: [],
    reuseComponents: [],
    allowedPaths: ["frontend/**"],
    protectedPaths: [],
    exclusions: [],
    acceptanceCriteria: [],
    testRequirements: [],
  };
}

/**
 * Map GenerateDeps onto PipelineDeps (see worker/iterations.ts for the
 * same compat rationale): explicit `deps.pipeline` wins per-field;
 * legacy single-turn `runAgent` is the implement turn only (plan/review
 * answered synthetically without calling it), legacy `publishVersion`
 * becomes stageCandidate with a no-op promote, and legacy callers get
 * inert capture/review fakes plumbed through. The preview seed runs as
 * prepareCandidate so a gate failure still never seeds.
 */
function buildPipelineDeps(deps: GenerateDeps, slug: string, profile: BusinessProfile): PipelineDeps {
  const out: PipelineDeps = { ...(deps.pipeline ?? {}) };
  out.validateCommit ??= deps.validateCommit ?? ((sha: string) => defaultValidateCommit(sha, { recordRun: false }));
  out.recordVersion ??= deps.recordVersion;
  out.prepareCandidate ??= async () => {
    const seed = deps.seedPreviewDb ?? defaultSeedPreviewDb;
    await seed(slug, profile);
  };

  const legacyAgent = deps.runAgent;
  if (!out.runAgent && legacyAgent) {
    out.runAgent = async (args) => {
      if (args.role === "plan") {
        return {
          commitSha: "0".repeat(40),
          sessionId: "ses_legacy_plan",
          usage: { input: 0, output: 0, total: 0 },
          finalText: JSON.stringify(syntheticLegacyContract(slug, profile)),
          role: "plan",
        };
      }
      if (args.role === "review") {
        return {
          commitSha: "0".repeat(40),
          sessionId: "ses_legacy_review",
          usage: { input: 0, output: 0, total: 0 },
          finalText: JSON.stringify({ verdict: "pass", defects: [] }),
          role: "review",
        };
      }
      const result = await legacyAgent({
        ...args,
        timeoutMs: args.timeoutMs ?? deps.timeoutMs ?? 30 * 60_000,
      });
      return { ...result, finalText: result.finalText ?? "", role: result.role ?? "implement" };
    };
    out.captureReviewSet ??= async (opts) => {
      const dir = join(dataDir(), "reviews", String(opts.versionId), `attempt-${opts.attempt}`);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "legacy-candidate.png");
      writeFileSync(path, LEGACY_PNG_BYTES);
      return [path];
    };
    out.runReview ??= async () => ({ verdict: "pass", defects: [] });
    // Legacy fakes carry no diff plumbing; scope sees no paths (the
    // validateCommit fake/real gates still run in full).
    out.changedPaths ??= () => [];
  }

  if (!out.stageCandidate && deps.publishVersion) {
    const publish = deps.publishVersion;
    out.stageCandidate = async (versionId) => {
      const result = await publish(versionId);
      return { versionId, reviewToken: "legacy-publish-token", apiPort: result.apiPort, webPort: result.webPort };
    };
    out.promoteCandidate ??= async () => {};
  }
  return out;
}

function createGenerateIteration(organizationId: number): number {
  runMigrations();
  try {
    const row = getDb()
      .prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'running') RETURNING id")
      .get(organizationId) as { id: number };
    return row.id;
  } catch (err) {
    if ((err as { code?: string })?.code === "SQLITE_CONSTRAINT_UNIQUE") {
      throw new Error("generation already running for this organization (single-flight): wait for it to settle, then retry");
    }
    throw err;
  }
}

/**
 * Generate the org's initial preview version: provision → create the
 * iteration row → shared pipeline (plan → implement → gates → stage →
 * capture → review → promote). Throws when the org is unknown or its
 * token budget is exhausted (before any agent spend), and when the
 * pipeline settles paused/escalated (surfaced as a failed generation
 * job; the iteration row carries the resumable/escalated state).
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

    const iterationId = createGenerateIteration(org.id);
    await runPipeline({
      iterationId,
      slug,
      kind: "generate",
      feedbackIds: [],
      profile,
      deps: buildPipelineDeps(deps, slug, profile),
    });

    const row = getDb()
      .prepare("SELECT status, version_id, phase, error, attempt FROM customization_iterations WHERE id = ?")
      .get(iterationId) as
      | { status: string; version_id: number | null; phase: string | null; error: string | null; attempt: number }
      | undefined;
    if (!row) throw new Error(`generation iteration ${iterationId} disappeared`);
    if (row.status === "completed" && row.version_id !== null) {
      const version = getDb().prepare("SELECT commit_sha FROM preview_versions WHERE id = ?").get(row.version_id) as
        | { commit_sha: string }
        | undefined;
      if (!version) throw new Error(`generation promoted version ${row.version_id} is missing`);
      const urlFor = deps.appUrlFor ?? appUrlFor;
      markJobDone(jobId);
      return { versionId: row.version_id, commitSha: version.commit_sha, previewUrl: urlFor(slug) };
    }
    if (row.status === "escalated") {
      // Gate-caused escalations keep the old behavior: exactly one
      // validation_runs row for the final attempt's commit.
      const gatesRow = getDb()
        .prepare(
          "SELECT artifact_json FROM iteration_stages WHERE iteration_id = ? AND stage = 'gates' AND attempt = ? ORDER BY id DESC LIMIT 1"
        )
        .get(iterationId, row.attempt) as { artifact_json: string | null } | undefined;
      let gates: Record<string, any> | null = null;
      try {
        gates = gatesRow?.artifact_json ? (JSON.parse(gatesRow.artifact_json) as Record<string, any>) : null;
      } catch {
        gates = null;
      }
      if (gates && gates.ok === false && typeof gates.commitSha === "string") {
        const checks = Array.isArray(gates.validation?.checks) ? gates.validation.checks : [];
        persistValidationFailure(gates.commitSha, {
          ok: false,
          checks: checks.map((c: any) => ({ name: String(c?.name ?? "check"), ok: c?.ok === true, output: String(c?.output ?? "") })),
          buildLog:
            typeof gates.validation?.buildLog === "string"
              ? gates.validation.buildLog
              : (Array.isArray(gates.failures) ? gates.failures.join("\n") : row.error ?? ""),
        });
        throw new Error(
          `validation failed for ${gates.commitSha} (${summarizeValidation({ ok: false, checks: checks as ValidationResult["checks"], buildLog: "" })}): generation escalated after gate failures: ${row.error ?? ""}`
        );
      }
      throw new Error(`generation escalated after blocking review defects: ${row.error ?? ""}`);
    }
    if (row.status === "paused") {
      throw new Error(`generation paused at stage ${row.phase}: ${row.error ?? ""}`);
    }
    throw new Error(`generation ended in status ${row.status}: ${row.error ?? ""}`);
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
