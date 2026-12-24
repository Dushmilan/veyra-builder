/**
 * Single-run VEYRA research programme runner (R-001).
 *
 * One orchestrator invocation executes the frozen manifest in
 * research-briefs.ts as a sequence of isolated node processes (fresh SQLite
 * DB + data dir per node, shared bare mirror), then rolls every node result
 * into one evidence bundle via research-rollup.ts. Re-running with the same
 * --root resumes: nodes with a result.json are skipped.
 *
 * Node kinds:
 *   disc-<key>    discovery only (Track 1/6 spec-level experiments)
 *   gen-<id>      full generate pipeline for one business (Tracks 3/4)
 *   gen-fault-*   generate from a deliberately fault-injected blueprint
 *                 (failure-propagation experiments)
 *   feedback-chain  8 sequential feedback iterations on the wholesale
 *                 generate snapshot (Track 5 / R6.5 / R6.6)
 *
 * Serving layer disclosure (same as benchmark B-001): per-org Postgres
 * provisioning, preview-DB seed, candidate staging/promotion, screenshot
 * capture, candidate spec-apply and vision review are deterministic fakes;
 * plan, implement, validation gates, scope checks and version recording are
 * the real production paths. Implement mode is fixed to the legacy control
 * arm so generation capability is measured without task-decomposition
 * variance; this is disclosed in every result card.
 *
 * Usage:
 *   npx tsx scripts/research.ts [--root <dir>] [--demo-db <path>]
 *   npx tsx scripts/research.ts --rollup-only --root <dir>
 *   npx tsx scripts/research.ts --smoke-disc <businessId>   (one discovery)
 */
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { getDb, runMigrations } from "../lib/db";
import { createOrganization } from "../lib/orgs";
import { saveBriefRevision, type AppBlueprint } from "../lib/customization-brief";
import { ensureWorktree, dataDir } from "../lib/git";
import { submitFeedback } from "../lib/feedback";
import { generateInitialVersion, type GenerateDeps } from "../worker/generate";
import { startIteration, waitForIteration, type IterationDeps } from "../worker/iterations";
import type { PipelineDeps } from "../worker/pipeline";
import type { CaptureReviewSetOptions } from "../worker/capture-review";
import {
  discoverAppBlueprintWithMetadata,
  DiscoveryOperatorDecisionError,
  type DiscoveryOutcome,
} from "../worker/discovery";
import { blockingDecisions, semanticFingerprint } from "../lib/app-spec-contract";
import { writeRollup } from "./research-rollup";
import {
  BUSINESSES, COMPLEX_BRIEF, CONTRADICTORY_BRIEF, AMBIGUOUS_BRIEF, PERTURBED_BRIEF,
  SHIFT_BRIEF, WHOLESALE_BRIEF, WHOLESALE_VISUAL, FEEDBACK_STEPS, RESEARCH_MODEL,
  type BusinessCase,
} from "./research-briefs";

const MODEL = RESEARCH_MODEL;
const NODE_TIMEOUT_MS: Record<string, number> = {
  disc: 50 * 60_000, gen: 90 * 60_000, chain: 4 * 60 * 60_000,
};
const STEP_CAP_MS = Number(process.env.RESEARCH_STEP_TIMEOUT_MS ?? 60 * 60_000);
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
);
const EMPTY_COUNTS = {
  users: 0, workspaces: 0, spaces: 0, folders: 0, lists: 0, tasks: 0,
  savedViews: 0, templates: 0, clients: 0, projects: 0, invoices: 0,
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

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
const argStr = (a: Record<string, string | true>, k: string) =>
  typeof a[k] === "string" ? (a[k] as string) : undefined;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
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
function gitIn(worktree: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  } catch { return null; }
}
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

// ---------------------------------------------------------------------------
// Node manifest
// ---------------------------------------------------------------------------

interface NodeDef { id: string; kind: "disc" | "gen" | "chain"; key: string; envNodeId?: string }

function nodeDefs(): NodeDef[] {
  const nodes: NodeDef[] = [];
  for (const k of ["wholesale-1", "wholesale-2", "wholesale-3", "ambiguous",
    "complex", "contradictory", "perturb", "shift"]) {
    nodes.push({ id: `disc-${k}`, kind: "disc", key: k });
  }
  for (const b of BUSINESSES) nodes.push({ id: `disc-${b.id}`, kind: "disc", key: b.id });
  nodes.push({ id: "gen-wholesale", kind: "gen", key: "wholesale" });
  for (const b of BUSINESSES.filter((x) => x.id !== "wholesale")) {
    nodes.push({ id: `gen-${b.id}`, kind: "gen", key: b.id });
  }
  for (const f of ["relation", "transition", "dashboard"]) {
    nodes.push({ id: `gen-fault-${f}`, kind: "gen", key: `fault-${f}` });
  }
  nodes.push({ id: "feedback-chain", kind: "chain", key: "wholesale", envNodeId: "gen-wholesale" });
  return nodes;
}

