/**
 * Pipeline-redesign benchmark runner (P0-P2 implement arms).
 *
 * Arms (one isolated child process each, fresh SQLite DB + data dir per arm,
 * shared bare mirror). The active research benchmark runs `legacy` only;
 * `tasks-seq` and `tasks-par` remain defined for future comparative runs
 * (opt in explicitly with `--arms tasks-seq,tasks-par`):
 *   legacy      BUILDER_IMPLEMENT_MODE=legacy, BUILDER_TASK_PARALLEL=off
 *   tasks-seq   BUILDER_IMPLEMENT_MODE=tasks,  BUILDER_TASK_PARALLEL=off
 *   tasks-par   BUILDER_IMPLEMENT_MODE=tasks,  BUILDER_TASK_PARALLEL=on
 *
 * Per arm: seed a fresh org from the demo-copper-kettle brief (business
 * profile + latest brief revision copied from the demo DB), run the full
 * generate pipeline, then submit one identical feedback item and run a full
 * iteration. Plan/implement/validation-gates/recordVersion/scope checks are
 * the real production paths; only the arm-invariant serving layer is faked
 * (per-org Postgres provisioning, preview-DB seed, candidate staging/
 * promote, screenshot capture, candidate spec-apply over HTTP, vision
 * review) — the same injection pattern as tests/generation.test.ts, because
 * the local stack for that layer (Go toolchain builds + preview proxy) is
 * not running in this environment and it is identical across arms.
 *
 * Usage:
 *   npx tsx scripts/benchmark.ts [--root <dir>] [--demo-db <path>]
 *   npx tsx scripts/benchmark.ts --smoke [--arm-dir <dir>] [--demo-db <path>]
 *   npx tsx scripts/benchmark.ts --report-only --root <dir>
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { getDb, runMigrations } from "../lib/db";
import { createOrganization } from "../lib/orgs";
import { saveBriefRevision } from "../lib/customization-brief";
import { ensureWorktree, dataDir } from "../lib/git";
import { submitFeedback } from "../lib/feedback";
import { generateInitialVersion, type GenerateDeps } from "../worker/generate";
import { startIteration, waitForIteration, type IterationDeps } from "../worker/iterations";
import type { PipelineDeps } from "../worker/pipeline";
import type { CaptureReviewSetOptions } from "../worker/capture-review";
import {
  openBlockingClarificationsFor,
  recordClarificationAnswer,
} from "../lib/requirement-store";
import {
  exportLearningSnapshotFileBestEffort,
  importLearningSnapshotFileBestEffort,
  learningStateSummary,
  type ImportLearningResult,
  type LearningStateSummary,
} from "../lib/learning/persistence";
import {
  runLearningMaintenanceBestEffort,
  type LearningMaintenanceResult,
} from "../lib/learning/maintenance";

const MODEL = "opencode-go/deepseek-v4.1-flash";
const RESEARCH_DEFAULT_ARMS = ["legacy"] as const;
const parsedBenchTokenBudget = Number(process.env.BENCH_TOKEN_BUDGET ?? 1_000_000_000);
const BENCH_TOKEN_BUDGET =
  Number.isInteger(parsedBenchTokenBudget) && parsedBenchTokenBudget > 0
    ? parsedBenchTokenBudget
    : 1_000_000_000;
const DEMO_SLUG = "demo-copper-kettle";
const FEEDBACK_MESSAGE =
  "Two changes to the wholesale app: (1) On the dashboard, add a 'Low stock' panel listing coffee products priced under 20 per kilogram, showing each product's roast level. (2) On the customers list, add a search box that filters customers by business name as you type, and show the matching count. Keep everything else unchanged.";
const CLARIFICATION_SEARCH_ANSWER =
  "Use case-insensitive substring matching on the customer's business name for the as-you-type search. Keep the matching count in sync with the filtered results.";
const CLARIFICATION_DEFAULT_ANSWER =
  "Use the simplest reasonable rule consistent with the brief and keep everything else unchanged.";

function clarificationAnswerFor(id: string, question: string): string {
  if (/search|match|filter/i.test(`${id} ${question}`)) return CLARIFICATION_SEARCH_ANSWER;
  return CLARIFICATION_DEFAULT_ANSWER;
}
const ARM_TIMEOUT_MS = Number(process.env.BENCH_ARM_TIMEOUT_MS ?? 2 * 60 * 60_000);
const ITERATION_TIMEOUT_MS = Number(process.env.BENCH_ITERATION_TIMEOUT_MS ?? 90 * 60_000);
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
);
const EMPTY_COUNTS = {
  users: 0, workspaces: 0, spaces: 0, folders: 0, lists: 0, tasks: 0,
  savedViews: 0, templates: 0, clients: 0, projects: 0, invoices: 0,
};

interface ArmConfig {
  name: string;
  implementMode: "legacy" | "tasks";
  taskParallelism: "off" | "on";
  domainDriven?: boolean;
  apiPort: number;
  webPort: number;
}
const ARMS: ArmConfig[] = [
  { name: "legacy", implementMode: "legacy", taskParallelism: "off", apiPort: 4911, webPort: 5911 },
  { name: "legacy-domain", implementMode: "legacy", taskParallelism: "off", domainDriven: true, apiPort: 4914, webPort: 5914 },
  { name: "tasks-seq", implementMode: "tasks", taskParallelism: "off", apiPort: 4912, webPort: 5912 },
  { name: "tasks-par", implementMode: "tasks", taskParallelism: "on", apiPort: 4913, webPort: 5913 },
];

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[a] = next;
      i++;
    } else {
      out[a] = true;
    }
  }
  return out;
}

function argStr(args: Record<string, string | true>, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" ? v : undefined;
}

function learningStatePathForArm(armName: string, explicitDir?: string): string {
  const envPath = process.env.BUILDER_LEARNING_STATE_PATH;
  if (envPath) return resolve(envPath);
  const dir = explicitDir
    ? resolve(explicitDir)
    : join(process.cwd(), "data", "learning", "benchmark-arms");
  return join(dir, `${armName}.json`);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function truncate(value: unknown, max = 400): unknown {
  if (typeof value === "string" && value.length > max) return `${value.slice(0, max)}…`;
  if (Array.isArray(value)) return value.map((v) => truncate(v, max));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = truncate(v, max);
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Demo seeding
// ---------------------------------------------------------------------------

interface SeededOrg {
  orgId: number;
  slug: string;
  baselineSha: string | null;
  briefRevision: number;
}

function seedFromDemo(slug: string, demoDbPath: string): SeededOrg {
  const demo = new Database(demoDbPath, { readonly: true });
  try {
    const demoOrg = demo
      .prepare("SELECT id, baseline_sha FROM organizations WHERE slug = ?")
      .get(DEMO_SLUG) as { id: number; baseline_sha: string | null } | undefined;
    if (!demoOrg) throw new Error(`demo org ${DEMO_SLUG} not found in ${demoDbPath}`);
    const project = demo
      .prepare(
        "SELECT business_profile_json, business_description FROM customization_projects WHERE organization_id = ?"
      )
      .get(demoOrg.id) as { business_profile_json: string; business_description: string | null };
    const briefRow = demo
      .prepare("SELECT * FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision DESC LIMIT 1")
      .get(demoOrg.id) as Record<string, unknown>;
    if (!briefRow) throw new Error(`demo org ${DEMO_SLUG} has no brief revision`);

    const profile = JSON.parse(project.business_profile_json) as {
      businessName: string;
      businessType: "consulting" | "agency" | "services";
      tagline?: string;
    };
    runMigrations();
    const created = createOrganization({
      name: profile.businessName,
      slug,
      businessType: profile.businessType,
      ...(profile.tagline !== undefined ? { tagline: profile.tagline } : {}),
      ...(project.business_description ? { businessDescription: project.business_description } : {}),
      tokenBudget: BENCH_TOKEN_BUDGET,
    });
    const saved = saveBriefRevision({
      organizationId: created.id,
      businessDescription: String(briefRow.business_description ?? ""),
      ...(typeof briefRow.visual_direction === "string" && briefRow.visual_direction
        ? { visualDirection: briefRow.visual_direction }
        : {}),
      blueprint: JSON.parse(String(briefRow.blueprint_json)) as never,
      ...(briefRow.setup_data_json ? { setupData: JSON.parse(String(briefRow.setup_data_json)) as never } : {}),
      ...(briefRow.seed_json ? { seedRows: JSON.parse(String(briefRow.seed_json)) as never } : {}),
    });
    return { orgId: created.id, slug, baselineSha: demoOrg.baseline_sha, briefRevision: saved.revision };
  } finally {
    demo.close();
  }
}

// ---------------------------------------------------------------------------
// Serving-layer fakes (arm-invariant; see header)
// ---------------------------------------------------------------------------

function flipActiveInDb(versionId: number, ports: { apiPort: number; webPort: number }): void {
  const db = getDb();
  const env = db
    .prepare("SELECT environment_id FROM preview_versions WHERE id = ?")
    .get(versionId) as { environment_id: number } | undefined;
  if (!env) throw new Error(`no such version ${versionId}`);
  db.prepare(
    "UPDATE preview_versions SET is_active = 0, state = 'superseded' WHERE environment_id = ? AND id <> ?"
  ).run(env.environment_id, versionId);
  db.prepare(
    "UPDATE preview_versions SET is_active = 1, state = 'active', review_token = NULL, api_port = ?, web_port = ? WHERE id = ?"
  ).run(ports.apiPort, ports.webPort, versionId);
}

function servingFakes(arm: ArmConfig): PipelineDeps {
  const ports = { apiPort: arm.apiPort, webPort: arm.webPort };
  return {
    implementMode: arm.implementMode,
    taskParallelism: arm.taskParallelism,
    candidateReady: async () => true,
    stageCandidate: async (versionId: number) => {
      const token = `tok-${versionId}`;
      getDb()
        .prepare(
          "UPDATE preview_versions SET state = 'candidate', review_token = ?, is_active = 0, api_port = ?, web_port = ? WHERE id = ?"
        )
        .run(token, ports.apiPort, ports.webPort, versionId);
      return { versionId, reviewToken: token, apiPort: ports.apiPort, webPort: ports.webPort };
    },
    promoteCandidate: async (versionId: number) => {
      flipActiveInDb(versionId, ports);
    },
    discardCandidate: async (versionId: number) => {
      getDb()
        .prepare("UPDATE preview_versions SET state = 'discarded', review_token = NULL, is_active = 0 WHERE id = ?")
        .run(versionId);
    },
    captureReviewSet: async (opts: CaptureReviewSetOptions) => {
      const dir = join(dataDir(), "reviews", String(opts.versionId), `attempt-${opts.attempt}`);
      mkdirSync(dir, { recursive: true });
      return opts.targets.map((t) => {
        const path = join(dir, `${t.key}-1440x900.png`);
        writeFileSync(path, PNG_BYTES);
        return path;
      });
    },
    runReview: async () => ({ verdict: "pass", defects: [] }) as { verdict: "pass"; defects: [] },
    applyAppSpec: async (input) => ({
      specVersion: 1,
      specHash: "0".repeat(64),
      specChanged: true,
      seedCreated: input.seedRows.length,
      seedUpdated: 0,
      seedSkipped: 0,
    }),
    prepareCandidate: async () => {},
  };
}

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

function summarizeArtifact(raw: string | null): unknown {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    for (const key of [
      "status", "ok", "commitSha", "specApplied", "implementMode", "taskCount", "decomposed",
      "taskParallelism", "error", "verdict", "summary", "attempt", "corrupted",
    ]) {
      if (key in parsed) picked[key] = truncate(parsed[key], 300);
    }
    if (Array.isArray(parsed.tasks)) picked.tasks = truncate(parsed.tasks, 300);
    if (Array.isArray(parsed.failures)) picked.failures = truncate(parsed.failures, 300);
    const validation = parsed.validation as { checks?: Array<Record<string, unknown>> } | undefined;
    if (validation && Array.isArray(validation.checks)) {
      picked.validationChecks = validation.checks.map((c) => ({
        name: c.name,
        ok: c.ok,
        status: c.status,
        durationMs: c.durationMs,
      }));
    }
    const review = parsed.review as Record<string, unknown> | undefined;
    if (review) picked.review = truncate(review, 300);
    return picked;
  } catch {
    return { unparsed: true, preview: raw.slice(0, 300) };
  }
}

function stageDurationMs(startedAt: string, finishedAt: string | null): number | null {
  if (!finishedAt) return null;
  const ms = Date.parse(finishedAt) - Date.parse(startedAt);
  return Number.isFinite(ms) ? ms : null;
}

function collectArmResult(input: {
  arm: ArmConfig;
  slug: string;
  orgId: number;
  baselineSha: string | null;
  startedAt: string;
  generate: { wallMs: number; ok: boolean; error: string | null; iterationId: number | null; versionId: number | null };
  feedback: {
    message: string;
    iterationId: number | null;
    iterationIds?: number[];
    wallMs: number | null;
    status: string | null;
    error: string | null;
    skipped?: boolean;
    clarificationsAnswered?: Array<{ id: string; question: string; answer: string }>;
  };
  learning?: {
    statePath: string;
    imported: ImportLearningResult | null;
    maintenance: LearningMaintenanceResult | null;
    exported: boolean;
    summary: LearningStateSummary;
  };
}): Record<string, unknown> {
  const db = getDb();
  const iterations = db
    .prepare(
      "SELECT id, status, phase, attempt, error, version_id, created_at FROM customization_iterations WHERE organization_id = ? ORDER BY id"
    )
    .all(input.orgId) as Array<Record<string, unknown>>;
  const stagesByIteration: Record<string, unknown> = {};
  for (const it of iterations) {
    const rows = db
      .prepare(
        "SELECT stage, attempt, status, started_at, finished_at, error, artifact_json FROM iteration_stages WHERE iteration_id = ? ORDER BY id"
      )
      .all(it.id) as Array<{
        stage: string; attempt: number; status: string; started_at: string;
        finished_at: string | null; error: string | null; artifact_json: string | null;
      }>;
    stagesByIteration[String(it.id)] = rows.map((r) => ({
      stage: r.stage,
      attempt: r.attempt,
      status: r.status,
      durationMs: stageDurationMs(r.started_at, r.finished_at),
      error: r.error ? truncate(r.error, 300) : null,
      artifact: summarizeArtifact(r.artifact_json),
    }));
  }
  const agentRuns = db
    .prepare(
      "SELECT stage, model, status, duration_ms, timeout_ms, tool_calls, edit_calls, first_edit_ms, error, usage_json, attempt, iteration_id FROM agent_runs ORDER BY id"
    )
    .all() as Array<{
      stage: string; model: string; status: string; duration_ms: number | null;
      timeout_ms: number | null; tool_calls: number | null; edit_calls: number | null;
      first_edit_ms: number | null; error: string | null; usage_json: string | null;
      attempt: number | null; iteration_id: number | null;
    }>;
  const totals = { runs: agentRuns.length, durationMs: 0, input: 0, output: 0, total: 0, toolCalls: 0, editCalls: 0 };
  const byStage: Record<string, { runs: number; durationMs: number; total: number }> = {};
  for (const r of agentRuns) {
    totals.durationMs += r.duration_ms ?? 0;
    totals.toolCalls += r.tool_calls ?? 0;
    totals.editCalls += r.edit_calls ?? 0;
    let usageTotal = 0;
    try {
      const u = r.usage_json ? (JSON.parse(r.usage_json) as { input?: number; output?: number; total?: number }) : {};
      totals.input += u.input ?? 0;
      totals.output += u.output ?? 0;
      totals.total += u.total ?? 0;
      usageTotal = u.total ?? 0;
    } catch { /* keep zeros */ }
    const agg = (byStage[r.stage] ??= { runs: 0, durationMs: 0, total: 0 });
    agg.runs += 1;
    agg.durationMs += r.duration_ms ?? 0;
    agg.total += usageTotal;
  }
  let taskRuns: unknown = null;
  try {
    const rows = db.prepare("SELECT * FROM iteration_task_runs ORDER BY id").all() as Array<Record<string, unknown>>;
    taskRuns = truncate(rows, 300);
  } catch { /* table absent */ }
  const versions = db
    .prepare("SELECT id, commit_sha, state, is_active, api_port, web_port FROM preview_versions ORDER BY id")
    .all() as Array<Record<string, unknown>>;

  const worktree = join(dataDir(), "worktrees", input.slug);
  let worktreeInfo: Record<string, unknown> = { path: worktree, exists: existsSync(worktree) };
  if (worktreeInfo.exists) {
    const git = (args: string[]): string =>
      execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
    try { worktreeInfo.head = git(["rev-parse", "HEAD"]); } catch { worktreeInfo.head = null; }
    try { worktreeInfo.clean = git(["status", "--porcelain"]) === ""; } catch { worktreeInfo.clean = null; }
    if (input.baselineSha && worktreeInfo.head) {
      try {
        worktreeInfo.diffShortstat = git(["diff", "--shortstat", input.baselineSha, String(worktreeInfo.head)]);
      } catch { worktreeInfo.diffShortstat = null; }
    }
  }

  return truncate({
    arm: input.arm.name,
    implementMode: input.arm.implementMode,
    taskParallelism: input.arm.taskParallelism,
    domainDriven: input.arm.domainDriven === true,
    implementationConfig: {
      implementMode: input.arm.implementMode,
      taskParallelism: input.arm.taskParallelism,
      domainDriven: input.arm.domainDriven === true,
    },
    tokenBudget: BENCH_TOKEN_BUDGET,
    slug: input.slug,
    orgId: input.orgId,
    model: MODEL,
    baselineSha: input.baselineSha,
    startedAt: input.startedAt,
    generate: input.generate,
    feedback: input.feedback,
    iterations,
    stagesByIteration,
    agentTotals: totals,
    agentByStage: byStage,
    agentRuns: agentRuns.map((r) => {
      let usage: unknown = null;
      try { usage = r.usage_json ? truncate(JSON.parse(r.usage_json) as unknown, 200) : null; } catch { usage = null; }
      return { ...r, usage_json: usage };
    }),
    taskRuns,
    versions,
    learning: input.learning ?? null,
    worktree: worktreeInfo,
  }, 500) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Arm worker
