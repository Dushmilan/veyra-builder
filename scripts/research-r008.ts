/**
 * R-008 Phase 4 controlled-comparison harness.
 *
 * Runs the 3 x 3 controlled comparison (arms A/B/C x bk-01/02/03):
 *   - one fresh SQLite DB + data dir per cell, shared bare mirror slice
 *   - same model/config all roles and arms (owner-selected)
 *   - frozen briefs/dossiers/baseline/reference inputs verified before run
 *   - real discovery + generation pipeline; arm-invariant serving fakes
 *   - deterministic customer oracle for arms B/C (never arm A)
 *   - oracle interaction log at docs/experiments/R-008/oracle/oracle-log-<run-id>.jsonl
 *   - per-cell evidence under docs/experiments/R-008/runs/<run-id>/arm-x/<business>/
 *
 * Research-harness only. No production code or production behavior is changed.
 *
 * Usage:
 *   # dry verification of frozen Phase 2 inputs
 *   npx tsx scripts/research-r008.ts --verify-only
 *   # full run (owner-selected model env required)
 *   BUILDER_PLANNER_MODEL=... BUILDER_AGENT_MODEL=... BUILDER_REVIEW_MODEL=... \
 *     npx tsx scripts/research-r008.ts --run-id <run-id>
 *   # single cell (normally spawned by the orchestrator)
 *   npx tsx scripts/research-r008.ts --cell A --business bk-01 --run-id ... --cell-dir ...
 *
 * No model calls happen in --verify-only mode.
 */
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getDb, runMigrations } from "../lib/db";
import { createOrganization, type BusinessType } from "../lib/orgs";
import { saveBriefRevision } from "../lib/customization-brief";
import { dataDir, ensureWorktree } from "../lib/git";
import { discoverAppBlueprintWithMetadata, discoveryTimeoutMs, type DiscoveryOutcome } from "../worker/discovery";
import { generateInitialVersion, type GenerateDeps } from "../worker/generate";
import type { PipelineDeps } from "../worker/pipeline";
import type { CaptureReviewSetOptions } from "../worker/capture-review";
import { runAgent } from "../worker/agent";
import { digestCanonicalJson } from "../lib/decision-state-primitives";
import {
  dossierPathFor,
  expectedDossierSha256,
  findBusiness,
  normalizedBriefDigest,
  normalizedReadPathSha,
  R008_BASELINE_PATH,
  R008_ORACLE_IMPL_PATH,
  R008_ORACLE_VERSION_PATH,
  R008_REFERENCE_FREEZE_PATH,
  verifyFrozenR008,
  type FrozenR008,
} from "./r008-harness/frozen";
import { OracleSession, type R008Arm } from "./r008-harness/oracle-session";
import { runDynamicDiscovery } from "./r008-harness/dynamic-discovery";
import {
  buildApprovedSpec,
  findApprovalBlockers,
  assertApprovedSpecDigest,
} from "./r008-harness/approval";
import {
  R008_CLASSIFICATION_VERSION,
  R008_CONTRACTS_VERSION,
  R008_PROVENANCE_VERSION,
} from "./r008-harness/contracts";
import { extractArchitectureSignature } from "./r008-harness/extract";

const HARNESS_VERSION = "r008-harness-1";
const ARMS: R008Arm[] = ["A", "B", "C"];
const ARM_DIRS: Record<R008Arm, string> = { A: "arm-a", B: "arm-b", C: "arm-c" };
const MODEL_ENV_KEYS = ["BUILDER_PLANNER_MODEL", "BUILDER_AGENT_MODEL", "BUILDER_REVIEW_MODEL"] as const;
const EMPTY_COUNTS = {
  users: 0,
  workspaces: 0,
  spaces: 0,
  folders: 0,
  lists: 0,
  tasks: 0,
  savedViews: 0,
  templates: 0,
  clients: 0,
  projects: 0,
  invoices: 0,
};
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
);
const DEFAULT_TOKEN_BUDGET = 1_000_000_000;
const DEFAULT_TURN_BUDGET = 300_000;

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
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