interface DiscCase { brief: string; name: string; businessType: string; tagline: string; visual: string }
function discCase(key: string): DiscCase {
  const biz = BUSINESSES.find((b) => b.id === key);
  if (biz) return { brief: biz.brief, name: biz.name, businessType: biz.businessType, tagline: biz.tagline, visual: biz.visualDirection };
  switch (key) {
    case "wholesale-1": case "wholesale-2": case "wholesale-3":
      return { brief: WHOLESALE_BRIEF, name: "Copper Kettle Coffee", businessType: "services", tagline: "Wholesale beans", visual: WHOLESALE_VISUAL };
    case "ambiguous":
      return { brief: AMBIGUOUS_BRIEF, name: "Copper Kettle Coffee", businessType: "services", tagline: "Cafe business", visual: "" };
    case "complex":
      return { brief: COMPLEX_BRIEF, name: "Copper Kettle Coffee", businessType: "services", tagline: "Wholesale beans, three warehouses", visual: WHOLESALE_VISUAL };
    case "contradictory":
      return { brief: CONTRADICTORY_BRIEF, name: "Copper Kettle Coffee", businessType: "services", tagline: "Wholesale beans", visual: WHOLESALE_VISUAL };
    case "perturb":
      return { brief: PERTURBED_BRIEF, name: "Copper Kettle Coffee", businessType: "services", tagline: "Wholesale beans", visual: WHOLESALE_VISUAL };
    case "shift":
      return { brief: SHIFT_BRIEF, name: "Copper Kettle Coffee", businessType: "services", tagline: "Wholesale beans and machine rentals", visual: WHOLESALE_VISUAL };
    default: throw new Error(`unknown discovery key ${key}`);
  }
}

// ---------------------------------------------------------------------------
// Serving-layer fakes (identical pattern to scripts/benchmark.ts)
// ---------------------------------------------------------------------------

function flipActiveInDb(versionId: number): void {
  const db = getDb();
  const env = db.prepare("SELECT environment_id FROM preview_versions WHERE id = ?").get(versionId) as
    { environment_id: number } | undefined;
  if (!env) throw new Error(`no such version ${versionId}`);
  db.prepare("UPDATE preview_versions SET is_active = 0, state = 'superseded' WHERE environment_id = ? AND id <> ?")
    .run(env.environment_id, versionId);
  db.prepare("UPDATE preview_versions SET is_active = 1, state = 'active', review_token = NULL, api_port = 4921, web_port = 5921 WHERE id = ?")
    .run(versionId);
}