// ---------------------------------------------------------------------------

async function waitForTerminalIteration(
  iterationId: number,
  deadline: number
): Promise<{ status: string | null; error: string | null }> {
  for (;;) {
    try {
      const done = await waitForIteration(iterationId, 60_000);
      return { status: done.status, error: done.error };
    } catch {
      const row = getDb()
        .prepare("SELECT status, error FROM customization_iterations WHERE id = ?")
        .get(iterationId) as { status: string; error: string | null } | undefined;
      if (
        row &&
        (row.status === "completed" ||
          row.status === "failed" ||
          row.status === "paused" ||
          row.status === "escalated")
      ) {
        return { status: row.status, error: row.error };
      }
      if (Date.now() > deadline) {
        return {
          status: row?.status ?? "running",
          error: `benchmark iteration cap ${ITERATION_TIMEOUT_MS}ms exceeded`,
        };
      }
    }
  }
}

async function runArm(
  arm: ArmConfig,
  armDir: string,
  demoDbPath: string,
  options: { skipFeedback?: boolean } = {}
): Promise<void> {
  const startedAt = new Date().toISOString();
  const slug = `bench-${arm.name}`;
  const seeded = seedFromDemo(slug, demoDbPath);
  const learningStatePath = learningStatePathForArm(arm.name);
  const learningImported = importLearningSnapshotFileBestEffort(learningStatePath);
  const genDeps: GenerateDeps = {
    provisionOrg: async (s: string) => ({ worktree: ensureWorktree(s).path }),
    seedPreviewDb: async () => ({ orgId: "bench", userId: "bench", counts: { ...EMPTY_COUNTS } }),
    pipeline: servingFakes(arm),
  };

  const t0 = Date.now();
  let genError: string | null = null;
  let genVersionId: number | null = null;
  try {
    const gen = await generateInitialVersion(slug, genDeps);
    genVersionId = gen.versionId;
  } catch (err) {
    genError = errText(err);
  }
  const generateWallMs = Date.now() - t0;
  const genIteration = getDb()
    .prepare("SELECT id FROM customization_iterations WHERE organization_id = ? ORDER BY id DESC LIMIT 1")
    .get(seeded.orgId) as { id: number } | undefined;

  const feedback: {
    message: string;
    iterationId: number | null;
    iterationIds: number[];
    wallMs: number | null;
    status: string | null;
    error: string | null;
    skipped: boolean;
    clarificationsAnswered: Array<{ id: string; question: string; answer: string }>;
  } = {
    message: FEEDBACK_MESSAGE,
    iterationId: null,
    iterationIds: [],
    wallMs: null,
    status: null,
    error: null,
    skipped: options.skipFeedback === true,
    clarificationsAnswered: [],
  };

  if (!options.skipFeedback && genError === null && genVersionId !== null) {
    const t1 = Date.now();
    try {
      const { id: feedbackId } = submitFeedback({ slug, page: "/dashboard", message: FEEDBACK_MESSAGE });
      const maxClarificationRounds = 2;
      for (let round = 0; round <= maxClarificationRounds; round++) {
        const iterDeps: IterationDeps = {
          timeoutMs: 30 * 60_000,
          pipeline: { ...servingFakes(arm) },
        };
        const iterationId = await startIteration(slug, [feedbackId], iterDeps);
        feedback.iterationIds.push(iterationId);
        feedback.iterationId = iterationId;
        const outcome = await waitForTerminalIteration(
          iterationId,
          Date.now() + ITERATION_TIMEOUT_MS
        );
        feedback.status = outcome.status;
        feedback.error = outcome.error;
        if (
          outcome.status !== "failed" ||
          !outcome.error?.startsWith("needs clarification:") ||
          round === maxClarificationRounds
        ) {
          break;
        }
        const blocking = openBlockingClarificationsFor("feedback", feedbackId);
        if (blocking.length === 0) break;
        for (const q of blocking) {
          const answer = clarificationAnswerFor(q.id, q.question);
          recordClarificationAnswer({
            subjectKind: "feedback",
            subjectId: feedbackId,
            clarificationId: q.id,
            answer,
          });
          feedback.clarificationsAnswered.push({ id: q.id, question: q.question, answer });
        }
      }
    } catch (err) {
      feedback.error = errText(err);
    } finally {
      feedback.wallMs = Date.now() - t1;
    }
  }

  const learningMaintenance = runLearningMaintenanceBestEffort();
  const learningExported = exportLearningSnapshotFileBestEffort(learningStatePath);
  const learning = {
    statePath: learningStatePath,
    imported: learningImported,
    maintenance: learningMaintenance,
    exported: learningExported,
    summary: learningStateSummary(),
  };
  const result = collectArmResult({
    arm,
    slug,
    orgId: seeded.orgId,
    baselineSha: seeded.baselineSha,
    startedAt,
    generate: {
      wallMs: generateWallMs,
      ok: genError === null,
      error: genError,
      iterationId: genIteration?.id ?? null,
      versionId: genVersionId,
    },
    feedback,
    learning,
  });
  mkdirSync(armDir, { recursive: true });
  writeFileSync(join(armDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
  console.log(`[benchmark] arm ${arm.name} done: generate ok=${genError === null} feedback status=${feedback.status}`);
}

// ---------------------------------------------------------------------------
// Smoke
// ---------------------------------------------------------------------------

async function runSmoke(armDir: string, demoDbPath: string): Promise<void> {
  const slug = "bench-smoke";
  const seeded = seedFromDemo(slug, demoDbPath);
  const { path: worktree } = ensureWorktree(slug);
  const out: Record<string, unknown> = { slug, orgId: seeded.orgId, baselineSha: seeded.baselineSha, worktree };

  const { runToolchainPreflight } = await import("../lib/toolchain-preflight");
  const t0 = Date.now();
  out.preflight = runToolchainPreflight({ worktree });
  out.preflightWallMs = Date.now() - t0;

  const { validateCommit } = await import("../worker/validate");
  const t1 = Date.now();
  try {
    const baseline = seeded.baselineSha ?? execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const v = validateCommit(baseline) as { ok: boolean; checks: Array<{ name: string; ok: boolean; status?: string }>; buildLog?: string };
    out.validateBaseline = {
      sha: baseline,
      ok: v.ok,
      checks: v.checks.map((c) => ({ name: c.name, ok: c.ok, status: c.status })),
      wallMs: Date.now() - t1,
    };
  } catch (err) {
    out.validateBaseline = { ok: false, error: errText(err), wallMs: Date.now() - t1 };
  }

  const { runAgent } = await import("../worker/agent");
  const t2 = Date.now();
  try {
    const r = await runAgent({
      slug,
      prompt: "Reply with exactly the word OK and nothing else.",
      budget: 50_000,
      role: "plan",
      stage: "smoke",
      timeoutMs: 180_000,
    });
    out.agentSmoke = {
      ok: true,
      sessionId: r.sessionId,
      usage: r.usage,
      finalTextPreview: (r.finalText ?? "").slice(0, 120),
      wallMs: Date.now() - t2,
    };
  } catch (err) {
    out.agentSmoke = { ok: false, error: errText(err), wallMs: Date.now() - t2 };
  }

  mkdirSync(armDir, { recursive: true });
  writeFileSync(join(armDir, "smoke.json"), `${JSON.stringify(out, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(out, null, 2));
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60_000).toFixed(1)}min`;
}

function buildReport(results: Array<Record<string, any>>, runId: string): string {
  const implSummary =
    results.length > 0
      ? results
          .map(
            (r) =>
              `${r.arm} (implementMode=${r.implementMode ?? "?"}, taskParallelism=${r.taskParallelism ?? "?"}, domainDriven=${r.domainDriven === true ? "on" : "off"})`
          )
          .join(", ")
      : "legacy (implementMode=legacy, taskParallelism=off, domainDriven=off)";
  const feedbackSummary =
    results.length > 0 && results.every((r) => r.feedback?.skipped === true)
      ? "Feedback iteration: skipped for all arms (generate-only run)."
      : `Feedback: “${FEEDBACK_MESSAGE}”`;
  const lines: string[] = [
    `# Pipeline benchmark — ${runId}`,
    "",
    `Model (all roles): \`${MODEL}\`. Arms run sequentially, one isolated DB/data dir per arm, same demo brief/baseline, identical feedback item.`,
    "",
    `Selected implementation configuration: legacy-only research mode; implementMode=\`legacy\`, taskParallelism=\`off\`. Run arms: ${implSummary}. Token budget: ${BENCH_TOKEN_BUDGET}.`,
    "",
    "Serving-layer disclosure: per-org Postgres provisioning, preview-DB seed, candidate staging/promotion, screenshot capture, candidate spec-apply, and vision review are deterministic fakes (arm-invariant); plan, implement, validation gates, scope checks, and version recording are the real production paths.",
    "",
    feedbackSummary,
    "",
    "## Hypothesis A — reliability/correctness (read first)",
    "",
    "| Arm | Generate | Feedback iteration | Implement mode (gen / iter) | Decomposed | Parallel engaged | Gate failures (gen / iter) | Implement attempts (gen / iter) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const stageRows = (r: any, iterationId: number | null, stage: string): any[] => {
    if (iterationId === null) return [];
    const rows = r.stagesByIteration?.[String(iterationId)] ?? [];
    return rows.filter((s: any) => s.stage === stage);
  };
  const lastArtifact = (rows: any[]): any => rows[rows.length - 1]?.artifact ?? {};
  for (const r of results) {
    const genIterId = r.generate?.iterationId ?? null;
    const iterId = r.feedback?.iterationId ?? null;
    const gi = lastArtifact(stageRows(r, genIterId, "implement"));
    const ii = lastArtifact(stageRows(r, iterId, "implement"));
    const gGateFails = stageRows(r, genIterId, "gates").filter((s: any) => s.status !== "passed").length;
    const iGateFails = stageRows(r, iterId, "gates").filter((s: any) => s.status !== "passed").length;
    const gAttempts = new Set(stageRows(r, genIterId, "implement").map((s: any) => s.attempt)).size;
    const iAttempts = iterId === null ? 0 : new Set(stageRows(r, iterId, "implement").map((s: any) => s.attempt)).size;
    const par = ii.taskParallelism ?? gi.taskParallelism;
    lines.push(
      `| ${r.arm} | ${r.generate?.ok ? "completed" : "FAILED"} (${fmtMs(r.generate?.wallMs)}) | ${r.feedback?.status ?? "not run"} (${fmtMs(r.feedback?.wallMs)}) | ${gi.implementMode ?? "—"} / ${ii.implementMode ?? "—"} | gen=${gi.decomposed ?? "—"}, iter=${ii.decomposed ?? "—"} | ${par ? (par.engaged ? "yes" : `no (${par.fallbackReason ?? "?"})`) : "—"} | ${gGateFails} / ${iGateFails} | ${gAttempts} / ${iAttempts} |`
    );
  }
  lines.push(
    "",
    "## Hypothesis B — speed/efficiency (only meaningful if A is non-inferior)",
    "",
    "| Arm | Generate wall | Iteration wall | Total agent duration | Total tokens (in/out) | Tool calls | Edit calls |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  );
  for (const r of results) {
    const t = r.agentTotals ?? {};
    lines.push(
      `| ${r.arm} | ${fmtMs(r.generate?.wallMs)} | ${fmtMs(r.feedback?.wallMs)} | ${fmtMs(t.durationMs)} | ${t.input ?? 0} / ${t.output ?? 0} | ${t.toolCalls ?? 0} | ${t.editCalls ?? 0} |`
    );
  }
  lines.push("", "## Per-arm errors", "");
  for (const r of results) {
    const clarifications = Array.isArray(r.feedback?.clarificationsAnswered)
      ? (r.feedback.clarificationsAnswered as Array<{ id: string; answer: string }>)
          .map((c) => `${c.id}: ${c.answer}`)
          .join("; ")
      : "";
    lines.push(
      `- **${r.arm}**: generate ${r.generate?.error ? truncate(r.generate.error, 300) : "ok"}; feedback ${r.feedback?.error ? truncate(r.feedback.error, 300) : (r.feedback?.status ?? "not run")}${clarifications ? ` (clarifications answered: ${truncate(clarifications, 300)})` : ""}`
    );
  }
  lines.push("", "## Learning system (deterministic maintenance + persisted per-arm snapshot)", "");
  for (const r of results) {
    const learning = r.learning as
      | {
          statePath?: string;
          imported?: { knowledge?: number; strategies?: number } | null;
          maintenance?: { analyzed?: number; lessons?: Array<unknown> } | null;
          summary?: {
            experiences?: number;
            analyses?: number;
            knowledge?: number;
            knowledgeByStatus?: Record<string, number>;
            nonBaselineActiveStrategies?: unknown[];
          } | null;
        }
      | null
      | undefined;
    if (!learning) {
      lines.push(`- **${r.arm}**: no learning summary recorded`);
      continue;
    }
    const s = learning.summary ?? {};
    lines.push(
      `- **${r.arm}**: imported ${learning.imported?.knowledge ?? 0} knowledge/${learning.imported?.strategies ?? 0} strategies; analyzed ${learning.maintenance?.analyzed ?? 0}, new lessons ${learning.maintenance?.lessons?.length ?? 0}; experiences ${s.experiences ?? 0}, analyses ${s.analyses ?? 0}, knowledge ${s.knowledge ?? 0} (${JSON.stringify(s.knowledgeByStatus ?? {})}), non-baseline active strategies ${s.nonBaselineActiveStrategies?.length ?? 0}; snapshot ${learning.statePath ?? "n/a"}`
    );
  }
  lines.push(
    "",
    "Raw per-arm artifacts (stages, agent runs, task runs, worktree state) are in each arm's `result.json` next to this report's run directory.",
    ""
  );
  return lines.join("\n");
}

function writeReport(root: string, runId: string): void {
  const results: Array<Record<string, any>> = [];
  for (const arm of ARMS) {
    const p = join(root, arm.name, "result.json");
    if (existsSync(p)) results.push(JSON.parse(readFileSync(p, "utf8")) as Record<string, any>);
  }
  writeFileSync(join(root, "report.md"), buildReport(results, runId), "utf8");
  writeFileSync(join(root, "results.json"), `${JSON.stringify(results, null, 2)}\n`, "utf8");
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

function resolveActiveArms(args: Record<string, string | true>): ArmConfig[] {
  const raw = argStr(args, "--arms");
  if (raw === undefined) {
    return ARMS.filter((arm) => (RESEARCH_DEFAULT_ARMS as readonly string[]).includes(arm.name));
  }
  const names = raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) throw new Error("--arms must name at least one arm");
  const unknown = names.filter((name) => !ARMS.some((arm) => arm.name === name));
  if (unknown.length > 0) {
    throw new Error(
      `unknown arm(s) ${unknown.map((n) => JSON.stringify(n)).join(", ")}: want ${ARMS.map((a) => a.name).join(", ")}`
    );
  }
  return ARMS.filter((arm) => names.includes(arm.name));
}

function runOrchestrator(args: Record<string, string | true>): void {
  const runId = argStr(args, "--run-id") ?? new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const root = resolve(argStr(args, "--root") ?? join(process.cwd(), "data", "benchmark", runId));
  const demoDb = resolve(argStr(args, "--demo-db") ?? join(process.cwd(), "data", "builder.db"));
  const activeArms = resolveActiveArms(args);
  const skipFeedback = args["--skip-feedback"] === true;
  const learningStateDir = resolve(
    argStr(args, "--learning-state-dir") ?? join(process.cwd(), "data", "learning", "benchmark-arms")
  );
  mkdirSync(root, { recursive: true });
  const runConfig = {
    runId,
    model: MODEL,
    selectedImplementation: {
      implementMode: "legacy",
      taskParallelism: "off",
      selection:
        activeArms.length === 1 && activeArms[0].name === "legacy"
          ? "legacy-only"
          : activeArms.length === 1 && activeArms[0].name === "legacy-domain"
            ? "legacy-domain-only"
            : "custom",
      skipFeedback,
    },
    activeArms: activeArms.map((arm) => ({
      name: arm.name,
      implementMode: arm.implementMode,
      taskParallelism: arm.taskParallelism,
      domainDriven: arm.domainDriven === true,
    })),
    tokenBudget: BENCH_TOKEN_BUDGET,
    learningState: {
      dir: learningStateDir,
      mode: "persistent-per-arm",
    },
  };
  writeFileSync(join(root, "run-config.json"), `${JSON.stringify(runConfig, null, 2)}\n`, "utf8");
  const self = resolve(process.argv[1] ?? join(process.cwd(), "scripts", "benchmark.ts"));
  const tsxBin = join(process.cwd(), "node_modules", ".bin", "tsx");
  console.log(`[benchmark] run ${runId} root=${root} demoDb=${demoDb}`);
  console.log(
    `[benchmark] selected implementation=${runConfig.selectedImplementation.implementMode} taskParallelism=${runConfig.selectedImplementation.taskParallelism} selection=${runConfig.selectedImplementation.selection} skipFeedback=${skipFeedback} tokenBudget=${BENCH_TOKEN_BUDGET}`
  );
  for (const arm of activeArms) {
    const armDir = join(root, arm.name);
    mkdirSync(armDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BUILDER_DB_PATH: join(armDir, "builder.db"),
      BUILDER_DATA_DIR: join(armDir, "data"),
      BUILDER_MIRROR_PATH: join(root, "mirror.git"),
      BUILDER_IMPLEMENT_MODE: arm.implementMode,
      BUILDER_TASK_PARALLEL: arm.taskParallelism,
      BUILDER_DOMAIN_DRIVEN_MODE: arm.domainDriven === true ? "on" : "off",
      BUILDER_TOKEN_BUDGET: String(BENCH_TOKEN_BUDGET),
      BUILDER_ENRICHMENT_BUDGET_TOKENS: String(BENCH_TOKEN_BUDGET),
      BUILDER_PLANNER_MODEL: MODEL,
      BUILDER_AGENT_MODEL: MODEL,
      BUILDER_REVIEW_MODEL: MODEL,
      BUILDER_LEARNING_STATE_PATH: join(learningStateDir, `${arm.name}.json`),
    };
    delete env.VITEST;
    delete env.BUILDER_CONTEXT_DEDUP_AB;
    const logPath = join(root, `${arm.name}.log`);
    const logFd = openSync(logPath, "w");
    console.log(`[benchmark] starting arm ${arm.name} (log ${logPath})`);
    const started = Date.now();
    const armArgs = [self, "--arm", arm.name, "--arm-dir", armDir, "--demo-db", demoDb];
    if (skipFeedback) armArgs.push("--skip-feedback");
    const res = spawnSync(tsxBin, armArgs, {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", logFd, logFd],
      timeout: ARM_TIMEOUT_MS,
    });
    console.log(
      `[benchmark] arm ${arm.name} exit=${res.status ?? "null"} signal=${res.signal ?? "-"} wall=${fmtMs(Date.now() - started)}`
    );
  }
  writeReport(root, runId);
  console.log(`[benchmark] report written to ${join(root, "report.md")}`);
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args["--report-only"] === true) {
    const root = resolve(argStr(args, "--root") ?? join(process.cwd(), "data", "benchmark"));
    writeReport(root, argStr(args, "--run-id") ?? "report-only");
    console.log(`report written under ${root}`);
    return;
  }
  if (args["--smoke"] === true) {
    const armDir = resolve(argStr(args, "--arm-dir") ?? join(process.cwd(), "data", "benchmark-smoke"));
    const demoDb = resolve(argStr(args, "--demo-db") ?? join(process.cwd(), "data", "builder.db"));
    await runSmoke(armDir, demoDb);
    return;
  }
  const armName = argStr(args, "--arm");
  if (armName) {
    const arm = ARMS.find((a) => a.name === armName);
    if (!arm) throw new Error(`unknown arm ${JSON.stringify(armName)}: want one of ${ARMS.map((a) => a.name).join(", ")}`);
    const armDir = resolve(argStr(args, "--arm-dir") ?? join(process.cwd(), "data", "benchmark", arm.name));
    const demoDb = resolve(argStr(args, "--demo-db") ?? join(process.cwd(), "data", "builder.db"));
    mkdirSync(dirname(join(armDir, "builder.db")), { recursive: true });
    if (!process.env.BUILDER_LEARNING_STATE_PATH) {
      process.env.BUILDER_LEARNING_STATE_PATH = learningStatePathForArm(
        arm.name,
        argStr(args, "--learning-state-dir")
      );
    }
    await runArm(arm, armDir, demoDb, { skipFeedback: args["--skip-feedback"] === true });
    return;
  }
  runOrchestrator(args);
}

if (resolve(process.argv[1] ?? "").endsWith(join("scripts", "benchmark.ts")) || process.argv[1]?.includes("benchmark")) {
  main().catch((err) => {
    console.error("[benchmark] failed:", err);
    process.exitCode = 1;
  });
}