function errText(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

function sha256FileHex(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function resolveModelConfig(env: NodeJS.ProcessEnv = process.env): string {
  const values = MODEL_ENV_KEYS.map((key) => (env[key] ?? "").trim());
  if (values.some((value) => value.length === 0)) {
    throw new Error(
      `R-008 requires owner-selected model env: set ${MODEL_ENV_KEYS.join(", ")}`
    );
  }
  if (values[0] !== values[1] || values[0] !== values[2]) {
    throw new Error(
      `R-008 requires one model for all roles; got ${MODEL_ENV_KEYS.map(
        (key, i) => `${key}=${values[i]}`
      ).join(" ")}`
    );
  }
  return values[0]!;
}

function resolveTokenBudget(): number {
  const raw = Number(process.env.R008_TOKEN_BUDGET ?? DEFAULT_TOKEN_BUDGET);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_TOKEN_BUDGET;
}

function resolveTurnBudget(): number {
  const raw = Number(process.env.R008_TURN_BUDGET ?? DEFAULT_TURN_BUDGET);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_TURN_BUDGET;
}

function frozenOrThrow(): FrozenR008 {
  const verification = verifyFrozenR008();
  if (!verification.ok || !verification.frozen) {
    throw new Error(
      `R-008 frozen inputs failed verification:\n- ${verification.errors.join("\n- ")}`
    );
  }
  return verification.frozen;
}

function parseJsonOrNull(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { unparsed: true, preview: text.slice(0, 500) };
  }
}

function gitOutput(worktree: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", worktree, ...args], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function stageDurationMs(startedAt: string, finishedAt: string | null): number | null {
  if (!finishedAt) return null;
  const ms = Date.parse(finishedAt) - Date.parse(startedAt);
  return Number.isFinite(ms) ? ms : null;
}

function summarizeOutcome(outcome: DiscoveryOutcome): Record<string, unknown> {
  const byOrigin: Record<string, number> = {};
  for (const decision of outcome.provenance?.decisions ?? []) {
    byOrigin[decision.origin] = (byOrigin[decision.origin] ?? 0) + 1;
  }
  return {
    contractVersion: outcome.contractVersion,
    decisionCount: outcome.provenance?.decisions.length ?? 0,
    decisionsByOrigin: byOrigin,
    unresolvedCount: outcome.unresolved.length,
    unresolvedPaths: outcome.unresolved.map((decision) => decision.path),
    blueprintSha256: digestCanonicalJson(outcome.blueprint),
    provenanceSha256: outcome.provenance ? digestCanonicalJson(outcome.provenance) : null,
  };
}

function fullDiscoveryPayload(outcome: DiscoveryOutcome): Record<string, unknown> {
  return {
    contractVersion: outcome.contractVersion,
    blueprint: outcome.blueprint,
    provenance: outcome.provenance,
    unresolved: outcome.unresolved,
  };
}

function servingFakes(): PipelineDeps {
  const ports = { apiPort: 4921, webPort: 5921 };
  const flipActive = (versionId: number) => {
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
  };
  return {
    implementMode: "legacy",
    taskParallelism: "off",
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
      flipActive(versionId);
    },
    discardCandidate: async (versionId: number) => {
      getDb()
        .prepare(
          "UPDATE preview_versions SET state = 'discarded', review_token = NULL, is_active = 0 WHERE id = ?"
        )
        .run(versionId);
    },
    captureReviewSet: async (opts: CaptureReviewSetOptions) => {
      const dir = join(dataDir(), "r008-reviews", String(opts.versionId), `attempt-${opts.attempt}`);
      mkdirSync(dir, { recursive: true });
      return opts.targets.map((target) => {
        const path = join(dir, `${target.key}-1440x900.png`);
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

function collectDbSnapshot(orgId: number): Record<string, unknown> {
  const db = getDb();
  const org = db
    .prepare("SELECT id, slug, name, created_at FROM organizations WHERE id = ?")
    .get(orgId) as Record<string, unknown> | undefined;
  const iterations = db
    .prepare(
      "SELECT * FROM customization_iterations WHERE organization_id = ? ORDER BY id"
    )
    .all(orgId) as Array<Record<string, unknown>>;
  const stagesByIteration: Record<string, unknown> = {};
  for (const iteration of iterations) {
    try {
      const rows = db
        .prepare(
          "SELECT stage, attempt, status, started_at, finished_at, error, artifact_json FROM iteration_stages WHERE iteration_id = ? ORDER BY id"
        )
        .all(iteration.id) as Array<{
        stage: string;
        attempt: number;
        status: string;
        started_at: string;
        finished_at: string | null;
        error: string | null;
        artifact_json: string | null;
      }>;
      stagesByIteration[String(iteration.id)] = rows.map((row) => {
        let summary: unknown = null;
        if (row.artifact_json) {
          try {
            const parsed = JSON.parse(row.artifact_json) as Record<string, unknown>;
            summary = {};
            for (const key of [
              "status",
              "ok",
              "commitSha",
              "specApplied",
              "implementMode",
              "verdict",
              "error",
              "attempt",
            ]) {
              if (key in parsed) (summary as Record<string, unknown>)[key] = parsed[key];
            }
          } catch {
            summary = { unparsed: true, preview: row.artifact_json.slice(0, 300) };
          }
        }
        return {
          stage: row.stage,
          attempt: row.attempt,
          status: row.status,
          durationMs: stageDurationMs(row.started_at, row.finished_at),
          error: row.error,
          artifact: summary,
        };
      });
    } catch {
      stagesByIteration[String(iteration.id)] = [];
    }
  }
  const agentRuns = db
    .prepare(
      "SELECT id, stage, role, model, status, duration_ms, timeout_ms, tool_calls, edit_calls, error, usage_json, attempt, iteration_id, created_at FROM agent_runs ORDER BY id"
    )
    .all() as Array<Record<string, unknown>>;
  const versions = db
    .prepare("SELECT id, commit_sha, state, is_active, environment_id, created_at FROM preview_versions WHERE organization_id = ? ORDER BY id")
    .all(orgId) as Array<Record<string, unknown>>;
  return { organization: org ?? null, iterations, stagesByIteration, agentRuns, versions };
}

function collectGeneratedArtifacts(input: {
  worktree: string;
  baselineSha: string;
  commitSha: string | null;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {
    worktree: input.worktree,
    baselineSha: input.baselineSha,
    commitSha: input.commitSha,
  };
  if (!existsSync(input.worktree)) return { ...out, worktreeExists: false };
  out.worktreeExists = true;
  out.head = gitOutput(input.worktree, ["rev-parse", "HEAD"])?.trim() ?? null;
  out.clean = (gitOutput(input.worktree, ["status", "--porcelain"]) ?? "").trim() === "";
  const sha = input.commitSha ?? (typeof out.head === "string" ? out.head : null);
  if (!sha) return out;

  const showFile = (path: string): string | null => {
    const raw = gitOutput(input.worktree, ["show", `${sha}:${path}`]);
    return raw !== null ? raw : null;
  };
  const specRaw = showFile("app-spec/app.json");
  const seedRaw = showFile("app-spec/seed.json");
  out.appSpecRaw = specRaw;
  out.appSpec = parseJsonOrNull(specRaw);
  out.seedRaw = seedRaw;
  out.seed = parseJsonOrNull(seedRaw);

  if (input.baselineSha) {
    const names = gitOutput(input.worktree, [
      "diff",
      "--name-status",
      input.baselineSha,
      sha,
    ]);
    out.changedPaths = (names ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\t/);
        return { status: parts[0] ?? "", path: parts.slice(1).join("\t") };
      });
    out.shortstat = (gitOutput(input.worktree, ["diff", "--shortstat", input.baselineSha, sha]) ?? "").trim();
    const committedRoutes = gitOutput(input.worktree, ["ls-tree", "-r", "--name-only", sha, "frontend/app"]);
    const baselineRoutes = new Set(
      (gitOutput(input.worktree, ["ls-tree", "-r", "--name-only", input.baselineSha, "frontend/app"]) ?? "")
        .split(/\r?\n/)
        .filter(Boolean)
    );
    const allRoutes = (committedRoutes ?? "").split(/\r?\n/).filter(Boolean);
    out.routeFiles = allRoutes;
    out.newRouteFiles = allRoutes.filter((path) => !baselineRoutes.has(path));
  }
  return out;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

interface CellArgs {
  arm: R008Arm;
  businessId: string;
  runId: string;
  cellDir: string;
  oracleLogPath: string;
  model: string;
}

/**
 * Run one cell (arm x business) in the current process with an isolated DB/data
 * dir (set by the orchestrator env). Returns the written result record.
 */
async function runCell(args: CellArgs): Promise<Record<string, unknown>> {
  const frozen = frozenOrThrow();
  const business = findBusiness(frozen, args.businessId);
  mkdirSync(args.cellDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const slug = `r008-${args.arm.toLowerCase()}-${business.id}`;
  const tokenBudget = resolveTokenBudget();
  const result: Record<string, unknown> = {
    researchId: "R-008",
    phase: "Phase 4",
    runId: args.runId,
    arm: args.arm,
    businessId: business.id,
    businessName: business.name,
    slug,
    model: args.model,
    baselineCommit: frozen.baselineCommit,
    startedAt,
    status: "running",
    harnessVersion: HARNESS_VERSION,
  };
  let orgId: number | null = null;
  let stage = "setup";
  let worktree = "";

  const failAndWrite = (error: unknown): Record<string, unknown> => {
    result.status = "not_evaluated";
    result.failureStage = stage;
    result.error = errText(error);
    result.finishedAt = new Date().toISOString();
    if (orgId !== null) {
      try {
        result.db = collectDbSnapshot(orgId);
      } catch {
        // keep original failure evidence
      }
    }
    writeJson(join(args.cellDir, "result.json"), result);
    return result;
  };

  try {
    runMigrations();
    const created = createOrganization({
      name: business.name,
      slug,
      businessType: business.businessType as BusinessType,
      ...(business.tagline ? { tagline: business.tagline } : {}),
      businessDescription: business.businessDescription,
      tokenBudget,
    });
    orgId = created.id;
    result.orgId = orgId;

    worktree = ensureWorktree(slug).path;
    const actualBaseline = (gitOutput(worktree, ["rev-parse", "HEAD"]) ?? "").trim();
    if (actualBaseline !== frozen.baselineCommit) {
      throw new Error(
        `worktree baseline ${actualBaseline || "(unknown)"} does not match frozen baseline ${frozen.baselineCommit}`
      );
    }
    result.worktree = worktree;

    writeJson(join(args.cellDir, "cell-config.json"), {
      researchId: "R-008",
      phase: "Phase 4",
      runId: args.runId,
      arm: args.arm,
      businessId: business.id,
      model: args.model,
      slug,
      baselineCommit: frozen.baselineCommit,
      baselineInventorySha256: frozen.baselineInventorySha256,
      briefSha256: normalizedBriefDigest(frozen, business.id),
      dossierSha256: `sha256:${expectedDossierSha256(frozen, business.id)}`,
      oracleLogPath: args.oracleLogPath,
      implementation: { implementMode: "legacy", taskParallelism: "off" },
      policyVersions: {
        contracts: R008_CONTRACTS_VERSION,
        classification: R008_CLASSIFICATION_VERSION,
        provenance: R008_PROVENANCE_VERSION,
      },
      harnessVersion: HARNESS_VERSION,
      startedAt,
    });

    stage = "discovery";
    const discoveryStarted = Date.now();
    const discoveryInput = {
      description: business.businessDescription,
      profile: {
        businessName: business.name,
        businessType: business.businessType,
        tagline: business.tagline,
      },
      visualDirection: business.visualDirection ?? "",
      slug,
      organizationId: orgId,
    };
    const baseDiscovery = await discoverAppBlueprintWithMetadata(discoveryInput);
    let finalDiscovery = baseDiscovery;
    let dynamicArtifact: unknown = null;
    let oracleMetrics: unknown = null;
    let approvedSpec: Record<string, unknown> | null = null;
    let approvalBlockers: unknown = null;

    if (args.arm !== "A") {
      const oracleSession = new OracleSession({
        dossierPath: resolve(frozen.root, dossierPathFor(business.id)),
        logPath: args.oracleLogPath,
        runId: args.runId,
        arm: args.arm,
        businessId: business.id,
        expectedDossierSha256: expectedDossierSha256(frozen, business.id),
      });
      const modelCall = async ({
        prompt,
        stage: modelStage,
      }: {
        prompt: string;
        stage: "r008_recommendation_analysis" | "r008_final_blueprint";
        round: number;
      }): Promise<string> => {
        const turn = await runAgent({
          slug,
          prompt,
          budget: resolveTurnBudget(),
          timeoutMs: discoveryTimeoutMs(),
          role: "plan",
          stage: modelStage,
        });
        return turn.finalText;
      };
      const dynamic = await runDynamicDiscovery({
        business,
        baselineInventory: frozen.baseline,
        baseDiscovery,
        oracle: oracleSession,
        modelCall,
      });
      finalDiscovery = dynamic.outcome;
      dynamicArtifact = dynamic.artifact;
      oracleMetrics = oracleSession.getMetrics();

      if (args.arm === "C") {
        stage = "approval";
        const blockers = findApprovalBlockers(dynamic.artifact.recommendations);
        if (blockers.length > 0) {
          approvalBlockers = blockers;
          writeJson(join(args.cellDir, "discovery.json"), {
            baseDiscovery: fullDiscoveryPayload(baseDiscovery),
            baseDiscoverySummary: summarizeOutcome(baseDiscovery),
            finalDiscovery: fullDiscoveryPayload(finalDiscovery),
            finalDiscoverySummary: summarizeOutcome(finalDiscovery),
            dynamic: dynamicArtifact,
            oracleMetrics,
            approvalBlockers: blockers,
            approvedSpec: null,
          });
          result.status = "not_evaluated";
          result.failureStage = "approval";
          result.error = `arm C approval blocked by ${blockers.length} unresolved item(s): ${blockers
            .map((b) => `${b.id} (${b.reason})`)
            .join(", ")}`;
          result.oracleMetrics = oracleMetrics;
          result.approvalBlockers = blockers;
          result.finishedAt = new Date().toISOString();
          result.wallMs = Date.now() - Date.parse(startedAt);
          result.db = collectDbSnapshot(orgId);
          writeJson(join(args.cellDir, "result.json"), result);
          return result;
        }
        const internalContextSha256 = digestCanonicalJson({
          harnessVersion: HARNESS_VERSION,
          model: args.model,
          baselineCommit: frozen.baselineCommit,
          baselineInventorySha256: frozen.baselineInventorySha256,
          policyVersions: {
            contracts: R008_CONTRACTS_VERSION,
            classification: R008_CLASSIFICATION_VERSION,
            provenance: R008_PROVENANCE_VERSION,
          },
        });
        const now = new Date().toISOString();
        approvedSpec = buildApprovedSpec({
          specId: `spec-${args.runId}-${args.arm}-${business.id}`,
          approvalRecordId: `approval-${args.runId}-${args.arm}-${business.id}`,
          business,
          createdAt: now,
          approvedAt: now,
          approvedBy: "customer_oracle",
          inputManifest: {
            briefSha256: normalizedBriefDigest(frozen, business.id),
            dossierSha256: `sha256:${expectedDossierSha256(frozen, business.id)}`,
            baselineCommit: frozen.baselineCommit,
            baselineInventorySha256: normalizedReadPathSha(frozen, R008_BASELINE_PATH),
            internalContextSha256,
          },
          discovery: dynamic.artifact,
          blueprint: finalDiscovery.blueprint,
        });
        assertApprovedSpecDigest(approvedSpec);
        writeJson(join(args.cellDir, "approved-spec.json"), approvedSpec);
        writeJson(join(args.cellDir, "approval-record.json"), approvedSpec.approvalRecord);
      }
    }

    result.discoveryWallMs = Date.now() - discoveryStarted;
    const discoveryRecord = {
      baseDiscovery: fullDiscoveryPayload(baseDiscovery),
      baseDiscoverySummary: summarizeOutcome(baseDiscovery),
      finalDiscovery: fullDiscoveryPayload(finalDiscovery),
      finalDiscoverySummary: summarizeOutcome(finalDiscovery),
      dynamic: dynamicArtifact,
      oracleMetrics,
      approvalBlockers,
      approvedSpecDigest:
        approvedSpec && typeof approvedSpec.specDigest === "string" ? approvedSpec.specDigest : null,
      setupForm: finalDiscovery.blueprint.setupForm,
    };
    writeJson(join(args.cellDir, "discovery.json"), discoveryRecord);
    result.discovery = {
      ...summarizeOutcome(finalDiscovery),
      approvedSpecDigest: discoveryRecord.approvedSpecDigest,
      dynamicArtifactPath: dynamicArtifact ? join(args.cellDir, "discovery.json") : null,
    };
    result.oracleMetrics = oracleMetrics;

    // Persist the discovery output as the implementation brief. Arms A/B pass
    // the discovery output directly without operator confirmation, so they do
    // not attach blocking provenance rows (research provenance is kept in
    // discovery.json; nothing is auto-confirmed). Arm C's approved spec is a
    // research artifact; the implementation still consumes the approved
    // blueprint. The production provenance gate is not bypassed by mutation.
    stage = "brief_revision";
    const savedBrief = saveBriefRevision({
      organizationId: orgId,
      businessDescription: business.businessDescription,
      visualDirection: business.visualDirection ?? "",
      blueprint: finalDiscovery.blueprint,
      setupData: {},
      seedRows: [],
    });
    result.briefRevision = {
      id: savedBrief.id,
      revision: savedBrief.revision,
      provenanceRowsAttached: false,
      reason:
        "R-008 research harness passes discovery output directly to implementation; decision provenance is recorded in discovery.json and is not auto-confirmed into operator_confirmed rows",
    };

    stage = "generate";
    const generateStarted = Date.now();
    let genVersionId: number | null = null;
    let genCommitSha: string | null = null;
    let genError: string | null = null;
    const genDeps: GenerateDeps = {
      provisionOrg: async (s: string) => ({ worktree: ensureWorktree(s).path }),
      seedPreviewDb: async () =>
        ({ orgId: "r008", userId: "r008", counts: { ...EMPTY_COUNTS } }) as never,
      pipeline: servingFakes(),
    };
    try {
      const gen = await generateInitialVersion(slug, genDeps);
      genVersionId = gen.versionId;
      genCommitSha = gen.commitSha;
    } catch (error) {
      genError = errText(error);
    }
    const generateWallMs = Date.now() - generateStarted;
    if (!genCommitSha && genVersionId !== null) {
      const row = getDb()
        .prepare("SELECT commit_sha FROM preview_versions WHERE id = ?")
        .get(genVersionId) as { commit_sha: string | null } | undefined;
      genCommitSha = row?.commit_sha ?? null;
    }
    result.generate = {
      ok: genError === null,
      wallMs: generateWallMs,
      versionId: genVersionId,
      commitSha: genCommitSha,
      error: genError,
    };
    result.status = genError === null ? "completed" : "not_evaluated";
    if (genError !== null) {
      result.failureStage = "generate";
      result.error = genError;
    }

    const artifacts = collectGeneratedArtifacts({
      worktree,
      baselineSha: frozen.baselineCommit,
      commitSha: genCommitSha,
    });
    let signaturePath: string | null = null;
    let signatureCounts: Record<string, unknown> | null = null;
    if (artifacts.appSpec !== null && artifacts.appSpec !== undefined) {
      const signature = extractArchitectureSignature({
        appSpec: artifacts.appSpec,
        seed: artifacts.seed ?? null,
        meta: { researchId: "R-008", runId: args.runId, arm: args.arm, businessId: business.id },
        commitSha: genCommitSha,
        baselineSha: frozen.baselineCommit,
        routeFiles: Array.isArray(artifacts.routeFiles) ? artifacts.routeFiles : [],
        newRouteFiles: Array.isArray(artifacts.newRouteFiles) ? artifacts.newRouteFiles : [],
      });
      signaturePath = join(args.cellDir, "signature.json");
      writeJson(signaturePath, signature);
      signatureCounts = signature.counts;
    }
    const { appSpecRaw, seedRaw, ...artifactSummary } = artifacts as Record<string, unknown>;
    if (typeof appSpecRaw === "string") {
      writeFileSync(join(args.cellDir, "app-spec.json"), appSpecRaw, "utf8");
    }
    if (typeof seedRaw === "string") {
      writeFileSync(join(args.cellDir, "seed.json"), seedRaw, "utf8");
    }
    result.artifacts = { ...artifactSummary, signatureCounts };
    result.artifactFiles = {
      appSpec: typeof appSpecRaw === "string" ? join(args.cellDir, "app-spec.json") : null,
      seed: typeof seedRaw === "string" ? join(args.cellDir, "seed.json") : null,
      signature: signaturePath,
    };
    result.db = collectDbSnapshot(orgId);
    result.finishedAt = new Date().toISOString();
    result.wallMs = Date.now() - Date.parse(startedAt);
    writeJson(join(args.cellDir, "result.json"), result);
    return result;
  } catch (error) {
    return failAndWrite(error);
  }
}

function parseArm(value: string): R008Arm {
  const arm = value.trim().toUpperCase();
  if (arm !== "A" && arm !== "B" && arm !== "C") {
    throw new Error(`unknown R-008 arm ${JSON.stringify(value)}: want A, B, or C`);
  }
  return arm;
}

function runVerifyOnly(): void {
  const result = verifyFrozenR008();
  if (!result.ok || !result.frozen) {
    console.error(`[r008] frozen verification FAILED:\n- ${result.errors.join("\n- ")}`);
    process.exitCode = 1;
    return;
  }
  const frozen = result.frozen;
  console.log(
    JSON.stringify(
      {
        ok: true,
        manifestStatus: frozen.manifest.status,
        baselineCommit: frozen.baselineCommit,
        baselineInventorySha256: frozen.baselineInventorySha256,
        manifestSha256: frozen.manifestSha256,
        oracleVersionSha256: sha256FileHex(resolve(frozen.root, R008_ORACLE_VERSION_PATH)),
        oracleImplementationSha256: sha256FileHex(resolve(frozen.root, R008_ORACLE_IMPL_PATH)),
        referenceFreezeSha256: sha256FileHex(resolve(frozen.root, R008_REFERENCE_FREEZE_PATH)),
        businesses: frozen.businesses.businesses.map((b) => ({
          id: b.id,
          briefSha256: `sha256:${frozen.briefSha256ByBusiness[b.id]}`,
          dossierSha256: `sha256:${frozen.dossierSha256ByBusiness[b.id]}`,
        })),
      },
      null,
      2
    )
  );
}

function runOrchestrator(args: Record<string, string | true>): void {
  const frozen = frozenOrThrow();
  const model = resolveModelConfig(process.env);
  const runId = argStr(args, "--run-id") ?? new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const runRoot = resolve(argStr(args, "--root") ?? join(frozen.root, "docs", "experiments", "R-008", "runs", runId));
  const oracleLogPath = resolve(
    argStr(args, "--oracle-log") ??
      join(frozen.root, "docs", "experiments", "R-008", "oracle", `oracle-log-${runId}.jsonl`)
  );
  const armsArg = argStr(args, "--arms");
  const arms: R008Arm[] = armsArg
    ? armsArg.split(",").map(parseArm)
    : [...ARMS];
  const businessIds = frozen.businesses.businesses.map((b) => b.id);
  const filteredBusinesses = argStr(args, "--businesses")
    ? argStr(args, "--businesses")!.split(",").map((s) => s.trim()).filter(Boolean)
    : businessIds;
  for (const id of filteredBusinesses) findBusiness(frozen, id);

  if (existsSync(runRoot) && readdirSync(runRoot).length > 0) {
    throw new Error(
      `run root ${runRoot} already exists and is not empty; choose a new --run-id (no silent overwrite)`
    );
  }
  if (existsSync(oracleLogPath) && readFileSync(oracleLogPath).length > 0) {
    throw new Error(
      `oracle log ${oracleLogPath} already exists and is not empty; choose a new --run-id`
    );
  }
  mkdirSync(runRoot, { recursive: true });
  mkdirSync(dirname(oracleLogPath), { recursive: true });
  const tokenBudget = resolveTokenBudget();
  const runConfig = {
    researchId: "R-008",
    phase: "Phase 4",
    runId,
    harnessVersion: HARNESS_VERSION,
    model,
    modelConfig: Object.fromEntries(MODEL_ENV_KEYS.map((key) => [key, model])),
    implementation: { implementMode: "legacy", taskParallelism: "off" },
    tokenBudget,
    turnBudget: resolveTurnBudget(),
    arms,
    businesses: filteredBusinesses,
    frozen: {
      manifestSha256: frozen.manifestSha256,
      baselineCommit: frozen.baselineCommit,
      baselineInventorySha256: frozen.baselineInventorySha256,
      oracleVersionSha256: sha256FileHex(resolve(frozen.root, R008_ORACLE_VERSION_PATH)),
      oracleImplementationSha256: sha256FileHex(resolve(frozen.root, R008_ORACLE_IMPL_PATH)),
      referenceFreezeSha256: sha256FileHex(resolve(frozen.root, R008_REFERENCE_FREEZE_PATH)),
      briefSha256: Object.fromEntries(
        filteredBusinesses.map((id) => [id, `sha256:${frozen.briefSha256ByBusiness[id]}`])
      ),
      dossierSha256: Object.fromEntries(
        filteredBusinesses.map((id) => [id, `sha256:${frozen.dossierSha256ByBusiness[id]}`])
      ),
    },
    policyVersions: {
      contracts: R008_CONTRACTS_VERSION,
      classification: R008_CLASSIFICATION_VERSION,
      provenance: R008_PROVENANCE_VERSION,
    },
    policy: {
      armA: "static discovery from frozen brief + deterministic baseline; no oracle contact; final discovery output passed directly to implementation",
      armB: "dynamic discovery + oracle clarification, no architecture approval; final discovery output passed directly to implementation",
      armC: "same dynamic discovery as arm B + classification-gated approval and frozen approved-spec canonical digest",
      oracleLog: oracleLogPath,
      provenancePersistence:
        "Research provenance and recommendations are written to per-cell discovery.json. The harness does not attach blocking provenance rows to the implementation brief for arms A/B (nothing is auto-confirmed); arm C's approved spec is a research artifact and is not an R-005 authorization event.",
      servingLayer:
        "Arm-invariant deterministic fakes for per-org Postgres provisioning, preview-DB seed, candidate stage/promote/discard, screenshots, vision review, and candidate spec apply; plan/implement/gates/recordVersion and materialized app-spec/seed are real.",
      extraction:
        "Deterministic architecture signature (r008-signature-1, scripts/r008-harness/extract.ts) written per cell as signature.json from generated app-spec/app.json + seed.json + route files; no changed-file counts or visual output used as quality signals.",
      noFeedbackIterations: true,
    },
    startedAt: new Date().toISOString(),
  };
  writeJson(join(runRoot, "run-config.json"), runConfig);

  const self = resolve(process.argv[1] ?? join(frozen.root, "scripts", "research-r008.ts"));
  // Spawn via node + tsx cli.mjs: the extensionless .bin/tsx shim is not
  // executable by spawnSync on Windows (cells died at spawn, exit null).
  const tsxCli = join(frozen.root, "node_modules", "tsx", "dist", "cli.mjs");
  const cellTimeoutMs = Number(process.env.R008_CELL_TIMEOUT_MS ?? 2 * 60 * 60_000);
  const summary: Array<Record<string, unknown>> = [];
  console.log(
    `[r008] run ${runId} root=${runRoot} model=${model} arms=${arms.join(",")} businesses=${filteredBusinesses.join(",")} tokens=${tokenBudget}`
  );

  for (const arm of arms) {
    for (const businessId of filteredBusinesses) {
      const cellDir = join(runRoot, ARM_DIRS[arm], businessId);
      mkdirSync(cellDir, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        BUILDER_DB_PATH: join(cellDir, "builder.db"),
        BUILDER_DATA_DIR: join(cellDir, "data"),
        BUILDER_MIRROR_PATH: join(runRoot, "mirror.git"),
        BUILDER_IMPLEMENT_MODE: "legacy",
        BUILDER_TASK_PARALLEL: "off",
        BUILDER_TOKEN_BUDGET: String(tokenBudget),
        BUILDER_ENRICHMENT_BUDGET_TOKENS: String(tokenBudget),
        BUILDER_PLANNER_MODEL: model,
        BUILDER_AGENT_MODEL: model,
        BUILDER_REVIEW_MODEL: model,
        BUILDER_DISCOVERY_LLM: "1",
        BUILDER_SOURCE_REF: frozen.baseline.source?.sourceRef ?? "feat/builder-prereqs",
      };
      delete env.VITEST;
      delete env.BUILDER_CONTEXT_DEDUP_AB;
      const logPath = join(runRoot, `${ARM_DIRS[arm]}-${businessId}.log`);
      const logFd = openSync(logPath, "w");
      const started = Date.now();
      console.log(`[r008] starting ${ARM_DIRS[arm]}/${businessId} (log ${logPath})`);
      const spawnResult = spawnSync(
        process.execPath,
        [
          tsxCli,
          self,
          "--cell",
          arm,
          "--business",
          businessId,
          "--run-id",
          runId,
          "--cell-dir",
          cellDir,
          "--oracle-log",
          oracleLogPath,
        ],
        {
          cwd: frozen.root,
          env,
          stdio: ["ignore", logFd, logFd],
          timeout: cellTimeoutMs,
        }
      );
      closeSync(logFd);
      let result: Record<string, unknown> | null = null;
      const resultPath = join(cellDir, "result.json");
      if (existsSync(resultPath)) {
        try {
          result = JSON.parse(readFileSync(resultPath, "utf8")) as Record<string, unknown>;
        } catch {
          result = null;
        }
      }
      const entry = {
        arm,
        businessId,
        exitStatus: spawnResult.status,
        signal: spawnResult.signal ?? null,
        wallMs: Date.now() - started,
        spawnError: spawnResult.error ? String(spawnResult.error) : null,
        status: result?.status ?? "no_result",
        failureStage: result?.failureStage ?? null,
        error: typeof result?.error === "string" ? result.error.slice(0, 500) : null,
        resultPath,
        logPath,
      };
      summary.push(entry);
      writeJson(join(runRoot, "summary.json"), summary);
      console.log(
        `[r008] ${ARM_DIRS[arm]}/${businessId} status=${entry.status} exit=${entry.exitStatus ?? "null"} wall=${Math.round(entry.wallMs / 1000)}s`
      );
    }
  }
  console.log(`[r008] done; summary at ${join(runRoot, "summary.json")}`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args["--verify-only"] === true) {
    runVerifyOnly();
    return;
  }
  const cell = argStr(args, "--cell");
  if (cell) {
    const arm = parseArm(cell);
    const businessId = argStr(args, "--business");
    const cellDir = argStr(args, "--cell-dir");
    const runId = argStr(args, "--run-id");
    const oracleLogPath = argStr(args, "--oracle-log");
    if (!businessId || !cellDir || !runId || !oracleLogPath) {
      throw new Error(
        "cell mode requires --cell <arm> --business <id> --run-id <id> --cell-dir <dir> --oracle-log <path>"
      );
    }
    const model = resolveModelConfig(process.env);
    await runCell({
      arm,
      businessId,
      runId,
      cellDir: resolve(cellDir),
      oracleLogPath: resolve(oracleLogPath),
      model,
    });
    return;
  }
  runOrchestrator(args);
}

if (
  resolve(process.argv[1] ?? "").endsWith(join("scripts", "research-r008.ts")) ||
  process.argv[1]?.includes("research-r008")
) {
  main().catch((error) => {
    console.error("[r008] failed:", error);
    process.exitCode = 1;
  });
}