function servingFakes(): PipelineDeps {
  return {
    implementMode: "legacy",
    taskParallelism: "off",
    candidateReady: async () => true,
    stageCandidate: async (versionId: number) => {
      const token = `tok-${versionId}`;
      getDb().prepare("UPDATE preview_versions SET state = 'candidate', review_token = ?, is_active = 0, api_port = 4921, web_port = 5921 WHERE id = ?")
        .run(token, versionId);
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

// ---------------------------------------------------------------------------
// Evidence collection
// ---------------------------------------------------------------------------

function summarizeArtifact(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    for (const key of ["status", "ok", "commitSha", "specApplied", "implementMode", "taskCount",
      "decomposed", "taskParallelism", "error", "verdict", "summary", "attempt", "corrupted"]) {
      if (key in parsed) picked[key] = truncate(parsed[key], 300);
    }
    const contract = (parsed.contract ?? parsed) as Record<string, unknown>;
    if (Array.isArray(contract.tasks)) {
      picked.planTasks = (contract.tasks as Array<Record<string, unknown>>).slice(0, 8).map((t) => ({
        id: t.id,
        ownedPaths: truncate(t.ownedPaths, 200),
        reuseComponents: truncate(t.reuseComponents, 200),
        affectedPages: truncate(t.affectedPages, 200),
      }));
    }
    if (Array.isArray(contract.affectedPages)) picked.affectedPages = truncate(contract.affectedPages, 200);
    const validation = parsed.validation as { checks?: Array<Record<string, unknown>> } | undefined;
    if (validation && Array.isArray(validation.checks)) {
      picked.validationChecks = validation.checks.map((c) => ({
        name: c.name, ok: c.ok, status: c.status, durationMs: c.durationMs,
      }));
    }
    const review = parsed.review as Record<string, unknown> | undefined;
    if (review) picked.review = truncate(review, 300);
    if (Array.isArray(parsed.failures)) picked.failures = truncate(parsed.failures, 300);
    return picked;
  } catch { return { unparsed: true, preview: raw.slice(0, 300) }; }
}

function collectDb(orgId: number | null) {
  const db = getDb();
  const out: Record<string, unknown> = {};
  try {
    out.iterations = orgId === null ? [] : (db.prepare(
      "SELECT id, status, phase, attempt, error, version_id, created_at FROM customization_iterations WHERE organization_id = ? ORDER BY id"
    ).all(orgId) as unknown[]);
  } catch (e) { out.iterationsError = errText(e); }
  try {
    const rows = db.prepare(
      "SELECT stage, attempt, status, started_at, finished_at, error, artifact_json, iteration_id FROM iteration_stages ORDER BY id"
    ).all() as Array<Record<string, string | number | null>>;
    out.stages = rows.map((r) => ({
      iterationId: r.iteration_id, stage: r.stage, attempt: r.attempt, status: r.status,
      durationMs: r.finished_at && r.started_at ? Date.parse(String(r.finished_at)) - Date.parse(String(r.started_at)) : null,
      error: r.error ? truncate(r.error, 400) : null,
      artifact: summarizeArtifact(typeof r.artifact_json === "string" ? r.artifact_json : null),
    }));
  } catch (e) { out.stagesError = errText(e); }
  try {
    const runs = db.prepare(
      "SELECT stage, model, status, duration_ms, tool_calls, edit_calls, error, usage_json, attempt, iteration_id FROM agent_runs ORDER BY id"
    ).all() as Array<Record<string, unknown>>;
    const totals = { runs: runs.length, durationMs: 0, input: 0, output: 0, total: 0, toolCalls: 0, editCalls: 0 };
    const byStage: Record<string, { runs: number; durationMs: number; total: number }> = {};
    for (const r of runs) {
      totals.durationMs += Number(r.duration_ms ?? 0);
      totals.toolCalls += Number(r.tool_calls ?? 0);
      totals.editCalls += Number(r.edit_calls ?? 0);
      let t = 0;
      try {
        const u = r.usage_json ? (JSON.parse(r.usage_json as string) as { input?: number; output?: number; total?: number }) : {};
        totals.input += u.input ?? 0; totals.output += u.output ?? 0; totals.total += u.total ?? 0; t = u.total ?? 0;
      } catch { /* zeros */ }
      const agg = (byStage[String(r.stage)] ??= { runs: 0, durationMs: 0, total: 0 });
      agg.runs += 1; agg.durationMs += Number(r.duration_ms ?? 0); agg.total += t;
    }
    out.agentTotals = totals; out.agentByStage = byStage;
    out.agentRuns = runs.map((r) => {
      let usage: unknown = null;
      try { usage = r.usage_json ? truncate(JSON.parse(r.usage_json as string), 200) : null; } catch { usage = null; }
      return { stage: r.stage, model: r.model, status: r.status, durationMs: r.duration_ms, toolCalls: r.tool_calls, editCalls: r.edit_calls, error: r.error ? truncate(r.error, 300) : null, attempt: r.attempt, iterationId: r.iteration_id, usage };
    });
  } catch (e) { out.agentRunsError = errText(e); }
  try {
    out.versions = db.prepare("SELECT id, commit_sha, state, is_active FROM preview_versions ORDER BY id").all() as unknown[];
  } catch { out.versions = []; }
  return out;
}

interface Snapshot {
  label: string; headSha: string | null; clean: boolean | null;
  changedPaths: string[]; appSpecPresent: boolean; sourceStats: Record<string, number>;
  worktreePath: string;
}

function scanSource(worktree: string): Record<string, number> {
  const stats: Record<string, number> = {
    filesScanned: 0, hexColors: 0, hexColorsOutsideTheme: 0, responsiveTokens: 0,
    calendarMentions: 0, boardMentions: 0, timelineMentions: 0, searchMentions: 0,
  };
  const roots = ["app", "components", "lib", "frontend"];
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || stats.filesScanned > 600) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (name === "node_modules" || name === ".next" || name.startsWith(".")) continue;
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { walk(p, depth + 1); continue; }
      if (st.size > 300_000 || !/\.(tsx?|jsx?|css|json)$/.test(name)) continue;
      stats.filesScanned += 1;
      let text = "";
      try { text = readFileSync(p, "utf8"); } catch { continue; }
      const hexes = text.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
      stats.hexColors += hexes.length;
      if (!/theme/i.test(p)) stats.hexColorsOutsideTheme += hexes.length;
      stats.responsiveTokens += (text.match(/\b(sm|md|lg|xl):/g) ?? []).length;
      const low = text.toLowerCase();
      stats.calendarMentions += (low.match(/calendar/g) ?? []).length;
      stats.boardMentions += (low.match(/\bboard\b/g) ?? []).length;
      stats.timelineMentions += (low.match(/timeline/g) ?? []).length;
      stats.searchMentions += (low.match(/search/g) ?? []).length;
    }
  };
  for (const r of roots) walk(join(worktree, r), 0);
  return stats;
}

