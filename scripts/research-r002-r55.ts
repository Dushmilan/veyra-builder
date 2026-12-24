/**
 * R-002 R5.5: one structural feedback step against a COPY of the B-001
 * legacy generated repository. The caller prepares the copy (DB + bare
 * mirror clone) and points BUILDER_DB_PATH / BUILDER_DATA_DIR /
 * BUILDER_MIRROR_PATH at it, so B-001 evidence is never mutated.
 *
 * Serving layer uses the same disclosed fakes as B-001/R-001; plan,
 * implement, gates, scope checks, recordVersion and capture-target
 * resolution are real production paths.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getDb, runMigrations } from "../lib/db";
import { ensureWorktree, dataDir } from "../lib/git";
import { submitFeedback } from "../lib/feedback";
import { startIteration, waitForIteration } from "../worker/iterations";
import type { PipelineDeps } from "../worker/pipeline";
import type { CaptureReviewSetOptions } from "../worker/capture-review";
import { FEEDBACK_STEPS } from "./research-briefs";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const STEP = FEEDBACK_STEPS.find((s) => s.experiment === "R5.5")!;
const SLUG = "bench-legacy";
const BASELINE_HEAD = "4a94171c15daf86789dd72924afd2a4273377561";
const CONFIRMED_MODEL = "opencode-go/deepseek-v4.1-flash";
const MODEL_ENV_KEYS = ["BUILDER_PLANNER_MODEL", "BUILDER_AGENT_MODEL", "BUILDER_REVIEW_MODEL"] as const;
const STEP_CAP_MS = 60 * 60_000;

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) { out[a] = next; i++; } else out[a] = true;
  }
  return out;
}
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
function truncate(v: unknown, max = 400): unknown {
  if (typeof v === "string" && v.length > max) return `${v.slice(0, max)}…`;
  if (Array.isArray(v)) return v.map((x) => truncate(x, max));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = truncate(x, max);
    return out;
  }
  return v;
}
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
function gitIn(worktree: string, args: string[]): string | null {
  try { return execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim(); } catch { return null; }
}
function summarizeArtifact(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    for (const k of ["status", "ok", "commitSha", "error", "verdict", "attempt"]) if (k in parsed) picked[k] = truncate(parsed[k], 300);
    const contract = (parsed.contract ?? parsed) as Record<string, unknown>;
    if (Array.isArray(contract.affectedPages)) picked.affectedPages = truncate(contract.affectedPages, 200);
    if (Array.isArray(contract.tasks)) {
      picked.planTasks = (contract.tasks as Array<Record<string, unknown>>).slice(0, 8).map((t) => ({
        id: t.id,
        ownedPaths: truncate(t.ownedPaths, 200),
        reuseComponents: truncate(t.reuseComponents, 200),
        affectedPages: truncate(t.affectedPages, 200),
      }));
    }
    if (Array.isArray(parsed.failures)) picked.failures = truncate(parsed.failures, 300);
    return picked;
  } catch { return { unparsed: true, preview: raw.slice(0, 300) }; }
}
function flipActiveInDb(versionId: number): void {
  const db = getDb();
  const env = db.prepare("SELECT environment_id FROM preview_versions WHERE id = ?").get(versionId) as { environment_id: number } | undefined;
  if (!env) throw new Error(`no such version ${versionId}`);
  db.prepare("UPDATE preview_versions SET is_active = 0, state = 'superseded' WHERE environment_id = ? AND id <> ?").run(env.environment_id, versionId);
  db.prepare("UPDATE preview_versions SET is_active = 1, state = 'active', review_token = NULL, api_port = 4921, web_port = 5921 WHERE id = ?").run(versionId);
}
function servingFakes(): PipelineDeps {
  return {
    implementMode: "legacy",
    taskParallelism: "off",
    candidateReady: async () => true,
    stageCandidate: async (versionId: number) => {
      const token = `tok-${versionId}`;
      getDb().prepare("UPDATE preview_versions SET state = 'candidate', review_token = ?, is_active = 0, api_port = 4921, web_port = 5921 WHERE id = ?").run(token, versionId);
      return { versionId, reviewToken: token, apiPort: 4921, webPort: 5921 };
    },
    promoteCandidate: async (versionId: number) => { flipActiveInDb(versionId); },
    discardCandidate: async (versionId: number) => {
      getDb().prepare("UPDATE preview_versions SET state = 'discarded', review_token = NULL, is_active = 0 WHERE id = ?").run(versionId);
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
      specVersion: 1, specHash: "0".repeat(64), specChanged: true,
      seedCreated: input.seedRows.length, seedUpdated: 0, seedSkipped: 0,
    }),
    prepareCandidate: async () => {},
  };
}
async function waitStepDone(iterationId: number): Promise<{ status: string; error: string | null }> {
  const deadline = Date.now() + STEP_CAP_MS;
  for (;;) {
    try {
      const done = await waitForIteration(iterationId, 60_000);
      return { status: done.status, error: done.error };
    } catch {
      const row = getDb().prepare("SELECT status, error FROM customization_iterations WHERE id = ?").get(iterationId) as { status: string; error: string | null } | undefined;
      if (row && ["completed", "failed", "paused", "escalated"].includes(row.status)) return { status: row.status, error: row.error };
      if (Date.now() > deadline) return { status: row?.status ?? "running", error: `step cap ${STEP_CAP_MS}ms exceeded` };
    }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const outDir = resolve(typeof args["--out"] === "string" ? (args["--out"] as string) : join(process.cwd(), "data", "research", "R-002", "r55"));
  mkdirSync(outDir, { recursive: true });
  for (const key of MODEL_ENV_KEYS) {
    if (process.env[key] !== CONFIRMED_MODEL) {
      throw new Error(
        `refusing R5.5 run: ${key}=${JSON.stringify(process.env[key] ?? null)} is not the confirmed model ${CONFIRMED_MODEL}; export all role model env vars`,
      );
    }
  }
  const startedAt = new Date().toISOString();
  runMigrations();
  const { path: worktree } = ensureWorktree(SLUG);
  const baselineHead = gitIn(worktree, ["rev-parse", "HEAD"]);
  if (baselineHead !== BASELINE_HEAD) {
    throw new Error(`R5.5 baseline mismatch: worktree HEAD ${baselineHead} !== ${BASELINE_HEAD}; refusing to run against a substituted baseline`);
  }
  const t0 = Date.now();
  const rec: Record<string, unknown> = {
    experiment: "R5.5", stepId: STEP.id, message: STEP.message, page: STEP.page,
    slug: SLUG, baselineHead, worktree, startedAt,
    status: null, error: null, startError: null, iterationId: null, feedbackId: null, wallMs: null,
  };
  try {
    const { id: feedbackId } = submitFeedback({ slug: SLUG, page: STEP.page, message: STEP.message });
    rec.feedbackId = feedbackId;
    const iterationId = await startIteration(SLUG, [feedbackId], { timeoutMs: 30 * 60_000, pipeline: { ...servingFakes() } });
    rec.iterationId = iterationId;
    const done = await waitStepDone(iterationId);
    rec.status = done.status; rec.error = done.error;
  } catch (err) {
    rec.startError = errText(err);
    rec.status = "start_failed";
  }
  rec.wallMs = Date.now() - t0;

  const headSha = gitIn(worktree, ["rev-parse", "HEAD"]);
  const status = gitIn(worktree, ["status", "--porcelain"]);
  const evidenceDir = join(outDir, "evidence");
  mkdirSync(evidenceDir, { recursive: true });
  let changedPaths: string[] = [];
  if (headSha && baselineHead) {
    const diffNames = gitIn(worktree, ["diff", "--name-only", baselineHead, headSha]);
    if (diffNames) changedPaths = diffNames.split("\n").filter(Boolean);
    const patch = gitIn(worktree, ["diff", baselineHead, headSha]);
    if (patch) writeFileSync(join(evidenceDir, "r55-diff.patch"), patch.slice(0, 800_000), "utf8");
  }
  const specPath = join(worktree, "app-spec", "app.json");
  let spec: Record<string, unknown> | null = null;
  if (existsSync(specPath)) {
    try {
      const raw = readFileSync(specPath, "utf8");
      writeFileSync(join(evidenceDir, "r55-spec.json"), raw, "utf8");
      spec = JSON.parse(raw) as Record<string, unknown>;
    } catch { /* ignore */ }
  }

  const db = getDb();
  const stages = (db.prepare(
    "SELECT stage, attempt, status, started_at, finished_at, error, artifact_json, iteration_id FROM iteration_stages WHERE iteration_id = ? ORDER BY id",
  ).all(typeof rec.iterationId === "number" ? rec.iterationId : -1) as Array<Record<string, string | number | null>>).map((r) => ({
    stage: r.stage, attempt: r.attempt, status: r.status,
    durationMs: r.finished_at && r.started_at ? Date.parse(String(r.finished_at)) - Date.parse(String(r.started_at)) : null,
    error: r.error ? truncate(r.error, 400) : null,
    artifact: summarizeArtifact(typeof r.artifact_json === "string" ? r.artifact_json : null),
  }));
  const runs = db.prepare(
    "SELECT stage, model, status, duration_ms, tool_calls, edit_calls, error, usage_json, attempt FROM agent_runs WHERE iteration_id = ? ORDER BY id",
  ).all(typeof rec.iterationId === "number" ? rec.iterationId : -1) as Array<Record<string, unknown>>;

  const orders = spec ? (spec.entities as Array<Record<string, unknown>> | undefined)?.find((e) => /order/.test(String(e.key ?? ""))) : undefined;
  const viewTypes = orders ? ((orders.views as Array<Record<string, unknown>> | undefined) ?? []).map((v) => String(v.type ?? "")) : [];
  const diffText = existsSync(join(evidenceDir, "r55-diff.patch")) ? readFileSync(join(evidenceDir, "r55-diff.patch"), "utf8") : "";
  const gatesStage = [...stages].reverse().find((s) => s.stage === "gates");
  const result = {
    ...rec, headSha, clean: status === "", changedPaths,
    modelEnv: {
      planner: process.env.BUILDER_PLANNER_MODEL,
      agent: process.env.BUILDER_AGENT_MODEL,
      review: process.env.BUILDER_REVIEW_MODEL,
    },
    finalSpecPresent: !!spec, orderViewTypesAfter: viewTypes,
    boardInSpec: viewTypes.includes("board"), boardInDiff: /board/i.test(diffText),
    gatesOk: ((gatesStage?.artifact as Record<string, unknown> | undefined)?.ok === true) || gatesStage?.status === "passed" ? true : gatesStage ? false : null,
    stages,
    agentRuns: runs.map((r) => ({ stage: r.stage, model: r.model, status: r.status, durationMs: r.duration_ms, toolCalls: r.tool_calls, editCalls: r.edit_calls, error: r.error ? truncate(r.error, 300) : null, attempt: r.attempt })),
  };
  writeJson(join(outDir, "result.json"), result);
  console.log(`[r002-r55] status=${String(rec.status)} head=${String(headSha ?? "none")} boardSpec=${result.boardInSpec} gatesOk=${String(result.gatesOk)}`);
}

main().catch((err) => { console.error("[r002-r55] failed:", err); process.exitCode = 1; });
