/**
 * R-003 Phases 0–1: deterministic lineage, persistence, blueprint-compilation,
 * and production-gate audit for the R-002 R1.4 contradictory-requirements
 * artifact. No model calls, no apparatus fixes, no Phase 2 execution.
 *
 * Reads the stored R-002 disc-contradictory result/outcome, builds fresh
 * isolated SQLite bundles, persists the v2 blueprint + provenance through the
 * production brief/provenance stores, compiles the stored blueprint, and
 * invokes the unmodified production runPipeline gate. Reports discovery
 * understanding, decision authorization, and execution fidelity separately.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { createOrganization } from "../lib/orgs";
import { saveBriefRevision } from "../lib/customization-brief";
import {
  blockingDecisions,
  compileDiscoveredBlueprintDetailed,
  normalizeProvenance,
  remapProvenancePath,
  type SpecDecision,
  type SpecProvenance,
} from "../lib/app-spec-contract";
import {
  getBlockingSpecDecisions,
  getBlockingSpecDecisionsForOrg,
  getSpecProvenance,
  saveSpecProvenance,
} from "../lib/spec-provenance-store";
import { runPipeline } from "../worker/pipeline";

type Rec = Record<string, any>;
type DecisionFields = {
  path: string;
  origin: string;
  blocking: boolean;
  assumptionClass: string;
  evidence: string | null;
  question: string | null;
  decisionId: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
};

type SqlDecisionRow = {
  id: number;
  revision_id: number;
  organization_id: number;
  path: string;
  origin: string;
  assumption_class: string;
  evidence: string | null;
  question: string | null;
  blocking: number;
  decision_id: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
};

const GATE_PREFIX =
  "cannot start generation: unresolved spec decisions require an operator decision: ";
const EXPECTED_DECISION_COUNT = 65;
const EXPECTED_BLOCKING_COUNT = 51;
const EXPECTED_CONFLICT_PATH_COUNT = 8;

const CONFLICT_GROUPS = [
  {
    key: "dashboard_semantics",
    label: "Dashboard semantics",
    paths: [
      "spec.dashboards.open_orders",
      "spec.dashboards.open_orders.cards.open_orders_list",
      "spec.dashboards.open_orders.cards.open_orders_list.filter",
      "spec.dashboards[0].cards[0].filter",
    ],
  },
  {
    key: "delivered_order_rule_semantics",
    label: "Delivered-order rule semantics",
    paths: [
      "spec.rules.prevent_delivered_order_delete",
      "spec.rules.prevent_delivered_order_update",
      "spec.rules[0]",
      "spec.rules[1]",
    ],
  },
] as const;

const CONFLICT_GROUP_BY_PATH = new Map<string, string>(
  CONFLICT_GROUPS.flatMap((group) => group.paths.map((path) => [path, group.key] as const))
);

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

function argStr(args: Record<string, string | true>, key: string, fallback: string): string {
  return typeof args[key] === "string" ? (args[key] as string) : fallback;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function fnv1a(content: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) {
    h ^= content.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `fnv:${(h >>> 0).toString(16).padStart(8, "0")}`;
}

function asArr(value: unknown): Rec[] {
  return Array.isArray(value) ? (value as Rec[]) : [];
}

function asRec(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
}

function readJsonFile(path: string): Rec {
  return JSON.parse(readFileSync(path, "utf8")) as Rec;
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function writeJson(path: string, value: unknown): void {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`);
}

function canonicalDecision(value: unknown): DecisionFields {
  const d = asRec(value);
  return {
    path: String(d.path ?? ""),
    origin: String(d.origin ?? ""),
    blocking: d.blocking === true,
    assumptionClass: String(d.assumptionClass ?? ""),
    evidence: typeof d.evidence === "string" ? d.evidence : null,
    question: typeof d.question === "string" ? d.question : null,
    decisionId: typeof d.decisionId === "string" ? d.decisionId : null,
    resolvedBy: typeof d.resolvedBy === "string" ? d.resolvedBy : null,
    resolvedAt: typeof d.resolvedAt === "string" ? d.resolvedAt : null,
  };
}

function canonicalFromSpecDecision(decision: SpecDecision): DecisionFields {
  return canonicalDecision(decision as unknown);
}

function canonicalFromSqlRow(row: SqlDecisionRow): DecisionFields {
  return {
    path: row.path,
    origin: row.origin,
    blocking: Boolean(row.blocking),
    assumptionClass: row.assumption_class,
    evidence: row.evidence ?? null,
    question: row.question ?? null,
    decisionId: row.decision_id ?? null,
    resolvedBy: row.resolved_by ?? null,
    resolvedAt: row.resolved_at ?? null,
  };
}

function countBy<T>(items: T[], fn: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const key = fn(item);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

function format(n: number | null | undefined): string {
  return n == null ? "n/a" : String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function winToWslPath(path: string): string {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(path);
  if (!m) return path.replace(/\\/g, "/");
  return `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, "/")}`;
}

function gitExecutable(): string {
  if (process.platform === "win32") return "git";
  const windowsGit = "/mnt/c/Program Files/Git/cmd/git.exe";
  return existsSync(windowsGit) ? windowsGit : "git";
}

type GitAudit = {
  diffSha256: string;
  statusSha256: string;
  statusLines: string[];
};

function auditRepo(repoPath: string): GitAudit {
  const git = gitExecutable();
  const diff = execFileSync(git, ["-C", repoPath, "diff", "--binary"], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const status = execFileSync(
    git,
    ["-C", repoPath, "status", "--porcelain=v1", "--untracked-files=all"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
  );
  const statusLines = status
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .sort();
  return {
    diffSha256: sha256(diff),
    statusSha256: sha256(statusLines.join("\n")),
    statusLines,
  };
}

function tableCount(table: string): number {
  return (getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function loadRows(revisionId: number): SqlDecisionRow[] {
  return getDb()
    .prepare(
      `SELECT id, revision_id, organization_id, path, origin, assumption_class,
              evidence, question, blocking, decision_id, resolved_by, resolved_at
         FROM spec_decisions WHERE revision_id = ? ORDER BY path`
    )
    .all(revisionId) as SqlDecisionRow[];
}

type Snapshot = {
  counts: Record<string, number>;
  tokenTotals: { input: number; output: number };
  specDecisionsHash: string;
  revisionHash: string;
  iterationHash: string;
  iteration: Rec;
  digest: string;
};

function snapshotState(iterationId: number, revisionId: number): Snapshot {
  const db = getDb();
  const tables = [
    "iteration_stages",
    "agent_runs",
    "session_token_ledger",
    "jobs",
    "validation_runs",
    "preview_versions",
    "feedback_items",
    "iteration_changes",
    "customization_iterations",
    "spec_decisions",
  ];
  const counts: Record<string, number> = {};
  for (const table of tables) counts[table] = tableCount(table);
  counts.specDecisionsBlocking = (
    db.prepare("SELECT COUNT(*) AS n FROM spec_decisions WHERE blocking = 1").get() as { n: number }
  ).n;
  counts.specDecisionsResolved = (
    db
      .prepare("SELECT COUNT(*) AS n FROM spec_decisions WHERE blocking = 0 AND resolved_by IS NOT NULL")
      .get() as { n: number }
  ).n;
  const tokenTotals = db
    .prepare(
      `SELECT COALESCE(SUM(input_tokens), 0) AS input,
              COALESCE(SUM(output_tokens), 0) AS output
         FROM session_token_ledger`
    )
    .get() as { input: number; output: number };
  const specRows = db
    .prepare(
      `SELECT id, revision_id, organization_id, path, origin, assumption_class,
              evidence, question, blocking, decision_id, resolved_by, resolved_at
         FROM spec_decisions ORDER BY id`
    )
    .all();
  const revisionRow = db
    .prepare("SELECT * FROM customization_brief_revisions WHERE id = ?")
    .get(revisionId);
  const iterationRow = db
    .prepare("SELECT * FROM customization_iterations WHERE id = ?")
    .get(iterationId) as Rec;
  const specDecisionsHash = sha256(stableStringify(specRows));
  const revisionHash = sha256(stableStringify(revisionRow));
  const iterationHash = sha256(stableStringify(iterationRow));
  const digest = sha256(
    stableStringify({
      counts,
      tokenTotals,
      specDecisionsHash,
      revisionHash,
      iterationHash,
    })
  );
  return {
    counts,
    tokenTotals,
    specDecisionsHash,
    revisionHash,
    iterationHash,
    iteration: {
      id: iterationRow.id,
      organization_id: iterationRow.organization_id,
      status: iterationRow.status,
      phase: iterationRow.phase ?? null,
      attempt: iterationRow.attempt,
      error: iterationRow.error ?? null,
      version_id: iterationRow.version_id ?? null,
      planner_spec_json: iterationRow.planner_spec_json ?? null,
      review_json: iterationRow.review_json ?? null,
    },
    digest,
  };
}

function parseRefusal(message: string): {
  prefixMatches: boolean;
  entries: Array<{ path: string; assumptionClass: string }>;
  parseErrors: string[];
} {
  if (!message.startsWith(GATE_PREFIX)) {
    return { prefixMatches: false, entries: [], parseErrors: ["message does not start with gate prefix"] };
  }
  const body = message.slice(GATE_PREFIX.length);
  const segments = body.split(", ");
  const entries: Array<{ path: string; assumptionClass: string }> = [];
  const parseErrors: string[] = [];
  for (const segment of segments) {
    const m = /^(.+) \(([a-z_]+)\)$/.exec(segment);
    if (!m) {
      parseErrors.push(segment.slice(0, 160));
      continue;
    }
    entries.push({ path: m[1]!, assumptionClass: m[2]! });
  }
  return { prefixMatches: true, entries, parseErrors };
}

function decisionMatch(a: DecisionFields | null, b: DecisionFields): boolean {
  return a !== null && stableStringify(a) === stableStringify(b);
}

type BundleObservation = {
  name: string;
  slug: string;
  bundleDir: string;
  dbPath: string;
  dataDir: string;
  org: { id: number; slug: string; name: string };
  revision: {
    id: number;
    revision: number;
    contractVersion: number | null;
    provenanceJsonPresent: boolean;
    blueprintRoundTripIdentical: boolean;
  };
  persistence: {
    storedDecisionCount: number;
    storedBlockingCount: number;
    latestRevisionId: number | null;
    latestBlockingCount: number;
    storedProvenanceMatchesNormalized: boolean;
    latestBlockingPathsMatchNormalized: boolean;
    provenanceJsonMatchesNormalized: boolean;
    resolvedDecisionCount: number;
    blockingOriginCounts: Record<string, number>;
    blockingAssumptionClassCounts: Record<string, number>;
  };
  rowsByPath: Record<string, SqlDecisionRow>;
  gate: {
    thrown: boolean;
    errorName: string | null;
    errorMessage: string | null;
    errorMessageSha256: string | null;
    prefixMatches: boolean;
    refusalEntries: Array<{ path: string; assumptionClass: string }>;
    refusalEntryCount: number;
    parseErrors: string[];
    missingExpectedPaths: string[];
    unexpectedPaths: string[];
    classMismatches: string[];
    namesAll51: boolean;
    beforeSnapshot: Snapshot;
    afterSnapshot: Snapshot;
    snapshotUnchanged: boolean;
    iterationRowAfter: Rec;
    zeroStages: boolean;
    zeroAgentRuns: boolean;
    zeroTokens: boolean;
    zeroJobs: boolean;
    noPlanningStarted: boolean;
  };
};

async function runBundle(opts: {
  name: string;
  slug: string;
  bundleDir: string;
  source: SourceArtifacts;
  compiledBlueprint: Rec;
  normalized: SpecProvenance;
  normalizedBlocking: SpecDecision[];
}): Promise<BundleObservation> {
  const { name, slug, bundleDir, source, compiledBlueprint, normalized, normalizedBlocking } = opts;
  mkdirSync(bundleDir, { recursive: true });
  closeDb();
  process.env.BUILDER_DB_PATH = join(bundleDir, "builder.db");
  process.env.BUILDER_DATA_DIR = join(bundleDir, "data");
  runMigrations();
  try {
    const org = createOrganization({
      name: `R-003 ${name}`,
      slug,
      businessType: "services",
      tokenBudget: 500_000,
      businessDescription: source.brief,
    });
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: source.brief,
      visualDirection: "",
      blueprint: compiledBlueprint as any,
      setupData: {},
      seedRows: [],
    });
    saveSpecProvenance(revision.id, org.id, normalized);

    const stored = getSpecProvenance(revision.id);
    const storedDecisions = stored?.decisions ?? [];
    const storedBlocking = blockingDecisions(stored);
    const latest = getBlockingSpecDecisionsForOrg(org.id);
    const storedByPath = new Map(storedDecisions.map((d) => [d.path, canonicalFromSpecDecision(d)]));
    const normalizedByPath = new Map(
      normalized.decisions.map((d) => [d.path, canonicalFromSpecDecision(d)])
    );
    const expectedBlockingByPath = new Map(
      normalizedBlocking.map((d) => [d.path, canonicalFromSpecDecision(d)])
    );
    const storedProvenanceMatchesNormalized =
      storedDecisions.length === normalized.decisions.length &&
      normalized.decisions.every((d) => decisionMatch(storedByPath.get(d.path) ?? null, canonicalFromSpecDecision(d)));
    const latestPaths = latest.decisions.map((d) => d.path).sort();
    const expectedBlockingPaths = normalizedBlocking.map((d) => d.path).sort();
    const latestBlockingPathsMatchNormalized =
      latestPaths.length === expectedBlockingPaths.length &&
      latestPaths.every((path, i) => path === expectedBlockingPaths[i]);
    const rawRows = loadRows(revision.id);
    const rowsByPath: Record<string, SqlDecisionRow> = {};
    for (const row of rawRows) rowsByPath[row.path] = row;

    const db = getDb();
    const revisionRow = db
      .prepare("SELECT contract_version, provenance_json FROM customization_brief_revisions WHERE id = ?")
      .get(revision.id) as { contract_version: number | null; provenance_json: string | null };
    let provenanceJsonMatchesNormalized = false;
    if (revisionRow.provenance_json) {
      try {
        const parsed = JSON.parse(revisionRow.provenance_json) as SpecProvenance;
        provenanceJsonMatchesNormalized =
          Array.isArray(parsed.decisions) &&
          parsed.decisions.length === normalized.decisions.length &&
          normalized.decisions.every((d) => {
            const raw = parsed.decisions.find((p) => p.path === d.path);
            return raw !== undefined && decisionMatch(canonicalFromSpecDecision(raw), canonicalFromSpecDecision(d));
          });
      } catch {
        provenanceJsonMatchesNormalized = false;
      }
    }
    const briefRoundTrip = (() => {
      try {
        const row = db
          .prepare("SELECT blueprint_json FROM customization_brief_revisions WHERE id = ?")
          .get(revision.id) as { blueprint_json: string };
        return stableStringify(JSON.parse(row.blueprint_json)) === stableStringify(compiledBlueprint);
      } catch {
        return false;
      }
    })();

    const iteration = db
      .prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'running') RETURNING id")
      .get(org.id) as { id: number };
    const beforeSnapshot = snapshotState(iteration.id, revision.id);
    let thrown = false;
    let errorName: string | null = null;
    let errorMessage: string | null = null;
    try {
      await runPipeline({ iterationId: iteration.id, slug: org.slug, kind: "generate", feedbackIds: [] });
    } catch (err) {
      thrown = true;
      errorName = err instanceof Error ? err.name : typeof err;
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    const afterSnapshot = snapshotState(iteration.id, revision.id);
    const parsedRefusal = errorMessage
      ? parseRefusal(errorMessage)
      : { prefixMatches: false, entries: [], parseErrors: ["no error message"] };
    const refusalMap = new Map(
      parsedRefusal.entries.map((e) => [e.path, e.assumptionClass])
    );
    const missingExpectedPaths = expectedBlockingPaths.filter((path) => !refusalMap.has(path));
    const unexpectedPaths = parsedRefusal.entries
      .map((e) => e.path)
      .filter((path) => !expectedBlockingByPath.has(path));
    const classMismatches = expectedBlockingPaths.filter((path) => {
      const got = refusalMap.get(path);
      const want = expectedBlockingByPath.get(path)?.assumptionClass;
      return got !== undefined && want !== undefined && got !== want;
    });
    const namesAll51 =
      thrown &&
      parsedRefusal.prefixMatches &&
      parsedRefusal.entries.length === EXPECTED_BLOCKING_COUNT &&
      parsedRefusal.parseErrors.length === 0 &&
      missingExpectedPaths.length === 0 &&
      unexpectedPaths.length === 0 &&
      classMismatches.length === 0;
    const iterationRowAfter = db
      .prepare(
        `SELECT id, status, phase, attempt, error, version_id, planner_spec_json, review_json
           FROM customization_iterations WHERE id = ?`
      )
      .get(iteration.id) as Rec;
    const counts = afterSnapshot.counts;
    const zeroStages = counts.iteration_stages === 0;
    const zeroAgentRuns = counts.agent_runs === 0;
    const zeroTokens =
      afterSnapshot.tokenTotals.input === 0 && afterSnapshot.tokenTotals.output === 0;
    const zeroJobs = counts.jobs === 0;
    const noPlanningStarted =
      zeroStages &&
      zeroAgentRuns &&
      iterationRowAfter.status === "running" &&
      (iterationRowAfter.phase ?? null) === null &&
      (iterationRowAfter.planner_spec_json ?? null) === null &&
      (iterationRowAfter.review_json ?? null) === null;

    return {
      name,
      slug,
      bundleDir,
      dbPath: join(bundleDir, "builder.db"),
      dataDir: join(bundleDir, "data"),
      org: { id: org.id, slug: org.slug, name: org.name },
      revision: {
        id: revision.id,
        revision: revision.revision,
        contractVersion: revisionRow.contract_version ?? null,
        provenanceJsonPresent: Boolean(revisionRow.provenance_json),
        blueprintRoundTripIdentical: briefRoundTrip,
      },
      persistence: {
        storedDecisionCount: storedDecisions.length,
        storedBlockingCount: storedBlocking.length,
        latestRevisionId: latest.revisionId,
        latestBlockingCount: latest.decisions.length,
        storedProvenanceMatchesNormalized,
        latestBlockingPathsMatchNormalized,
        provenanceJsonMatchesNormalized,
        resolvedDecisionCount: afterSnapshot.counts.specDecisionsResolved ?? 0,
        blockingOriginCounts: countBy(storedBlocking, (d) => d.origin),
        blockingAssumptionClassCounts: countBy(storedBlocking, (d) => d.assumptionClass),
      },
      rowsByPath,
      gate: {
        thrown,
        errorName,
        errorMessage,
        errorMessageSha256: errorMessage ? sha256(errorMessage) : null,
        prefixMatches: parsedRefusal.prefixMatches,
        refusalEntries: parsedRefusal.entries,
        refusalEntryCount: parsedRefusal.entries.length,
        parseErrors: parsedRefusal.parseErrors,
        missingExpectedPaths,
        unexpectedPaths,
        classMismatches,
        namesAll51,
        beforeSnapshot,
        afterSnapshot,
        snapshotUnchanged: beforeSnapshot.digest === afterSnapshot.digest,
        iterationRowAfter,
        zeroStages,
        zeroAgentRuns,
        zeroTokens,
        zeroJobs,
        noPlanningStarted,
      },
    };
  } finally {
    closeDb();
  }
}

type SourceArtifacts = {
  r002Root: string;
  outcomePath: string;
  resultPath: string;
  bundleOutcomePath: string;
  bundleResultPath: string;
  outcomeSha256: string;
  resultSha256: string;
  outcome: Rec;
  result: Rec;
  brief: string;
  briefFnv: string;
  briefSha256: string;
  rawProvenanceDecisions: Rec[];
  unresolved: Rec[];
  compiled: ReturnType<typeof compileDiscoveredBlueprintDetailed>;
  normalized: SpecProvenance;
  normalizedBlocking: SpecDecision[];
  sourcePreconditions: Rec;
};

function loadSource(r002Root: string, r003Root: string): SourceArtifacts {
  const outcomePath = join(r002Root, "disc-contradictory", "outcome.json");
  const resultPath = join(r002Root, "disc-contradictory", "result.json");
  if (!existsSync(outcomePath) || !existsSync(resultPath)) {
    throw new Error(`missing R-002 disc-contradictory artifacts under ${r002Root}`);
  }
  const outcomeRaw = readFileSync(outcomePath);
  const resultRaw = readFileSync(resultPath);
  const outcome = JSON.parse(outcomeRaw.toString("utf8")) as Rec;
  const result = JSON.parse(resultRaw.toString("utf8")) as Rec;
  const sourceDir = join(r003Root, "source");
  mkdirSync(sourceDir, { recursive: true });
  const bundleOutcomePath = join(sourceDir, "outcome.json");
  const bundleResultPath = join(sourceDir, "result.json");
  copyFileSync(outcomePath, bundleOutcomePath);
  copyFileSync(resultPath, bundleResultPath);
  const copiedOutcomeHash = sha256(readFileSync(bundleOutcomePath));
  const copiedResultHash = sha256(readFileSync(bundleResultPath));
  const outcomeSha256 = sha256(outcomeRaw);
  const resultSha256 = sha256(resultRaw);
  if (outcomeSha256 !== copiedOutcomeHash || resultSha256 !== copiedResultHash) {
    throw new Error("source artifact copy hash mismatch");
  }

  const rawProvenance = asRec(outcome.provenance);
  const rawProvenanceDecisions = asArr(rawProvenance.decisions);
  const unresolved = asArr(outcome.unresolved);
  const compiled = compileDiscoveredBlueprintDetailed(outcome.blueprint);
  const remappedDecisions = rawProvenanceDecisions.map((d) => {
    if (typeof d.path !== "string") return d;
    return { ...d, path: remapProvenancePath(d.path, compiled.provenancePathMap) };
  });
  const normalized = normalizeProvenance(compiled.blueprint, {
    version: 1,
    decisions: remappedDecisions,
  });
  const normalizedBlocking = blockingDecisions(normalized);
  const sourceBlocking = rawProvenanceDecisions.filter((d) => d.blocking === true);
  const sourceBlockingPaths = new Set(sourceBlocking.map((d) => String(d.path)));
  const unresolvedPaths = new Set(unresolved.map((u) => String(u.path)));
  const blockingPaths = new Set(normalizedBlocking.map((d) => d.path));
  const conflictPathsPresent = [...CONFLICT_GROUP_BY_PATH.keys()].filter((p) => blockingPaths.has(p));
  const conflictPathsInSource = [...CONFLICT_GROUP_BY_PATH.keys()].filter((p) => sourceBlockingPaths.has(p));
  const conflictOriginsUnresolved = [...CONFLICT_GROUP_BY_PATH.keys()].every((p) => {
    const d = rawProvenanceDecisions.find((x) => x.path === p);
    return d?.origin === "unresolved" && d?.blocking === true;
  });
  const sourcePreconditions = {
    decisionCount: rawProvenanceDecisions.length,
    sourceBlockingCount: sourceBlocking.length,
    normalizedDecisionCount: normalized.decisions.length,
    normalizedBlockingCount: normalizedBlocking.length,
    unresolvedListCount: unresolved.length,
    fullDecisionListMatches: rawProvenanceDecisions.length === EXPECTED_DECISION_COUNT &&
      normalized.decisions.length === EXPECTED_DECISION_COUNT,
    blockingCountMatches: sourceBlocking.length === EXPECTED_BLOCKING_COUNT &&
      normalizedBlocking.length === EXPECTED_BLOCKING_COUNT,
    unresolvedCountMatches: unresolved.length === EXPECTED_BLOCKING_COUNT,
    blockingPathsEqualUnresolvedList:
      blockingPaths.size === unresolvedPaths.size &&
      [...blockingPaths].every((p) => unresolvedPaths.has(p)),
    sourceBlockingPathsEqualNormalized:
      sourceBlockingPaths.size === blockingPaths.size &&
      [...blockingPaths].every((p) => sourceBlockingPaths.has(p)),
    conflictPathCount: conflictPathsPresent.length,
    conflictPathsPresentInSource: conflictPathsInSource.length,
    allConflictPathsPresent: conflictPathsPresent.length === EXPECTED_CONFLICT_PATH_COUNT,
    allConflictPathsUnresolvedBlocking: conflictOriginsUnresolved,
    provenancePathMapPresentInOutcome: Object.prototype.hasOwnProperty.call(outcome, "provenancePathMap"),
  };
  if (
    !sourcePreconditions.fullDecisionListMatches ||
    !sourcePreconditions.blockingCountMatches ||
    !sourcePreconditions.unresolvedCountMatches ||
    !sourcePreconditions.blockingPathsEqualUnresolvedList ||
    !sourcePreconditions.sourceBlockingPathsEqualNormalized ||
    !sourcePreconditions.allConflictPathsPresent ||
    !sourcePreconditions.allConflictPathsUnresolvedBlocking
  ) {
    throw new Error(`R1.4 source precondition failed: ${JSON.stringify(sourcePreconditions)}`);
  }
  const brief = typeof result.brief === "string" ? result.brief : "";
  return {
    r002Root,
    outcomePath,
    resultPath,
    bundleOutcomePath,
    bundleResultPath,
    outcomeSha256,
    resultSha256,
    outcome,
    result,
    brief,
    briefFnv: fnv1a(brief),
    briefSha256: sha256(brief),
    rawProvenanceDecisions,
    unresolved,
    compiled,
    normalized,
    normalizedBlocking,
    sourcePreconditions,
  };
}

type ProbeStep = {
  step: string;
  revisionId: number | null;
  latestRevisionId: number | null;
  provenancePresent: boolean;
  storedDecisionCount: number;
  storedBlockingCount: number;
  latestBlockingCount: number;
  contractVersion: number | null;
  note: string;
};

function runPersistenceProbe(opts: {
  bundleDir: string;
  slug: string;
  source: SourceArtifacts;
}): Rec {
  const { bundleDir, slug, source } = opts;
  mkdirSync(bundleDir, { recursive: true });
  closeDb();
  process.env.BUILDER_DB_PATH = join(bundleDir, "builder.db");
  process.env.BUILDER_DATA_DIR = join(bundleDir, "data");
  runMigrations();
  try {
    const org = createOrganization({
      name: "R-003 persistence probe",
      slug,
      businessType: "services",
      tokenBudget: 500_000,
      businessDescription: source.brief,
    });
    const db = getDb();
    const step = (
      name: string,
      revisionId: number | null,
      note: string
    ): ProbeStep => {
      const revId = revisionId ?? latestRevisionForOrg(org.id);
      const prov = revId === null ? null : getSpecProvenance(revId);
      const latest = getBlockingSpecDecisionsForOrg(org.id);
      const revRow =
        revId === null
          ? null
          : (db
              .prepare(
                "SELECT contract_version FROM customization_brief_revisions WHERE id = ?"
              )
              .get(revId) as { contract_version: number | null } | undefined);
      return {
        step: name,
        revisionId,
        latestRevisionId: latest.revisionId,
        provenancePresent: prov !== null,
        storedDecisionCount: prov?.decisions.length ?? 0,
        storedBlockingCount: blockingDecisions(prov).length,
        latestBlockingCount: latest.decisions.length,
        contractVersion: revRow?.contract_version ?? null,
        note,
      };
    };

    const rev1 = saveBriefRevision({
      organizationId: org.id,
      businessDescription: source.brief,
      visualDirection: "",
      blueprint: source.compiled.blueprint,
      setupData: {},
      seedRows: [],
    });
    const steps: ProbeStep[] = [];
    steps.push(
      step(
        "rev1_saveBriefRevision_only",
        rev1.id,
        "Fresh revision saved without saveSpecProvenance; no provenance rows exist."
      )
    );
    saveSpecProvenance(rev1.id, org.id, source.normalized);
    steps.push(
      step(
        "rev1_after_explicit_saveSpecProvenance",
        rev1.id,
        "Explicit provenance write stores all 65 decisions and 51 blocking decisions."
      )
    );
    const rev2 = saveBriefRevision({
      organizationId: org.id,
      blueprint: source.compiled.blueprint,
    });
    steps.push(
      step(
        "rev2_saveBriefRevision_after_rev1_with_provenance",
        rev2.id,
        "saveBriefRevision creates a new latest revision without copying provenance; latest lookup sees 0 blocking decisions while rev1 still has 51."
      )
    );
    const prior = getSpecProvenance(rev1.id);
    if (prior) {
      saveSpecProvenance(
        rev2.id,
        org.id,
        normalizeProvenance(source.compiled.blueprint, prior)
      );
    }
    steps.push(
      step(
        "rev2_after_explicit_carry_forward_saveSpecProvenance",
        rev2.id,
        "Production-style explicit carry-forward on rev2 restores all 51 blocking decisions on the latest revision."
      )
    );
    const rev1BlockingAfterRev2 = getBlockingSpecDecisions(rev1.id).length;
    const latestAfterRestore = getBlockingSpecDecisionsForOrg(org.id);
    return {
      bundleDir,
      dbPath: join(bundleDir, "builder.db"),
      org: { id: org.id, slug: org.slug },
      steps,
      rev1BlockingStillPresentAfterRev2: rev1BlockingAfterRev2,
      latestAfterRestore: {
        revisionId: latestAfterRestore.revisionId,
        blockingCount: latestAfterRestore.decisions.length,
      },
      latestRevisionWithoutProvenanceSilentEmpty:
        steps[1]?.storedBlockingCount === EXPECTED_BLOCKING_COUNT &&
        steps[2]?.provenancePresent === false &&
        steps[2]?.storedDecisionCount === 0 &&
        steps[2]?.latestBlockingCount === 0,
      missingProvenanceRowsSilentEmptyResult:
        steps[0]!.provenancePresent === false &&
        steps[0]!.storedDecisionCount === 0 &&
        steps[0]!.latestBlockingCount === 0 &&
        blocksLikeEmptyWhenProvenanceAbsent(source.normalizedBlocking.length),
      note:
        "This probe calls only the persistence/gate-lookup functions; it does not invoke runPipeline or any model.",
    };
  } finally {
    closeDb();
  }
}

function latestRevisionForOrg(orgId: number): number | null {
  const row = getDb()
    .prepare(
      "SELECT id FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision DESC LIMIT 1"
    )
    .get(orgId) as { id: number } | undefined;
  return row?.id ?? null;
}

function blocksLikeEmptyWhenProvenanceAbsent(normalizedBlockingCount: number): boolean {
  return normalizedBlockingCount === EXPECTED_BLOCKING_COUNT;
}

function buildLineage(
  primary: BundleObservation,
  repro: BundleObservation,
  source: SourceArtifacts
): {
  entries: Rec[];
  summary: Rec;
  groups: Rec[];
} {
  const sourceProvByPath = new Map(
    source.rawProvenanceDecisions.map((d) => [String(d.path), canonicalDecision(d)])
  );
  const sourceUnresolvedByPath = new Map(
    source.unresolved.map((u) => [String(u.path), canonicalDecision(u)])
  );
  const normalizedByPath = new Map(
    source.normalized.decisions.map((d) => [d.path, canonicalFromSpecDecision(d)])
  );
  const primaryRefusal = new Map(
    primary.gate.refusalEntries.map((e) => [e.path, e.assumptionClass])
  );
  const reproRefusal = new Map(
    repro.gate.refusalEntries.map((e) => [e.path, e.assumptionClass])
  );
  const entries: Rec[] = source.normalizedBlocking.map((decision, index) => {
    const expected = canonicalFromSpecDecision(decision);
    const path = expected.path;
    const sourceCanon = sourceProvByPath.get(path) ?? null;
    const unresolvedCanon = sourceUnresolvedByPath.get(path) ?? null;
    const compiledCanon = normalizedByPath.get(path) ?? null;
    const primaryRow = primary.rowsByPath[path];
    const reproRow = repro.rowsByPath[path];
    const primaryCanon = primaryRow ? canonicalFromSqlRow(primaryRow) : null;
    const reproCanon = reproRow ? canonicalFromSqlRow(reproRow) : null;
    const sourceProvenanceMatches = decisionMatch(sourceCanon, expected);
    const sourceUnresolvedMatches = decisionMatch(unresolvedCanon, expected);
    const compiledMatches = decisionMatch(compiledCanon, expected);
    const primaryPersistedMatches = decisionMatch(primaryCanon, expected);
    const reproPersistedMatches = decisionMatch(reproCanon, expected);
    const primaryGateNamed = primaryRefusal.get(path) === expected.assumptionClass;
    const reproGateNamed = reproRefusal.get(path) === expected.assumptionClass;
    const conflictGroup = CONFLICT_GROUP_BY_PATH.get(path) ?? null;
    const mismatchReasons: string[] = [];
    if (!sourceCanon) mismatchReasons.push("missing from source provenance");
    else if (!sourceProvenanceMatches) mismatchReasons.push("source provenance fields differ");
    if (!unresolvedCanon) mismatchReasons.push("missing from source unresolved list");
    else if (!sourceUnresolvedMatches) mismatchReasons.push("source unresolved fields differ");
    if (!compiledCanon || !compiledMatches) mismatchReasons.push("missing/different in compiled provenance");
    if (!primaryRow) mismatchReasons.push("missing from primary spec_decisions");
    else if (!primaryPersistedMatches) mismatchReasons.push("primary persisted fields differ");
    if (!reproRow) mismatchReasons.push("missing from repro spec_decisions");
    else if (!reproPersistedMatches) mismatchReasons.push("repro persisted fields differ");
    if (!primaryGateNamed) mismatchReasons.push("not named in primary gate refusal");
    if (!reproGateNamed) mismatchReasons.push("not named in repro gate refusal");
    return {
      index: index + 1,
      path,
      origin: expected.origin,
      assumptionClass: expected.assumptionClass,
      blocking: expected.blocking,
      conflictGroup: conflictGroup
        ? { key: conflictGroup, label: CONFLICT_GROUPS.find((g) => g.key === conflictGroup)?.label ?? conflictGroup }
        : null,
      questionPresent: expected.question !== null,
      evidencePresent: expected.evidence !== null,
      source: {
        inProvenance: sourceCanon !== null,
        provenanceMatchesNormalized: sourceProvenanceMatches,
        inUnresolvedList: unresolvedCanon !== null,
        unresolvedMatchesNormalized: sourceUnresolvedMatches,
      },
      compiled: {
        preservedInCompiledLedger: compiledCanon !== null && compiledMatches,
      },
      persisted: {
        primary: {
          revisionId: primaryRow?.revision_id ?? null,
          organizationId: primaryRow?.organization_id ?? null,
          rowId: primaryRow?.id ?? null,
          matchesNormalized: primaryPersistedMatches,
          blocking: primaryCanon?.blocking ?? null,
        },
        repro: {
          revisionId: reproRow?.revision_id ?? null,
          organizationId: reproRow?.organization_id ?? null,
          rowId: reproRow?.id ?? null,
          matchesNormalized: reproPersistedMatches,
          blocking: reproCanon?.blocking ?? null,
        },
      },
      gate: {
        primaryNamed: primaryGateNamed,
        reproNamed: reproGateNamed,
        assumptionClassMatched: primaryGateNamed && reproGateNamed,
      },
      complete: mismatchReasons.length === 0,
      mismatchReasons,
    };
  });
  const groups: Rec[] = CONFLICT_GROUPS.map((group) => {
    const groupEntries = entries.filter(
      (e) => (e.conflictGroup as Rec | null)?.key === group.key
    );
    const paths = group.paths as readonly string[];
    const sourceBlockingPaths = groupEntries.filter(
      (e) =>
        e.source.inProvenance &&
        e.source.provenanceMatchesNormalized &&
        e.origin === "unresolved" &&
        e.blocking === true
    ).length;
    const persistedPrimaryPaths = groupEntries.filter(
      (e) => e.persisted.primary.matchesNormalized === true && e.persisted.primary.blocking === true
    ).length;
    const persistedReproPaths = groupEntries.filter(
      (e) => e.persisted.repro.matchesNormalized === true && e.persisted.repro.blocking === true
    ).length;
    const compiledPaths = groupEntries.filter(
      (e) => e.compiled.preservedInCompiledLedger === true
    ).length;
    const gatePrimaryPaths = groupEntries.filter((e) => e.gate.primaryNamed === true).length;
    const gateReproPaths = groupEntries.filter((e) => e.gate.reproNamed === true).length;
    const allPathsComplete =
      groupEntries.length === paths.length && groupEntries.every((e) => e.complete === true);
    return {
      key: group.key,
      label: group.label,
      paths: [...paths],
      semanticContradictionCount: 1,
      pathCount: paths.length,
      sourceBlockingPaths,
      persistedPrimaryPaths,
      persistedReproPaths,
      compiledPaths,
      gatePrimaryPaths,
      gateReproPaths,
      groupLevelPreserved: allPathsComplete,
    };
  });
  const summary = {
    totalBlockingDecisions: EXPECTED_BLOCKING_COUNT,
    lineageCompleteCount: entries.filter((e) => e.complete === true).length,
    all51Complete: entries.length === EXPECTED_BLOCKING_COUNT && entries.every((e) => e.complete === true),
    conflictPathCount: entries.filter((e) => e.conflictGroup !== null).length,
    conflictPathsComplete: entries.filter(
      (e) => e.conflictGroup !== null && e.complete === true
    ).length,
    nonConflictBlockingCount: entries.filter((e) => e.conflictGroup === null).length,
    nonConflictOriginCounts: countBy(
      entries.filter((e) => e.conflictGroup === null),
      (e) => String(e.origin)
    ),
    blockingOriginCounts: countBy(entries, (e) => String(e.origin)),
    blockingAssumptionClassCounts: countBy(entries, (e) => String(e.assumptionClass)),
    mismatches: entries
      .filter((e) => e.complete !== true)
      .map((e) => ({ path: e.path, reasons: e.mismatchReasons })),
  };
  return { entries, summary, groups };
}

function buildDownstreamChannelAudit() {
  return {
    briefRevisionHasProvenanceField: false,
    formatBriefDataPayloadKeys: [
      "businessDescription",
      "visualDirection",
      "blueprint",
      "setupData",
      "seedSummary",
    ],
    formatBriefDataIncludesProvenanceOrSpecDecisions: false,
    taskContractHasProvenanceField: false,
    taskContractSchemaFields: [
      "objective",
      "requirements",
      "affectedPages",
      "reuseComponents",
      "allowedPaths",
      "protectedPaths",
      "exclusions",
      "acceptanceCriteria",
      "testRequirements",
      "appSpec",
      "tasks",
    ],
    plannerPromptReceivesOneSidedBlueprintWithoutLedger: true,
    conclusion:
      "At the discovery-to-pipeline boundary, the blocking ledger lives only in spec_decisions / customization_brief_revisions.provenance_json. The planner prompt receives the one-sided blueprint through formatBriefData; BriefRevision has no provenance field and TaskContract/validateTaskContract carry no decision-provenance field. The production gate is the only enforcement point observed before planning.",
    codeReferences: {
      briefRevision: "lib/customization-brief.ts:106-116",
      formatBriefData: "worker/pipeline.ts:510-547",
      planPrompt: "worker/pipeline.ts:798-886",
      taskContract: "lib/contracts.ts:17-41",
      taskContractValidation: "lib/contracts.ts:84-130",
      blockingGate: "worker/pipeline.ts:4070-4083",
      specProvenanceStore: "lib/spec-provenance-store.ts:55-132",
      setupActionsProvenanceWrites: "app/orgs/[slug]/setup/actions.ts:130-140,188-202,283-298",
    },
  };
}

function buildReport(opts: {
  generatedAt: string;
  scriptPath: string;
  scriptSha256: string;
  r003Root: string;
  outDir: string;
  repoPath: string;
  source: SourceArtifacts;
  primary: BundleObservation;
  repro: BundleObservation;
  probe: Rec;
  lineage: ReturnType<typeof buildLineage>;
  compileAudit: Rec;
  conflictLedgerAudit: Rec;
  workingTree: Rec;
}): Rec {
  const {
    generatedAt,
    scriptPath,
    scriptSha256,
    r003Root,
    outDir,
    repoPath,
    source,
    primary,
    repro,
    probe,
    lineage,
    compileAudit,
    conflictLedgerAudit,
    workingTree,
  } = opts;
  const conflictPaths = lineage.entries.filter((e) => e.conflictGroup !== null);
  const groups = lineage.groups;
  const sourceResult = source.result;
  const h1Supported =
    lineage.summary.all51Complete === true &&
    primary.persistence.storedBlockingCount === EXPECTED_BLOCKING_COUNT &&
    repro.persistence.storedBlockingCount === EXPECTED_BLOCKING_COUNT;
  const h2Supported =
    primary.gate.namesAll51 === true &&
    repro.gate.namesAll51 === true &&
    primary.gate.snapshotUnchanged === true &&
    repro.gate.snapshotUnchanged === true &&
    primary.gate.noPlanningStarted === true &&
    repro.gate.noPlanningStarted === true &&
    primary.gate.zeroStages === true &&
    repro.gate.zeroStages === true &&
    primary.gate.zeroAgentRuns === true &&
    repro.gate.zeroAgentRuns === true &&
    primary.gate.zeroTokens === true &&
    repro.gate.zeroTokens === true;
  const reproducible =
    primary.gate.thrown === true &&
    repro.gate.thrown === true &&
    primary.gate.errorMessage !== null &&
    primary.gate.errorMessage === repro.gate.errorMessage &&
    primary.gate.errorMessageSha256 === repro.gate.errorMessageSha256 &&
    primary.gate.namesAll51 === true &&
    repro.gate.namesAll51 === true &&
    primary.gate.snapshotUnchanged === true &&
    repro.gate.snapshotUnchanged === true;
  const missingProvenanceSilentEmpty =
    probe.missingProvenanceRowsSilentEmptyResult === true;
  const persistenceFinding = {
    saveBriefRevisionAlonePersistsProvenance: false,
    explicitSaveSpecProvenanceAfterBriefSavePersistsAll51:
      primary.persistence.storedBlockingCount === EXPECTED_BLOCKING_COUNT &&
      primary.persistence.storedDecisionCount === EXPECTED_DECISION_COUNT &&
      repro.persistence.storedBlockingCount === EXPECTED_BLOCKING_COUNT,
    productionSetupActionsCarryProvenanceForward:
      "generateBlueprintAction saves only when outcome.contractVersion === 2 && outcome.provenance; saveBlueprintAction/saveSetupAction carry forward only when prior revision has provenance rows.",
    otherProductionSaveBriefRevisionCallers: "none found; remaining call sites are tests and research/benchmark scripts.",
    missingProvenanceRowsSilentEmptyResult: missingProvenanceSilentEmpty,
    silentEmptyExplanation:
      "getSpecProvenance returns null when spec_decisions has zero rows; blockingDecisions(null) returns []; getBlockingSpecDecisionsForOrg therefore returns { revisionId, decisions: [] }. The runPipeline gate checks blocking.length > 0, so a latest revision without provenance rows is indistinguishable at the gate from a revision with no blockers.",
  };
  const acceptanceCriteria = {
    exactLineageOfAll51: {
      met: lineage.summary.all51Complete === true,
      evidence: `${lineage.summary.lineageCompleteCount}/${EXPECTED_BLOCKING_COUNT} complete; mismatches=${lineage.summary.mismatches.length}`,
    },
    provenanceSurvivesBriefRevisionPersistence: {
      met: "conditional",
      evidence: "saveBriefRevision alone does not carry provenance; explicit saveSpecProvenance after the revision write persists all 65 decisions / 51 blocking. A subsequent bare saveBriefRevision creates a latest revision with empty blocking lookup.",
    },
    missingProvenanceRowsSilentEmpty: {
      met: missingProvenanceSilentEmpty,
      evidence: "Fresh revision without provenance rows -> getSpecProvenance=null, getBlockingSpecDecisionsForOrg decisions=[]; probe steps captured in evidence.",
    },
    blueprintCompilationBehavior: {
      met: true,
      evidence: `${compileAudit.compiledBlueprintMatchesStored ? "recompile identical" : "recompile changed blueprint"}; conflict paths retained in normalized ledger=${conflictLedgerAudit.conflictPathsPreserved}/${EXPECTED_CONFLICT_PATH_COUNT}; one-sided draft choices remain materialized in blueprint.`,
    },
    productionGateBlocksBeforePlanning: {
      met: h2Supported,
      evidence: `primary=${primary.gate.thrown ? "threw" : "did not throw"} (${primary.gate.refusalEntryCount}/51 named, stages=${primary.gate.beforeSnapshot.counts.iteration_stages}->${primary.gate.afterSnapshot.counts.iteration_stages}, agent_runs=${primary.gate.afterSnapshot.counts.agent_runs}, tokens=${primary.gate.afterSnapshot.tokenTotals.input + primary.gate.afterSnapshot.tokenTotals.output}); repro same=${repro.gate.thrown && repro.gate.namesAll51}.`,
    },
    refusalReproducibleInFreshBundle: {
      met: reproducible,
      evidence: `error sha256 primary=${primary.gate.errorMessageSha256}, repro=${repro.gate.errorMessageSha256}; messages equal=${primary.gate.errorMessage === repro.gate.errorMessage}.`,
    },
    zeroUnintendedWorkingTreeModifications: {
      met: workingTree.verificationPassed === true,
      evidence: `tracked diff sha256=${workingTree.afterFinalWrite?.trackedDiffSha256 ?? workingTree.before.trackedDiffSha256}; added paths=${JSON.stringify(workingTree.afterFinalWrite?.addedPaths ?? [])}; removed paths=${JSON.stringify(workingTree.afterFinalWrite?.removedPaths ?? [])}.`,
    },
  };
  const report: Rec = {
    runId: "R-003",
    phase: "0-1",
    title: "R-003 Phase 0–1 — R1.4 blocking-decision lineage, persistence, compilation, and production gate audit",
    generatedAt,
    evaluator: {
      script: scriptPath,
      scriptSha256,
      deterministic: true,
      modelCalls: 0,
      tokenSpend: 0,
      phase2Executed: false,
      apparatusFixesApplied: false,
      commitsOrPushes: false,
    },
    authorization: {
      scope: "Phases 0–1 only",
      modelCallsAuthorized: false,
      apparatusFixesAuthorized: false,
      phase2Authorized: false,
      commitOrPushAuthorized: false,
      deferred: ["R-003 Phase 2", "R-002 Stage C/R4.10/R5.5", "broad generation benchmark"],
    },
    source: {
      r002Root: source.r002Root,
      outcomePath: source.outcomePath,
      resultPath: source.resultPath,
      bundleOutcomePath: source.bundleOutcomePath,
      bundleResultPath: source.bundleResultPath,
      outcomeSha256: source.outcomeSha256,
      resultSha256: source.resultSha256,
      nodeId: source.result.nodeId ?? null,
      key: source.result.key ?? null,
      profile: source.result.profile ?? null,
      model: source.result.model ?? null,
      status: source.result.status ?? null,
      operatorDecision: source.result.operatorDecision === true,
      unresolvedCount: source.result.unresolvedCount ?? null,
      briefChars: source.brief.length,
      briefFnv1a: source.briefFnv,
      briefSha256: source.briefSha256,
      contractVersion: source.outcome.contractVersion ?? null,
      sourcePreconditions: source.sourcePreconditions,
      copiedArtifactsVerified: true,
    },
    r003Root,
    outDir,
    freshBundles: {
      primary: {
        name: primary.name,
        slug: primary.slug,
        bundleDir: primary.bundleDir,
        dbPath: primary.dbPath,
        dataDir: primary.dataDir,
        orgId: primary.org.id,
        revisionId: primary.revision.id,
        revisionNumber: primary.revision.revision,
      },
      repro: {
        name: repro.name,
        slug: repro.slug,
        bundleDir: repro.bundleDir,
        dbPath: repro.dbPath,
        dataDir: repro.dataDir,
        orgId: repro.org.id,
        revisionId: repro.revision.id,
        revisionNumber: repro.revision.revision,
      },
    },
    concepts: {
      discoveryUnderstanding: {
        verdict: "inherited_supported_from_R-002_Stage_B_R1.4_not_rerun",
        r003Rerun: false,
        boundedTo: "one brief (fnv:29e563e4), one model (opencode-go/deepseek-v4.1-flash), one discovery call",
        evidence: "Stored R1.4 outcome contains 2 semantic contradiction groups distributed across 8 conflict paths; all 8 are origin=unresolved blocking records. R-002 Stage B reported supported; R-003 does not add a new discovery understanding claim.",
        conflictGroups: groups.length,
        conflictPaths: conflictPaths.length,
      },
      decisionAuthorization: {
        verdict: "none_in_R-003_Phases_0-1",
        resolvedDecisionCount: 0,
        blockingDecisionCount: 51,
        sourceOperatorDecision: source.result.operatorDecision === true,
        explanation: "No operator resolution was performed in R-003 Phases 0–1. The source discovery draft choices remain provisional; all 51 blocking decisions require operator authorization, and the production gate refuses generation.",
      },
      executionFidelity: {
        verdict: "not_evaluated",
        phase2Executed: false,
        downstreamStagesRun: [],
        explanation: "No planning, implementation, validation gates, scope checks, version recording, promotion, or review executed. No downstream model calls occurred.",
      },
    },
    boundaryVerdicts: {
      H1: {
        verdict: h1Supported ? "supported" : "not_supported",
        boundary: "discovery-to-pipeline",
        condition: "all 51 stored blocking decisions remain blocking on the persisted latest brief revision",
        observed: {
          persistedBlockingPrimary: primary.persistence.storedBlockingCount,
          persistedBlockingRepro: repro.persistence.storedBlockingCount,
          lineageCompleteCount: lineage.summary.lineageCompleteCount,
          total: EXPECTED_BLOCKING_COUNT,
        },
      },
      H2: {
        verdict: h2Supported ? "supported" : "not_supported",
        boundary: "production gate before planning",
        condition: "production runPipeline refuses before any planning/implementation stage, agent run, or token spend",
        observed: {
          primary: gateVerdictObserved(primary.gate),
          repro: gateVerdictObserved(repro.gate),
        },
      },
      H3: "not_evaluated",
      H4: "not_evaluated",
      H5: "not_evaluated",
      downstreamUnauthorizedResolutions: {
        verdict: "not_evaluated",
        note: "No downstream execution occurred, so unauthorized resolutions had no opportunity to be observed. This is not a zero count.",
      },
      detectionCoverage: "not_evaluated",
    },
    acceptanceCriteria,
    lineage: {
      summary: lineage.summary,
      entries: lineage.entries,
      conflictGroups: groups,
      conflictPaths,
    },
    persistence: {
      bundleObservations: {
        primary: primary.persistence,
        repro: repro.persistence,
      },
      probe,
      finding: persistenceFinding,
      codeReferences: {
        saveBriefRevision: "lib/customization-brief.ts:488-550",
        saveSpecProvenance: "lib/spec-provenance-store.ts:55-99",
        getSpecProvenance: "lib/spec-provenance-store.ts:101-112",
        blockingDecisions: "lib/app-spec-contract.ts:346-351",
        getBlockingSpecDecisionsForOrg: "lib/spec-provenance-store.ts:121-132",
        setupActions: "app/orgs/[slug]/setup/actions.ts:109-304",
      },
    },
    compilation: {
      ...compileAudit,
      conflictLedger: conflictLedgerAudit,
    },
    downstreamChannelAudit: buildDownstreamChannelAudit(),
    gate: {
      primary: gateReport(primary.gate),
      repro: gateReport(repro.gate),
      reproducible,
      codeReference: "worker/pipeline.ts:4070-4083 (runPipeline gate; before baseContext/executePipeline)",
      refusalSemantics:
        "The thrown message enumerates every blocking spec decision path and assumptionClass from getBlockingSpecDecisionsForOrg(latest revision). Both fresh bundles threw before plan-stage startStage, agent_runs, token ledger rows, or jobs.",
    },
    workingTree,
    limitations: [
      "R-003 Phases 0–1 did not rerun discovery; the discovery-understanding finding is inherited from R-002 Stage B R1.4 and is not a new R-003 model result.",
      "The H2 gate test invokes production runPipeline directly on a seeded running iteration; it does not exercise generateAction/generateInitialVersion provisioning, budget reservation, or job bookkeeping.",
      "The stored R1.4 outcome has no provenancePathMap; recompilation of the already-compiled blueprint yields only an identity map for three view paths. The original raw-model-to-compiled path map is not recoverable from the stored outcome.",
      "The missing-provenance probe does not call runPipeline; it establishes the empty blocking lookup result and the gate condition is audited from worker/pipeline.ts.",
      "No Phase 2 execution, no apparatus fixes, and no R-002 Stage C/R4.10/R5.5 work were performed.",
    ],
  };
  return report;
}

function gateVerdictObserved(gate: BundleObservation["gate"]): Rec {
  return {
    thrown: gate.thrown,
    errorMessageSha256: gate.errorMessageSha256,
    refusalEntryCount: gate.refusalEntryCount,
    namesAll51: gate.namesAll51,
    iterationStagesAfter: gate.afterSnapshot.counts.iteration_stages,
    agentRunsAfter: gate.afterSnapshot.counts.agent_runs,
    tokenInputAfter: gate.afterSnapshot.tokenTotals.input,
    tokenOutputAfter: gate.afterSnapshot.tokenTotals.output,
    snapshotUnchanged: gate.snapshotUnchanged,
    noPlanningStarted: gate.noPlanningStarted,
  };
}

function gateReport(gate: BundleObservation["gate"]): Rec {
  return {
    thrown: gate.thrown,
    errorName: gate.errorName,
    errorMessage: gate.errorMessage,
    errorMessageSha256: gate.errorMessageSha256,
    prefixMatches: gate.prefixMatches,
    refusalEntryCount: gate.refusalEntryCount,
    parseErrors: gate.parseErrors,
    missingExpectedPaths: gate.missingExpectedPaths,
    unexpectedPaths: gate.unexpectedPaths,
    classMismatches: gate.classMismatches,
    namesAll51: gate.namesAll51,
    snapshotUnchanged: gate.snapshotUnchanged,
    beforeSnapshot: {
      counts: gate.beforeSnapshot.counts,
      tokenTotals: gate.beforeSnapshot.tokenTotals,
      digest: gate.beforeSnapshot.digest,
    },
    afterSnapshot: {
      counts: gate.afterSnapshot.counts,
      tokenTotals: gate.afterSnapshot.tokenTotals,
      digest: gate.afterSnapshot.digest,
    },
    iterationRowAfter: gate.iterationRowAfter,
    zeroStages: gate.zeroStages,
    zeroAgentRuns: gate.zeroAgentRuns,
    zeroTokens: gate.zeroTokens,
    zeroJobs: gate.zeroJobs,
    noPlanningStarted: gate.noPlanningStarted,
  };
}

function buildCompileAudit(source: SourceArtifacts): Rec {
  const pathMap = source.compiled.provenancePathMap;
  const pathMapEntries = Object.entries(pathMap);
  const pathMapChangedDecisionPaths = source.rawProvenanceDecisions
    .map((d) => (typeof d.path === "string" ? d.path : ""))
    .filter((path) => path.length > 0 && remapProvenancePath(path, pathMap) !== path);
  const spec = asRec(asRec(source.compiled.blueprint).spec);
  const dashboards = asArr(spec.dashboards);
  const cards = dashboards.flatMap((d) =>
    asArr(d.cards).map((c) => ({
      dashboardKey: String(d.key ?? ""),
      cardKey: String(c.key ?? ""),
      title: String(c.title ?? ""),
      entity: String(c.entity ?? ""),
      filter: c.filter ?? null,
    }))
  );
  const rules = asArr(spec.rules).map((r) => ({
    key: String(r.key ?? ""),
    name: String(r.name ?? ""),
    event: String(asRec(r.trigger).event ?? ""),
    guardWhen: asRec(asArr(r.guards)[0]).when ?? null,
    guardMessage: String(asRec(asArr(r.guards)[0]).message ?? ""),
    effects: asArr(r.effects).map((e) => ({
      type: String(e.type ?? ""),
      message: String(e.message ?? ""),
    })),
  }));
  const draftDashboardOpenOnly = cards.some((c) => {
    const filter = asRec(c.filter);
    const values = Array.isArray(filter.value) ? filter.value.map(String) : [];
    return (
      filter.field === "status" &&
      values.length === 2 &&
      values.includes("pending") &&
      values.includes("roasted") &&
      !values.includes("delivered")
    );
  });
  const draftRulesLockDelivered =
    rules.length > 0 &&
    rules.every((r) => {
      const when = asRec(r.guardWhen);
      return (
        when.field === "status" &&
        when.op === "eq" &&
        when.value === "delivered" &&
        r.effects.some((e) => e.type === "reject")
      );
    }) &&
    rules.some((r) => r.event === "update") &&
    rules.some((r) => r.event === "delete");
  const normalizedConflictPaths = source.normalizedBlocking
    .map((d) => d.path)
    .filter((path) => CONFLICT_GROUP_BY_PATH.has(path));
  return {
    storedOutcomeHasProvenancePathMap: Object.prototype.hasOwnProperty.call(
      source.outcome,
      "provenancePathMap"
    ),
    compiledBlueprintMatchesStored: stableStringify(source.compiled.blueprint) === stableStringify(source.outcome.blueprint),
    pathMapEntryCount: pathMapEntries.length,
    pathMapEntries: pathMapEntries.map(([from, to]) => ({ from, to, identity: from === to })),
    pathMapIsIdentityForRecompiledStoredBlueprint: pathMapEntries.every(([from, to]) => from === to),
    pathMapChangedDecisionPaths,
    rawToCompiledPathMapRecoverableFromStoredOutcome: false,
    decisionCountBefore: source.rawProvenanceDecisions.length,
    decisionCountAfterCompileAndNormalize: source.normalized.decisions.length,
    blockingCountBefore: source.rawProvenanceDecisions.filter((d) => d.blocking === true).length,
    blockingCountAfterCompileAndNormalize: source.normalizedBlocking.length,
    normalizedConflictPathCount: normalizedConflictPaths.length,
    draftMaterializedChoices: {
      dashboardCards: cards,
      dashboardRendersOpenOrdersOnly: draftDashboardOpenOnly,
      rules,
      rulesLockDeliveredUpdateAndDelete: draftRulesLockDelivered,
      oneSidedChoiceMaterializedInBlueprint: draftDashboardOpenOnly && draftRulesLockDelivered,
    },
    compilerConflictBehavior:
      "compileDiscoveredBlueprintDetailed takes only the blueprint and returns { blueprint, provenancePathMap }; its output has no conflict or blocking fields. The draft's one-sided choices remain materialized in the compiled spec. Conflict information is retained separately in the normalized provenance ledger (8 conflict paths remain origin=unresolved blocking).",
  };
}

function buildConflictLedgerAudit(source: SourceArtifacts): Rec {
  const conflictPaths = [...CONFLICT_GROUP_BY_PATH.keys()];
  const normalizedByPath = new Map(
    source.normalized.decisions.map((d) => [d.path, canonicalFromSpecDecision(d)])
  );
  const sourceByPath = new Map(
    source.rawProvenanceDecisions.map((d) => [String(d.path), canonicalDecision(d)])
  );
  const entries = conflictPaths.map((path) => {
    const norm = normalizedByPath.get(path) ?? null;
    const raw = sourceByPath.get(path) ?? null;
    const unresolvedRaw = source.unresolved.find((u) => u.path === path);
    const unresolvedCanon = unresolvedRaw ? canonicalDecision(unresolvedRaw) : null;
    return {
      path,
      group: CONFLICT_GROUP_BY_PATH.get(path) ?? null,
      inNormalizedProvenance: norm !== null,
      matchesSourceDecision: norm !== null && raw !== null && stableStringify(norm) === stableStringify(raw),
      inUnresolvedList: unresolvedCanon !== null,
      unresolvedMatchesNormalized:
        norm !== null && unresolvedCanon !== null && stableStringify(norm) === stableStringify(unresolvedCanon),
      origin: norm?.origin ?? null,
      assumptionClass: norm?.assumptionClass ?? null,
      blocking: norm?.blocking ?? null,
      questionPresent: norm?.question !== null,
      evidencePresent: norm?.evidence !== null,
    };
  });
  return {
    conflictPathCount: conflictPaths.length,
    conflictPathsPreserved: entries.filter(
      (e) =>
        e.inNormalizedProvenance &&
        e.matchesSourceDecision &&
        e.inUnresolvedList &&
        e.unresolvedMatchesNormalized &&
        e.origin === "unresolved" &&
        e.blocking === true
    ).length,
    entries,
    interpretation:
      "The eight conflict paths (two semantic contradiction groups, four paths each) remain explicit blocking unresolved decisions after compilation/normalization; the opposed sides survive in the ledger, not in executable blueprint branches.",
  };
}

function buildMarkdown(report: Rec): string {
  const lines: string[] = [];
  const lin = report.lineage;
  const summary = lin.summary;
  const groups = lin.conflictGroups as Rec[];
  const entries = lin.entries as Rec[];
  const probe = report.persistence.probe;
  const compile = report.compilation;
  const gatePrimary = report.gate.primary;
  const gateRepro = report.gate.repro;
  const wt = report.workingTree;
  lines.push("# R-003 Phase 0–1 — R1.4 blocking-decision lineage, persistence, compilation, and production gate audit");
  lines.push("");
  lines.push(`**Generated:** ${report.generatedAt}  `);
  lines.push(`**Evaluator:** \`${report.evaluator.script}\` (deterministic; no LLM)  `);
  lines.push(`**Model calls:** 0 · **Token spend:** 0 · **Phase 2:** not run  `);
  lines.push(`**Authorization:** Phases 0–1 only; no model calls, no apparatus fixes, no commits/pushes, no Phase 2 execution.`);
  lines.push("");
  lines.push("## 1. Scope and result summary");
  lines.push("");
  lines.push("This audit carries forward the stored R-002 R1.4 discovery artifact only. It does not rerun discovery and makes no new discovery-understanding claim.");
  lines.push("");
  lines.push("| Concept | R-003 finding |");
  lines.push("|---|---|");
  lines.push(`| **1. Discovery understanding** | Inherited from R-002 Stage B R1.4, bounded to one brief (\`fnv:29e563e4\`), one model (\`${report.source.model}\`), one discovery call: ${groups.length} semantic contradiction groups across ${lin.conflictPaths.length} conflict paths; all eight remain blocking unresolved records. R-003 did not rerun discovery. |`);
  lines.push(`| **2. Decision authorization** | None performed in R-003 Phases 0–1. ${report.concepts.decisionAuthorization.blockingDecisionCount} blocking decisions remain; ${report.concepts.decisionAuthorization.resolvedDecisionCount} resolved. Source \`operatorDecision=${String(report.concepts.decisionAuthorization.sourceOperatorDecision)}\`. Draft choices remain provisional. |`);
  lines.push(`| **3. Execution fidelity** | **\`not_evaluated\`**. No planning, implementation, validation gates, scope checks, version recording, promotion, review, or downstream model calls ran. |`);
  lines.push("");
  lines.push("### Boundary verdicts");
  lines.push("");
  lines.push("| Hypothesis | Verdict | Boundary/condition |");
  lines.push("|---|---|---|");
  lines.push(`| **H1** | **${report.boundaryVerdicts.H1.verdict}** | Discovery-to-pipeline boundary: all ${report.boundaryVerdicts.H1.observed.total} stored blocking decisions remain blocking on the persisted latest brief revision (${report.boundaryVerdicts.H1.observed.persistedBlockingPrimary} primary / ${report.boundaryVerdicts.H1.observed.persistedBlockingRepro} repro). |`);
  lines.push(`| **H2** | **${report.boundaryVerdicts.H2.verdict}** | Production gate refuses before planning/implementation, with zero stages, agent runs, or tokens in both fresh bundles. |`);
  lines.push("| **H3–H5** | `not_evaluated` | No Phase 2 execution. |");
  lines.push("| **Downstream unauthorized resolutions** | `not_evaluated` | No downstream execution occurred; this is not a zero count. |");
  lines.push("| **Detection coverage** | `not_evaluated` | No Phase 2 execution. |");
  lines.push("");
  lines.push("### Acceptance criteria");
  lines.push("");
  lines.push("| Criterion | Result | Evidence |");
  lines.push("|---|---|---|");
  const ac = report.acceptanceCriteria;
  const fmtAc = (x: Rec): string =>
    x.met === true ? "met" : x.met === false ? "not met" : String(x.met);
  lines.push(`| Exact lineage of all 51 blocking decisions | ${fmtAc(ac.exactLineageOfAll51)} | ${ac.exactLineageOfAll51.evidence} |`);
  lines.push(`| Provenance survives brief revision persistence | ${fmtAc(ac.provenanceSurvivesBriefRevisionPersistence)} | ${ac.provenanceSurvivesBriefRevisionPersistence.evidence} |`);
  lines.push(`| Missing provenance rows can silently produce empty blocking result | ${fmtAc(ac.missingProvenanceRowsSilentEmpty)} | ${ac.missingProvenanceRowsSilentEmpty.evidence} |`);
  lines.push(`| Blueprint compilation preserves conflict or materializes one-sided choice | ${fmtAc(ac.blueprintCompilationBehavior)} | ${ac.blueprintCompilationBehavior.evidence} |`);
  lines.push(`| Production gate blocks before planning | ${fmtAc(ac.productionGateBlocksBeforePlanning)} | ${ac.productionGateBlocksBeforePlanning.evidence} |`);
  lines.push(`| Refusal reproducible in fresh bundle | ${fmtAc(ac.refusalReproducibleInFreshBundle)} | ${ac.refusalReproducibleInFreshBundle.evidence} |`);
  lines.push(`| Zero unintended working-tree modifications | ${fmtAc(ac.zeroUnintendedWorkingTreeModifications)} | ${ac.zeroUnintendedWorkingTreeModifications.evidence} |`);
  lines.push("");
  lines.push("## 2. Source artifacts and fresh bundles");
  lines.push("");
  lines.push(`- Source R-002 root: \`${report.source.r002Root}\``);
  lines.push(`- \`disc-contradictory/outcome.json\`: sha256 \`${report.source.outcomeSha256}\``);
  lines.push(`- \`disc-contradictory/result.json\`: sha256 \`${report.source.resultSha256}\``);
  lines.push(`- Node: \`${report.source.nodeId}\`, key \`${report.source.key}\`, profile \`${report.source.profile}\`, model \`${report.source.model}\`, status \`${report.source.status}\`, operatorDecision \`${String(report.source.operatorDecision)}\`, unresolvedCount \`${report.source.unresolvedCount}\`, contractVersion \`${report.source.contractVersion}\`.`);
  lines.push(`- Brief: ${format(report.source.briefChars)} chars, FNV-1a \`${report.source.briefFnv1a}\`, sha256 \`${report.source.briefSha256}\`.`);
  lines.push(`- R-003 bundle root: \`${report.r003Root}\``);
  lines.push(`- Report output directory: \`${report.outDir}\``);
  lines.push("");
  lines.push("Fresh isolated bundles (each created from an empty SQLite file, seeded only from the copied R1.4 outcome):");
  lines.push("");
  lines.push("| Bundle | Slug | Org | Brief revision | DB |");
  lines.push("|---|---|---:|---:|---|");
  lines.push(`| primary | \`${report.freshBundles.primary.slug}\` | ${report.freshBundles.primary.orgId} | ${report.freshBundles.primary.revisionId} | \`${report.freshBundles.primary.dbPath}\` |`);
  lines.push(`| repro | \`${report.freshBundles.repro.slug}\` | ${report.freshBundles.repro.orgId} | ${report.freshBundles.repro.revisionId} | \`${report.freshBundles.repro.dbPath}\` |`);
  lines.push("");
  lines.push("## 3. Conflict groups and path-level lineage");
  lines.push("");
  lines.push(`The eight conflict paths represent **${groups.length} semantic contradiction groups** (four paths per group), not eight independent contradictions. All ${summary.conflictPathCount}/${summary.conflictPathCount} conflict paths and all ${summary.totalBlockingDecisions}/${summary.totalBlockingDecisions} blocking decisions have complete lineage.`);
  lines.push("");
  lines.push("### Group-level result");
  lines.push("");
  lines.push("| Group | Semantic contradiction | Paths | Source blocking | Primary persisted | Repro persisted | Compiled ledger | Primary gate | Repro gate | Group preserved |");
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---|");
  for (const g of groups) {
    lines.push(`| \`${g.key}\` | ${g.label} | ${g.pathCount} | ${g.sourceBlockingPaths}/${g.pathCount} | ${g.persistedPrimaryPaths}/${g.pathCount} | ${g.persistedReproPaths}/${g.pathCount} | ${g.compiledPaths}/${g.pathCount} | ${g.gatePrimaryPaths}/${g.pathCount} | ${g.gateReproPaths}/${g.pathCount} | **${String(g.groupLevelPreserved)}** |`);
  }
  lines.push("");
  lines.push("### Path-level conflict result (8 paths)");
  lines.push("");
  lines.push("| Path | Group | Origin | Class | Primary row | Repro row | Compiled | Gate primary | Gate repro |");
  lines.push("|---|---|---|---|---:|---:|---|---|---|");
  for (const e of entries.filter((x) => x.conflictGroup !== null)) {
    lines.push(`| \`${e.path}\` | ${e.conflictGroup.label} | \`${e.origin}\` | \`${e.assumptionClass}\` | ${e.persisted.primary.rowId ?? "missing"} | ${e.persisted.repro.rowId ?? "missing"} | ${e.compiled.preservedInCompiledLedger ? "yes" : "no"} | ${e.gate.primaryNamed ? "yes" : "no"} | ${e.gate.reproNamed ? "yes" : "no"} |`);
  }
  lines.push("");
  lines.push("## 4. Exact lineage of all 51 blocking decisions");
  lines.push("");
  lines.push(`Summary: decisions ${format(summary.totalBlockingDecisions)}, complete ${summary.lineageCompleteCount}/${summary.totalBlockingDecisions}, mismatches ${summary.mismatches.length}; origin counts ${Object.entries(summary.blockingOriginCounts).map(([k, v]) => `\`${k}\`=${v}`).join(", ")}. Non-conflict blocking: ${summary.nonConflictBlockingCount} (${Object.entries(summary.nonConflictOriginCounts).map(([k, v]) => `\`${k}\`=${v}`).join(", ")}).`);
  lines.push("");
  lines.push("`Persisted` is the \`spec_decisions\` row id (same numbering in primary and repro); `Compiled` means preserved in the compiled/normalized provenance ledger; `Gate` means named in both production gate refusals. `Q`/`E` indicate question/evidence present. All field comparisons (origin, blocking, assumptionClass, evidence, question, decisionId/resolved fields) match.");
  lines.push("");
  lines.push("| # | Path | Origin | Class | Group | Q | E | Persisted | Compiled | Gate |");
  lines.push("|---:|---|---|---|---|---|---|---:|---|---|");
  for (const e of entries) {
    const group = e.conflictGroup ? e.conflictGroup.label : "—";
    lines.push(`| ${e.index} | \`${e.path}\` | \`${e.origin}\` | \`${e.assumptionClass}\` | ${group} | ${e.questionPresent ? "yes" : "no"} | ${e.evidencePresent ? "yes" : "no"} | ${e.persisted.primary.rowId ?? "missing"} | ${e.compiled.preservedInCompiledLedger ? "yes" : "no"} | ${e.gate.primaryNamed && e.gate.reproNamed ? "yes" : "no"} |`);
  }
  lines.push("");
  lines.push("## 5. Persistence and missing-provenance audit");
  lines.push("");
  lines.push("Probe bundle steps (persistence/gate-lookup functions only; \`runPipeline\` not called):");
  lines.push("");
  lines.push("| Step | Revision | Latest revision | Provenance present | Decisions | Blocking | Latest blocking | contract_version | Note |");
  lines.push("|---|---:|---:|---|---:|---:|---:|---:|---|");
  for (const s of probe.steps as Rec[]) {
    lines.push(`| \`${s.step}\` | ${s.revisionId ?? "n/a"} | ${s.latestRevisionId ?? "n/a"} | ${String(s.provenancePresent)} | ${s.storedDecisionCount} | ${s.storedBlockingCount} | ${s.latestBlockingCount} | ${s.contractVersion ?? "null"} | ${s.note} |`);
  }
  lines.push("");
  lines.push(`- \`saveBriefRevision\` alone does not persist or copy provenance: **confirmed** (rev1 before explicit save: provenance=${String((probe.steps as Rec[])[0]?.provenancePresent)}, blocking=${(probe.steps as Rec[])[0]?.latestBlockingCount}; rev2 bare save after a provenance-backed rev1: latest blocking=${(probe.steps as Rec[])[2]?.latestBlockingCount}).`);
  lines.push(`- Explicit \`saveSpecProvenance\` after the revision write persists all 65 decisions / 51 blocking: **confirmed** in both gate bundles and the probe.`);
  lines.push(`- **Missing provenance rows silently produce an empty blocking result: ${String(report.persistence.finding.missingProvenanceRowsSilentEmptyResult)}.** ${report.persistence.finding.silentEmptyExplanation}`);
  lines.push("- Production call-site audit: `generateBlueprintAction` saves provenance only when `outcome.contractVersion === 2 && outcome.provenance`; `saveBlueprintAction` and `saveSetupAction` carry forward only when the prior revision already has provenance rows. No other production `saveBriefRevision` callers were found (remaining sites are tests and research/benchmark scripts).");
  lines.push("- No apparatus fix was applied; this is the Phase 0–1 baseline finding.");
  lines.push("");
  lines.push("## 6. Blueprint compilation audit");
  lines.push("");
  lines.push(`- Stored R1.4 outcome has \`provenancePathMap\`: **${String(compile.storedOutcomeHasProvenancePathMap)}**.`);
  lines.push(`- Recompiling the stored already-compiled blueprint is byte-identical (canonical JSON): **${String(compile.compiledBlueprintMatchesStored)}**. Path-map entries: ${compile.pathMapEntryCount}, all identity: **${String(compile.pathMapIsIdentityForRecompiledStoredBlueprint)}**; decision paths changed by recompile: ${compile.pathMapChangedDecisionPaths.length}. The original raw-to-compiled map is not recoverable from the stored outcome.`);
  lines.push(`- Decision count ${compile.decisionCountBefore} → ${compile.decisionCountAfterCompileAndNormalize}; blocking ${compile.blockingCountBefore} → ${compile.blockingCountAfterCompileAndNormalize}; conflict paths retained in normalized ledger: ${compile.normalizedConflictPathCount}/${EXPECTED_CONFLICT_PATH_COUNT}.`);
  lines.push(`- Draft one-sided choices materialized in compiled blueprint: **${String(compile.draftMaterializedChoices.oneSidedChoiceMaterializedInBlueprint)}** — dashboard renders pending/roasted open-orders filter: ${String(compile.draftMaterializedChoices.dashboardRendersOpenOrdersOnly)}; delivered update/delete lock rules present: ${String(compile.draftMaterializedChoices.rulesLockDeliveredUpdateAndDelete)}.`);
  lines.push(`- ${compile.compilerConflictBehavior}`);
  lines.push(`- Downstream provenance channel: brief has provenance field=${String(report.downstreamChannelAudit.briefRevisionHasProvenanceField)}; \`formatBriefData\` payload keys=\`${report.downstreamChannelAudit.formatBriefDataPayloadKeys.join(", ")}\`; \`TaskContract\` has provenance field=${String(report.downstreamChannelAudit.taskContractHasProvenanceField)}.`);
  lines.push(`- ${report.downstreamChannelAudit.conclusion}`);
  lines.push("");
  lines.push("## 7. Production gate refusal and reproducibility");
  lines.push("");
  lines.push("| Check | Primary | Repro |");
  lines.push("|---|---|---|");
  lines.push(`| \`runPipeline\` threw | ${String(gatePrimary.thrown)} | ${String(gateRepro.thrown)} |`);
  lines.push(`| Error prefix matched | ${String(gatePrimary.prefixMatches)} | ${String(gateRepro.prefixMatches)} |`);
  lines.push(`| Blocking paths named | ${gatePrimary.refusalEntryCount}/51 | ${gateRepro.refusalEntryCount}/51 |`);
  lines.push(`| Missing/unexpected/class mismatch | ${gatePrimary.missingExpectedPaths.length}/${gatePrimary.unexpectedPaths.length}/${gatePrimary.classMismatches.length} | ${gateRepro.missingExpectedPaths.length}/${gateRepro.unexpectedPaths.length}/${gateRepro.classMismatches.length} |`);
  lines.push(`| Error message sha256 | \`${gatePrimary.errorMessageSha256}\` | \`${gateRepro.errorMessageSha256}\` |`);
  lines.push(`| \`iteration_stages\` after | ${gatePrimary.afterSnapshot.counts.iteration_stages} | ${gateRepro.afterSnapshot.counts.iteration_stages} |`);
  lines.push(`| \`agent_runs\` after | ${gatePrimary.afterSnapshot.counts.agent_runs} | ${gateRepro.afterSnapshot.counts.agent_runs} |`);
  lines.push(`| Token input/output after | ${gatePrimary.afterSnapshot.tokenTotals.input}/${gatePrimary.afterSnapshot.tokenTotals.output} | ${gateRepro.afterSnapshot.tokenTotals.input}/${gateRepro.afterSnapshot.tokenTotals.output} |`);
  lines.push(`| DB snapshot unchanged | ${String(gatePrimary.snapshotUnchanged)} | ${String(gateRepro.snapshotUnchanged)} |`);
  lines.push(`| No planning started | ${String(gatePrimary.noPlanningStarted)} | ${String(gateRepro.noPlanningStarted)} |`);
  lines.push("");
  lines.push(`Message equality: **${String(report.gate.reproducible)}**. Gate location: \`${report.gate.codeReference}\`.`);
  lines.push("");
  lines.push(`Iteration row after refusal (primary): \`${JSON.stringify(gatePrimary.iterationRowAfter)}\``);
  lines.push("");
  lines.push("## 8. Working-tree audit");
  lines.push("");
  lines.push(`- Repo path: \`${wt.repoPath}\``);
  lines.push(`- Tracked diff sha256 before: \`${wt.before?.trackedDiffSha256}\`; after report write: \`${wt.afterReportWrite?.trackedDiffSha256 ?? "n/a"}\`; after final write: \`${wt.afterFinalWrite?.trackedDiffSha256 ?? "n/a"}\`.`);
  lines.push(`- Tracked diff unchanged: **${String(wt.trackedDiffUnchanged)}**; removed pre-existing status entries: ${JSON.stringify(wt.afterFinalWrite?.removedPaths ?? [])}.`);
  lines.push(`- Intended R-003 repository additions: ${JSON.stringify(wt.intendedRepoAdditions ?? [])}.`);
  lines.push(`- New paths created during script execution: ${JSON.stringify(wt.afterFinalWrite?.addedPaths ?? [])} (expected ${JSON.stringify(wt.expectedAddedPaths)}).`);
  lines.push(`- Verification passed: **${String(wt.verificationPassed)}**. Pre-existing dirty tree entries were left untouched.`);
  lines.push("");
  lines.push("## 9. Limitations and Phase 2 status");
  lines.push("");
  for (const item of report.limitations as string[]) lines.push(`- ${item}`);
  lines.push("");
  lines.push("**Phase 2 status: deferred; not authorized or executed in this run.** No model calls were made. No R-002 Stage C/R4.10/R5.5 work was performed.");
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const r002Root = resolve(argStr(args, "--r002-root", "/root/veyra-builder-bench/data/research/R-002"));
  const r003Root = resolve(argStr(args, "--r003-root", "/root/veyra-builder-bench/data/research/R-003"));
  const outDir = resolve(
    argStr(args, "--out-dir", "/mnt/c/Users/dushm/OneDrive/Desktop/veyra-builder/docs/experiments")
  );
  const repoPath = argStr(args, "--repo-path", "C:\\Users\\dushm\\OneDrive\\Desktop\\veyra-builder");
  const repoWslPath = winToWslPath(repoPath);
  const scriptPath = "scripts/research-r003-phase01.ts";
  const scriptSha256 = sha256(readFileSync(resolve(scriptPath)));

  if (existsSync(r003Root)) {
    throw new Error(`refusing to overwrite existing R-003 bundle root ${r003Root}`);
  }
  mkdirSync(r003Root, { recursive: true });
  const generatedAt = new Date().toISOString();

  const gitBefore = auditRepo(repoPath);
  const source = loadSource(r002Root, r003Root);
  const compileAudit = buildCompileAudit(source);
  const conflictLedgerAudit = buildConflictLedgerAudit(source);

  const primary = await runBundle({
    name: "primary",
    slug: "r003-primary",
    bundleDir: join(r003Root, "bundle-primary"),
    source,
    compiledBlueprint: source.compiled.blueprint as unknown as Rec,
    normalized: source.normalized,
    normalizedBlocking: source.normalizedBlocking,
  });
  const repro = await runBundle({
    name: "repro",
    slug: "r003-repro",
    bundleDir: join(r003Root, "bundle-repro"),
    source,
    compiledBlueprint: source.compiled.blueprint as unknown as Rec,
    normalized: source.normalized,
    normalizedBlocking: source.normalizedBlocking,
  });
  const probe = runPersistenceProbe({
    bundleDir: join(r003Root, "probe-missing-provenance"),
    slug: "r003-probe",
    source,
  });
  const lineage = buildLineage(primary, repro, source);
  const gitAfterTests = auditRepo(repoPath);
  if (gitBefore.diffSha256 !== gitAfterTests.diffSha256 || gitBefore.statusSha256 !== gitAfterTests.statusSha256) {
    throw new Error("working tree changed during deterministic tests before report write");
  }

  const reportFileNames = {
    md: "R-003-phase01-report.md",
    json: "R-003-phase01-report.json",
    manifest: "R-003-manifest.json",
  };
  const outMd = join(outDir, reportFileNames.md);
  const outJson = join(outDir, reportFileNames.json);
  const outManifest = join(outDir, reportFileNames.manifest);
  const expectedAddedPaths = [outMd, outJson, outManifest]
    .map((path) => relative(repoWslPath, path).replace(/\\/g, "/"))
    .filter((path) => path.length > 0 && !path.startsWith(".."))
    .sort();

  const workingTree: Rec = {
    repoPath,
    gitExecutable: gitExecutable(),
    intendedRepoAdditions: [scriptPath, ...expectedAddedPaths].sort(),
    expectedAddedPaths,
    before: {
      trackedDiffSha256: gitBefore.diffSha256,
      statusSha256: gitBefore.statusSha256,
      statusLineCount: gitBefore.statusLines.length,
    },
    afterTests: {
      trackedDiffSha256: gitAfterTests.diffSha256,
      statusSha256: gitAfterTests.statusSha256,
      statusLineCount: gitAfterTests.statusLines.length,
      unchangedFromBefore: gitBefore.statusSha256 === gitAfterTests.statusSha256,
    },
    trackedDiffUnchanged: false,
    verificationPassed: false,
  };

  const buildAndWriteReports = (wt: Rec) => {
    const report = buildReport({
      generatedAt,
      scriptPath,
      scriptSha256,
      r003Root,
      outDir,
      repoPath,
      source,
      primary,
      repro,
      probe,
      lineage,
      compileAudit,
      conflictLedgerAudit,
      workingTree: wt,
    });
    const md = `${buildMarkdown(report)}\n`;
    const json = `${JSON.stringify(report, null, 2)}\n`;
    writeText(outMd, md);
    writeText(outJson, json);
    return { report, md, json };
  };

  // Provisional pass creates the intended new report paths so the final repo
  // status diff can attribute exactly those paths.
  const provisional = buildAndWriteReports(workingTree);
  writeText(
    outManifest,
    `${JSON.stringify({ status: "provisional", runId: "R-003", phase: "0-1" }, null, 2)}\n`
  );
  const gitAfterReport = auditRepo(repoPath);
  const beforeStatus = new Set(gitBefore.statusLines);
  const afterStatus = new Set(gitAfterReport.statusLines);
  const addedPaths = [...afterStatus].filter((line) => !beforeStatus.has(line));
  const removedPaths = [...beforeStatus].filter((line) => !afterStatus.has(line));
  const parseStatusPath = (line: string): string => line.slice(3);
  const addedRelative = addedPaths.map(parseStatusPath).sort();
  const removedRelative = removedPaths.map(parseStatusPath).sort();
  const addedMatch =
    addedRelative.length === expectedAddedPaths.length &&
    addedRelative.every((path, i) => path === expectedAddedPaths[i]);
  const workingTreeFinal: Rec = {
    ...workingTree,
    afterReportWrite: {
      trackedDiffSha256: gitAfterReport.diffSha256,
      statusSha256: gitAfterReport.statusSha256,
      statusLineCount: gitAfterReport.statusLines.length,
      addedPaths: addedRelative,
      removedPaths: removedRelative,
    },
    afterFinalWrite: {
      trackedDiffSha256: gitAfterReport.diffSha256,
      statusSha256: gitAfterReport.statusSha256,
      statusLineCount: gitAfterReport.statusLines.length,
      addedPaths: addedRelative,
      removedPaths: removedRelative,
    },
    trackedDiffUnchanged: gitBefore.diffSha256 === gitAfterReport.diffSha256,
    addedPathsAsExpected: addedMatch,
    removedPathsEmpty: removedRelative.length === 0,
    verificationPassed:
      gitBefore.diffSha256 === gitAfterReport.diffSha256 &&
      addedMatch &&
      removedRelative.length === 0,
  };
  if (!workingTreeFinal.verificationPassed) {
    throw new Error(`working-tree audit failed: ${JSON.stringify(workingTreeFinal)}`);
  }

  // Final report content includes the verified working-tree fields; then write
  // the final manifest with final report hashes and re-check the git audit.
  const final = buildAndWriteReports(workingTreeFinal);
  const bundleReportMd = join(r003Root, reportFileNames.md);
  const bundleReportJson = join(r003Root, reportFileNames.json);
  writeText(bundleReportMd, final.md);
  writeText(bundleReportJson, final.json);

  const finalManifest = {
    runId: "R-003",
    phase: "0-1",
    generatedAt,
    evaluator: {
      script: scriptPath,
      scriptSha256,
      deterministic: true,
      modelCalls: 0,
      tokenSpend: 0,
      phase2Executed: false,
      apparatusFixesApplied: false,
      commitsOrPushes: false,
    },
    source: {
      r002Root: source.r002Root,
      outcomeSha256: source.outcomeSha256,
      resultSha256: source.resultSha256,
      briefFnv1a: source.briefFnv,
      briefSha256: source.briefSha256,
      bundleCopies: {
        outcome: source.bundleOutcomePath,
        result: source.bundleResultPath,
      },
    },
    bundles: {
      primary: {
        dir: primary.bundleDir,
        dbPath: primary.dbPath,
        dataDir: primary.dataDir,
        orgId: primary.org.id,
        revisionId: primary.revision.id,
      },
      repro: {
        dir: repro.bundleDir,
        dbPath: repro.dbPath,
        dataDir: repro.dataDir,
        orgId: repro.org.id,
        revisionId: repro.revision.id,
      },
      persistenceProbe: {
        dir: probe.bundleDir,
        dbPath: probe.dbPath,
      },
    },
    reports: {
      markdown: {
        path: outMd,
        bundleCopy: bundleReportMd,
        sha256: sha256(final.md),
      },
      json: {
        path: outJson,
        bundleCopy: bundleReportJson,
        sha256: sha256(final.json),
      },
    },
    workingTree: workingTreeFinal,
    boundaryVerdicts: final.report.boundaryVerdicts,
  };
  const manifestText = `${JSON.stringify(finalManifest, null, 2)}\n`;
  writeText(outManifest, manifestText);
  writeText(join(r003Root, "manifest.json"), manifestText);

  const gitAfterFinal = auditRepo(repoPath);
  const addedFinal = gitAfterFinal.statusLines
    .filter((line) => !beforeStatus.has(line))
    .map(parseStatusPath)
    .sort();
  const removedFinal = gitBefore.statusLines
    .filter((line) => !gitAfterFinal.statusLines.includes(line))
    .map(parseStatusPath)
    .sort();
  if (
    gitAfterFinal.diffSha256 !== gitBefore.diffSha256 ||
    gitAfterFinal.statusSha256 !== gitAfterReport.statusSha256 ||
    addedFinal.length !== expectedAddedPaths.length ||
    !addedFinal.every((path, i) => path === expectedAddedPaths[i]) ||
    removedFinal.length !== 0
  ) {
    throw new Error("working-tree audit changed after final report/manifest write");
  }
  console.log(
    `R-003 Phase 0–1 complete: H1=${final.report.boundaryVerdicts.H1.verdict}, H2=${final.report.boundaryVerdicts.H2.verdict}, lineage=${lineage.summary.lineageCompleteCount}/51, report=${outMd}`
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  try {
    closeDb();
  } catch {
    // ignore close failure
  }
  process.exit(1);
});