function snapshotStep(worktree: string, baselineSha: string | null, label: string, evidenceDir: string): Snapshot {
  mkdirSync(evidenceDir, { recursive: true });
  const headSha = gitIn(worktree, ["rev-parse", "HEAD"]);
  const status = gitIn(worktree, ["status", "--porcelain"]);
  let changedPaths: string[] = [];
  if (baselineSha && headSha) {
    const diff = gitIn(worktree, ["diff", "--name-only", baselineSha, headSha]);
    if (diff) changedPaths = diff.split("\n").filter(Boolean);
    const patch = gitIn(worktree, ["diff", baselineSha, headSha]);
    if (patch) writeFileSync(join(evidenceDir, `${label}-diff.patch`), patch.slice(0, 800_000), "utf8");
  }
  if (changedPaths.length === 0 && status) changedPaths = status.split("\n").filter(Boolean).map((l) => l.slice(3).trim());
  const specPath = join(worktree, "app-spec", "app.json");
  const appSpecPresent = existsSync(specPath);
  if (appSpecPresent) {
    try { writeFileSync(join(evidenceDir, `${label}-spec.json`), readFileSync(specPath, "utf8"), "utf8"); } catch { /* ignore */ }
  }
  return {
    label, headSha, clean: status === null ? null : status === "", changedPaths,
    appSpecPresent, sourceStats: scanSource(worktree), worktreePath: worktree,
  };
}

// ---------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------

function loadDemoBlueprint(demoDbPath: string): AppBlueprint {
  const demo = new Database(demoDbPath, { readonly: true });
  try {
    const row = demo.prepare(
      "SELECT b.blueprint_json FROM customization_brief_revisions b JOIN organizations o ON o.id = b.organization_id WHERE o.slug = 'demo-copper-kettle' ORDER BY b.revision DESC LIMIT 1"
    ).get() as { blueprint_json: string } | undefined;
    if (!row) throw new Error(`demo blueprint not found in ${demoDbPath}`);
    return JSON.parse(row.blueprint_json) as AppBlueprint;
  } finally { demo.close(); }
}

function mutateFaultBlueprint(bp: AppBlueprint, fault: string): AppBlueprint {
  const copy = JSON.parse(JSON.stringify(bp)) as { spec: Record<string, unknown> };
  const entities = copy.spec.entities as Array<Record<string, unknown>>;
  const order = entities.find((e) => e.key === "wholesale_order");
  if (!order) throw new Error("wholesale_order entity missing from demo blueprint");
  if (fault === "relation") {
    const fields = order.fields as Array<Record<string, unknown>>;
    const customer = fields.find((f) => f.key === "customer") as Record<string, unknown>;
    (customer.relation as Record<string, unknown>).entity = "coffee_product";
  } else if (fault === "transition") {
    const wf = order.workflow as Record<string, unknown>;
    wf.transitions = (wf.transitions as Array<Record<string, unknown>>).filter(
      (t) => !(t.from === "roasted" && t.to === "delivered"));
  } else if (fault === "dashboard") {
    const dashboards = copy.spec.dashboards as Array<Record<string, unknown>>;
    const cards = dashboards[0]?.cards as Array<Record<string, unknown>>;
    const filter = cards[0]?.filter as Record<string, unknown> | undefined;
    if (filter) filter.value = ["delivered"];
  } else throw new Error(`unknown fault ${fault}`);
  return copy as unknown as AppBlueprint;
}

function seedOrg(input: {
  slug: string; name: string; businessType: BusinessCase["businessType"]; tagline?: string;
  description: string; visualDirection?: string; blueprint: AppBlueprint;
}): { orgId: number; revision: number } {
  runMigrations();
  const created = createOrganization({
    name: input.name, slug: input.slug, businessType: input.businessType,
    ...(input.tagline !== undefined ? { tagline: input.tagline } : {}),
    businessDescription: input.description, tokenBudget: 2_000_000,
  });
  const saved = saveBriefRevision({
    organizationId: created.id, businessDescription: input.description,
    ...(input.visualDirection ? { visualDirection: input.visualDirection } : {}),
    blueprint: input.blueprint,
  });
  return { orgId: created.id, revision: saved.revision };
}

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------

async function runDiscoveryNode(key: string, nodeDir: string, slugOverride?: string): Promise<void> {
  const startedAt = new Date().toISOString();
  const c = discCase(key);
  const slug = slugOverride ?? `resdisc-${key}`.slice(0, 40);
  const t0 = Date.now();
  let outcome: DiscoveryOutcome | null = null;
  let operatorDecision = false;
  let error: string | null = null;
  // One disclosed retry on hard failure (invalid blueprint / agent error).
  // Attempts are recorded so Track 1 measures first-attempt validity too.
  const attempts: Array<Record<string, unknown>> = [];
  for (let attempt = 1; attempt <= 2 && !outcome; attempt++) {
    const a0 = Date.now();
    try {
      outcome = await discoverAppBlueprintWithMetadata({
        description: c.brief,
        visualDirection: c.visual || undefined,
        profile: { businessName: c.name, businessType: c.businessType, tagline: c.tagline },
        slug,
      });
      attempts.push({ attempt, status: "ok", durationMs: Date.now() - a0 });
      error = null;
    } catch (err) {
      if (err instanceof DiscoveryOperatorDecisionError) {
        operatorDecision = true;
        outcome = { blueprint: err.blueprint, provenance: err.provenance, contractVersion: 2, unresolved: err.decisions };
        attempts.push({ attempt, status: "operator_decision", durationMs: Date.now() - a0 });
        error = null;
      } else {
        error = errText(err);
        attempts.push({ attempt, status: "failed", durationMs: Date.now() - a0, error: error.slice(0, 300) });
      }
    }
  }
  const durationMs = Date.now() - t0;
  if (outcome) {
    writeJson(join(nodeDir, "outcome.json"), {
      blueprint: outcome.blueprint, provenance: outcome.provenance,
      contractVersion: outcome.contractVersion, unresolved: outcome.unresolved,
    });
    writeJson(join(nodeDir, "blueprint.json"), outcome.blueprint);
  }
  const unresolved = outcome
    ? (outcome.unresolved.length > 0 ? outcome.unresolved : outcome.provenance ? blockingDecisions(outcome.provenance) : [])
    : [];
  const result = {
    nodeId: `disc-${key}`, kind: "discovery", key, brief: c.brief, profile: c.name,
    status: error ? "failed" : operatorDecision ? "completed_with_unresolved" : "completed",
    error, operatorDecision, durationMs, attempts, startedAt, model: MODEL,
    contractVersion: outcome?.contractVersion ?? null,
    semanticFingerprint: outcome ? semanticFingerprint(outcome.blueprint) : null,
    unresolvedCount: unresolved.length,
    unresolved: unresolved.map((d) => ({ path: d.path, origin: d.origin, assumptionClass: d.assumptionClass, question: d.question ?? null })),
    entityKeys: outcome ? outcome.blueprint.spec.entities.map((e) => e.key) : [],
    collect: (() => { try { return collectDb(null); } catch (e) { return { error: errText(e) }; } })(),
  };
  writeJson(join(nodeDir, "result.json"), result);
  console.log(`[research] discovery ${key}: ${result.status} (${durationMs}ms, unresolved=${result.unresolvedCount})`);
}

async function runGenerateNode(key: string, nodeDir: string, runRoot: string, demoDbPath: string): Promise<void> {
  const startedAt = new Date().toISOString();
  const isFault = key.startsWith("fault-");
  const fault = isFault ? key.slice("fault-".length) : null;
  const biz = BUSINESSES.find((b) => b.id === key) ?? BUSINESSES[0]!;
  const slug = (isFault ? `res-fault-${fault}` : `res-${biz.id}`).slice(0, 40);

  let blueprint: AppBlueprint;
  let briefText = biz.brief;
  let visual = biz.visualDirection;
  if (isFault || biz.id === "wholesale") {
    blueprint = loadDemoBlueprint(demoDbPath);
    if (isFault && fault) {
      blueprint = mutateFaultBlueprint(blueprint, fault);
      writeJson(join(nodeDir, "seed-blueprint.json"), blueprint);
    }
  } else {
    const outcomePath = join(runRoot, `disc-${biz.id}`, "outcome.json");
    if (!existsSync(outcomePath)) throw new Error(`missing discovery outcome for ${biz.id} at ${outcomePath}`);
    const outcome = JSON.parse(readFileSync(outcomePath, "utf8")) as { blueprint: AppBlueprint };
    blueprint = outcome.blueprint;
  }

  const seeded = seedOrg({
    slug, name: biz.name, businessType: biz.businessType, tagline: biz.tagline,
    description: briefText, visualDirection: visual, blueprint,
  });
  const { path: worktree } = ensureWorktree(slug);
  const baselineSha = gitIn(worktree, ["rev-parse", "HEAD"]);
  writeJson(join(nodeDir, "seed.json"), { slug, orgId: seeded.orgId, baselineSha, blueprint });

  const genDeps: GenerateDeps = {
    provisionOrg: async (s: string) => ({ worktree: ensureWorktree(s).path }),
    seedPreviewDb: async () => ({ orgId: "research", userId: "research", counts: { ...EMPTY_COUNTS } }),
    pipeline: servingFakes(),
  };
  const t0 = Date.now();
  let genError: string | null = null;
  let genVersionId: number | null = null;
  let genIterationId: number | null = null;
  try {
    const gen = await generateInitialVersion(slug, genDeps);
    genVersionId = gen.versionId;
  } catch (err) { genError = errText(err); }
  const wallMs = Date.now() - t0;
  try {
    const row = getDb().prepare("SELECT id FROM customization_iterations WHERE organization_id = ? ORDER BY id DESC LIMIT 1")
      .get(seeded.orgId) as { id: number } | undefined;
    genIterationId = row?.id ?? null;
  } catch { /* ignore */ }

  const evidenceDir = join(nodeDir, "evidence");
  const snapshot = snapshotStep(worktree, baselineSha, "generate", evidenceDir);
  const result = {
    nodeId: `gen-${key}`, kind: "generate", businessId: biz.id, fault,
    slug, orgId: seeded.orgId, baselineSha, startedAt, model: MODEL,
    generate: { ok: genError === null, error: genError, iterationId: genIterationId, versionId: genVersionId, wallMs },
    snapshot, ...collectDb(seeded.orgId),
  };
  writeJson(join(nodeDir, "result.json"), result);
  console.log(`[research] generate ${key}: ok=${genError === null} head=${snapshot.headSha?.slice(0, 10) ?? "none"} (${wallMs}ms)`);
}

async function waitStepDone(iterationId: number): Promise<{ status: string; error: string | null }> {
  const deadline = Date.now() + STEP_CAP_MS;
  for (;;) {
    try {
      const done = await waitForIteration(iterationId, 60_000);
      return { status: done.status, error: done.error };
    } catch {
      const row = getDb().prepare("SELECT status, error FROM customization_iterations WHERE id = ?")
        .get(iterationId) as { status: string; error: string | null } | undefined;
      if (row && ["completed", "failed", "paused", "escalated"].includes(row.status)) {
        return { status: row.status, error: row.error };
      }
      if (Date.now() > deadline) return { status: row?.status ?? "running", error: `step cap ${STEP_CAP_MS}ms exceeded` };
    }
  }
}

async function runFeedbackChainNode(nodeDir: string): Promise<void> {
  const startedAt = new Date().toISOString();
  const slug = "res-wholesale";
  const { path: worktree } = ensureWorktree(slug);
  const orgRow = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as { id: number } | undefined;
  if (!orgRow) throw new Error(`chain org ${slug} not found (run gen-wholesale first)`);
  const evidenceDir = join(nodeDir, "evidence");
  mkdirSync(evidenceDir, { recursive: true });

  const steps: Array<Record<string, unknown>> = [];
  let prevHead = gitIn(worktree, ["rev-parse", "HEAD"]);
  let prevGoodHead = prevHead;
  const baselineSha = (() => {
    try {
      const seedPath = resolve(join(dirname(nodeDir), "gen-wholesale", "seed.json"));
      if (existsSync(seedPath)) return (JSON.parse(readFileSync(seedPath, "utf8")) as { baselineSha: string | null }).baselineSha;
    } catch { /* fall through */ }
    return null;
  })();

  for (const step of FEEDBACK_STEPS) {
    const t0 = Date.now();
    const rec: Record<string, unknown> = {
      stepId: step.id, experiment: step.experiment, message: step.message, page: step.page,
      prevHead, status: null, error: null, startError: null, iterationId: null, wallMs: null,
    };
    try {
      const { id: feedbackId } = submitFeedback({ slug, page: step.page, message: step.message });
      rec.feedbackId = feedbackId;
      const iterDeps: IterationDeps = { timeoutMs: 30 * 60_000, pipeline: { ...servingFakes() } };
      const iterationId = await startIteration(slug, [feedbackId], iterDeps);
      rec.iterationId = iterationId;
      const done = await waitStepDone(iterationId);
      rec.status = done.status; rec.error = done.error;
    } catch (err) {
      rec.startError = errText(err);
      rec.status = "start_failed";
    }
    rec.wallMs = Date.now() - t0;
    const snapshot = snapshotStep(worktree, baselineSha, step.id, evidenceDir);
    rec.snapshot = snapshot;
    rec.headPreserved = snapshot.headSha === prevGoodHead;
    if (rec.status === "completed") prevGoodHead = snapshot.headSha;
    prevHead = snapshot.headSha;
    steps.push(rec);
    console.log(`[research] chain ${step.id}: status=${String(rec.status)} head=${snapshot.headSha?.slice(0, 10) ?? "none"}`);
    writeJson(join(nodeDir, "steps-progress.json"), { steps });
  }

  const result = {
    nodeId: "feedback-chain", kind: "feedback-chain", businessId: "wholesale",
    slug, orgId: orgRow.id, startedAt, model: MODEL, baselineSha, steps,
    ...collectDb(orgRow.id),
  };
  writeJson(join(nodeDir, "result.json"), result);
  console.log(`[research] feedback chain done (${steps.length} steps)`);
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

function runOrchestrator(args: Record<string, string | true>): void {
  const runId = argStr(args, "--run-id") ?? new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const root = resolve(argStr(args, "--root") ?? join(process.cwd(), "data", "research", runId));
  const demoDb = resolve(argStr(args, "--demo-db") ?? join(process.cwd(), "data", "demo-builder.db"));
  const only = argStr(args, "--only")?.split(",").map((s) => s.trim()).filter(Boolean);
  mkdirSync(root, { recursive: true });
  const self = resolve(process.argv[1] ?? join(process.cwd(), "scripts", "research.ts"));
  const tsxBin = join(process.cwd(), "node_modules", ".bin", "tsx");
  const gitHead = (() => { try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { return null; } })();
  const briefsHash = createHash("sha256")
    .update(JSON.stringify([...BUSINESSES.map((b) => b.brief), AMBIGUOUS_BRIEF, COMPLEX_BRIEF, CONTRADICTORY_BRIEF, PERTURBED_BRIEF, SHIFT_BRIEF, FEEDBACK_STEPS.map((s) => s.message)]))
    .digest("hex");
  writeJson(join(root, "manifest.json"), {
    runId, model: MODEL, gitHead, briefsSha256: briefsHash, root, demoDb,
    controls: {
      implementMode: "legacy", taskParallelism: "off", replications: 1,
      planTimeoutMs: 900_000, planTimeoutNote: "raised from 300s production default via BUILDER_PLAN_TIMEOUT_MS; discovery turns otherwise time out mid-generation",
      servingLayerFaked: ["postgres provisioning", "preview seed", "candidate stage/promote/discard", "screenshot capture", "candidate spec-apply", "vision review"],
      servingLayerReal: ["plan", "implement", "validation gates", "scope checks", "recordVersion"],
    },
    nodes: nodeDefs().map((n) => n.id), startedAt: new Date().toISOString(),
  });
  console.log(`[research] run ${runId} root=${root}`);

  const log: Array<Record<string, unknown>> = [];
  const logPath = join(root, "run-log.json");
  if (existsSync(logPath)) { try { log.push(...(JSON.parse(readFileSync(logPath, "utf8")) as Array<Record<string, unknown>>)); } catch { /* ignore */ } }

  for (const node of nodeDefs()) {
    if (only && !only.includes(node.id)) continue;
    const nodeDir = join(root, node.id);
    const envDir = join(root, node.envNodeId ?? node.id);
    mkdirSync(nodeDir, { recursive: true });
    const resultPath = join(nodeDir, "result.json");
    if (existsSync(resultPath)) {
      console.log(`[research] skip ${node.id} (result exists)`);
      log.push({ nodeId: node.id, status: "skipped_existing" });
      writeJson(logPath, log);
      continue;
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BUILDER_DB_PATH: join(envDir, "builder.db"),
      BUILDER_DATA_DIR: join(envDir, "data"),
      BUILDER_MIRROR_PATH: join(root, "mirror.git"),
      BUILDER_IMPLEMENT_MODE: "legacy",
      BUILDER_TASK_PARALLEL: "off",
      BUILDER_PLANNER_MODEL: MODEL,
      BUILDER_AGENT_MODEL: MODEL,
      BUILDER_REVIEW_MODEL: MODEL,
      BUILDER_DISCOVERY_LLM: "1",
      // Deviation from production default (300s plan turns repeatedly kill
      // discovery mid-generation); recorded in manifest controls.
      BUILDER_PLAN_TIMEOUT_MS: "900000",
    };
    delete env.VITEST;
    delete env.BUILDER_CONTEXT_DEDUP_AB;
    delete env.BUILDER_DISCOVERY_OFFLINE;
    const timeoutMs = NODE_TIMEOUT_MS[node.kind] * Number(process.env.RESEARCH_TIMEOUT_MULT ?? 1);
    const childLog = join(root, `${node.id}.log`);
    const fd = openSync(childLog, "w");
    console.log(`[research] node ${node.id} starting (timeout ${Math.round(timeoutMs / 60000)}min, log ${childLog})`);
    const started = Date.now();
    const res = spawnSync(tsxBin, [self, "--node", node.id, "--node-key", node.key, "--node-dir", nodeDir, "--run-root", root, "--demo-db", demoDb], {
      cwd: process.cwd(), env, stdio: ["ignore", fd, fd], timeout: timeoutMs,
    });
    const wallMs = Date.now() - started;
    const done = existsSync(resultPath);
    log.push({
      nodeId: node.id, exitCode: res.status ?? null, signal: res.signal ?? null,
      wallMs, resultWritten: done, timedOut: res.error?.message?.includes("ETIMEDOUT") ?? false,
    });
    writeJson(logPath, log);
    console.log(`[research] node ${node.id} exit=${res.status ?? "null"} wall=${Math.round(wallMs / 1000)}s result=${done}`);
  }

  if (args["--skip-rollup"] !== true && !only) {
    writeRollup(root, runId);
    console.log(`[research] rollup written under ${join(root, "rollup")}`);
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args["--rollup-only"] === true) {
    const root = resolve(argStr(args, "--root") ?? "");
    writeRollup(root, argStr(args, "--run-id") ?? "rollup-only");
    console.log(`rollup written under ${join(root, "rollup")}`);
    return;
  }
  if (typeof args["--smoke-disc"] === "string") {
    const key = args["--smoke-disc"] as string;
    const dir = resolve(argStr(args, "--node-dir") ?? join(process.cwd(), "data", "research-smoke", "disc"));
    mkdirSync(dir, { recursive: true });
    await runDiscoveryNode(key === "wholesale" ? "wholesale-1" : key, dir, "resdisc-smoke");
    return;
  }
  const nodeId = argStr(args, "--node");
  if (nodeId) {
    const node = nodeDefs().find((n) => n.id === nodeId);
    if (!node) throw new Error(`unknown node ${nodeId}`);
    const nodeDir = resolve(argStr(args, "--node-dir") ?? join(process.cwd(), "data", "research", nodeId));
    const runRoot = resolve(argStr(args, "--run-root") ?? join(process.cwd(), "data", "research"));
    const demoDb = resolve(argStr(args, "--demo-db") ?? join(process.cwd(), "data", "demo-builder.db"));
    mkdirSync(nodeDir, { recursive: true });
    if (node.kind === "disc") await runDiscoveryNode(node.key, nodeDir);
    else if (node.kind === "gen") await runGenerateNode(node.key, nodeDir, runRoot, demoDb);
    else await runFeedbackChainNode(nodeDir);
    return;
  }
  runOrchestrator(args);
}

if (process.argv[1]?.includes("research")) {
  main().catch((err) => {
    console.error("[research] failed:", err);
    process.exitCode = 1;
  });
}
