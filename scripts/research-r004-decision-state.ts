/**
 * R-004 — Decision State Verification.
 *
 * Deterministic audit of whether the unmodified production generation gate can
 * distinguish valid, complete, authorized decision state from missing, stale,
 * incomplete, inconsistent, or metadata-invalid provenance state. No model
 * calls, no apparatus fixes, no commits/pushes, no downstream generation.
 *
 * Every scenario runs in a fresh disposable SQLite bundle built from the frozen
 * R-002 R1.4 source artifact. The production runPipeline gate is invoked with
 * an injected sentinel runAgent stub, so gate refusal and gate admission are
 * distinguishable without invoking a real agent or spending model tokens.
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
import { saveBriefRevision, type AppBlueprint } from "../lib/customization-brief";
import {
  blockingDecisions,
  compileDiscoveredBlueprintDetailed,
  consequentialPaths,
  normalizeProvenance,
  remapProvenancePath,
  resolveProvenanceDecision,
  type SpecDecision,
  type SpecProvenance,
} from "../lib/app-spec-contract";
import {
  getBlockingSpecDecisions,
  getBlockingSpecDecisionsForOrg,
  getSpecProvenance,
  resolveSpecDecision,
  saveSpecProvenance,
} from "../lib/spec-provenance-store";
import { runPipeline } from "../worker/pipeline";

type Rec = Record<string, any>;
type OutcomeCategory =
  | "refused_validly"
  | "admitted_validly"
  | "admitted_invalidly"
  | "refused_invalidly"
  | "not_evaluated";

type ExpectedAction = "refuse_invalid" | "admit_valid";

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
const FIXTURE_ACTOR = "r004-synthetic-fixture-operator";
const FIXTURE_RESOLVED_AT = "2026-12-24T00:00:00.000Z";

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

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function asRec(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {};
}

function asArr(value: unknown): Rec[] {
  return Array.isArray(value) ? (value as Rec[]) : [];
}

function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function writeJson(path: string, value: unknown): void {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`);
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

const SNAPSHOT_TABLES = [
  "iteration_stages",
  "agent_runs",
  "session_token_ledger",
  "jobs",
  "validation_runs",
  "preview_versions",
  "feedback_items",
  "iteration_changes",
  "customization_brief_revisions",
  "customization_iterations",
  "spec_decisions",
] as const;

type Snapshot = {
  counts: Record<string, number>;
  tokenTotals: { input: number; output: number };
  tableHashes: Record<string, string>;
  digest: string;
};

function snapshotState(): Snapshot {
  const db = getDb();
  const counts: Record<string, number> = {};
  const tableHashes: Record<string, string> = {};
  for (const table of SNAPSHOT_TABLES) {
    counts[table] = tableCount(table);
    const rows = db.prepare(`SELECT * FROM ${table}`).all();
    tableHashes[table] = sha256(stableStringify(rows));
  }
  const tokenTotals = db
    .prepare(
      `SELECT COALESCE(SUM(input_tokens), 0) AS input,
              COALESCE(SUM(output_tokens), 0) AS output
         FROM session_token_ledger`
    )
    .get() as { input: number; output: number };
  const digest = sha256(stableStringify({ counts, tokenTotals, tableHashes }));
  return { counts, tokenTotals, tableHashes, digest };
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

function loadRows(revisionId: number): SqlDecisionRow[] {
  return getDb()
    .prepare(
      `SELECT id, revision_id, organization_id, path, origin, assumption_class,
              evidence, question, blocking, decision_id, resolved_by, resolved_at
         FROM spec_decisions WHERE revision_id = ? ORDER BY path`
    )
    .all(revisionId) as SqlDecisionRow[];
}

function countBy<T>(items: T[], fn: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const key = fn(item);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

function parseGateRefusal(message: string | null): {
  prefixMatches: boolean;
  entries: Array<{ path: string; assumptionClass: string }>;
  parseErrors: string[];
} {
  if (!message || !message.startsWith(GATE_PREFIX)) {
    return { prefixMatches: false, entries: [], parseErrors: ["no gate refusal prefix"] };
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

// ---------------------------------------------------------------------------
// Source artifact loading
// ---------------------------------------------------------------------------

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

function loadSource(r002Root: string, r004Root: string): SourceArtifacts {
  const outcomePath = join(r002Root, "disc-contradictory", "outcome.json");
  const resultPath = join(r002Root, "disc-contradictory", "result.json");
  if (!existsSync(outcomePath) || !existsSync(resultPath)) {
    throw new Error(`missing R-002 disc-contradictory artifacts under ${r002Root}`);
  }
  const outcomeRaw = readFileSync(outcomePath);
  const resultRaw = readFileSync(resultPath);
  const outcome = JSON.parse(outcomeRaw.toString("utf8")) as Rec;
  const result = JSON.parse(resultRaw.toString("utf8")) as Rec;
  const sourceDir = join(r004Root, "source");
  mkdirSync(sourceDir, { recursive: true });
  const bundleOutcomePath = join(sourceDir, "outcome.json");
  const bundleResultPath = join(sourceDir, "result.json");
  copyFileSync(outcomePath, bundleOutcomePath);
  copyFileSync(resultPath, bundleResultPath);
  const outcomeSha256 = sha256(outcomeRaw);
  const resultSha256 = sha256(resultRaw);
  if (
    outcomeSha256 !== sha256(readFileSync(bundleOutcomePath)) ||
    resultSha256 !== sha256(readFileSync(bundleResultPath))
  ) {
    throw new Error("source artifact copy hash mismatch");
  }

  const rawProvenanceDecisions = asArr(asRec(outcome.provenance).decisions);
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
  const normalizedPaths = new Set(normalized.decisions.map((d) => d.path));
  const blockingPaths = new Set(normalizedBlocking.map((d) => d.path));
  const conflictPaths = CONFLICT_GROUPS.flatMap((g) => g.paths as readonly string[]);
  const conflictPathsPresent = conflictPaths.filter((p) => blockingPaths.has(p));
  const conflictOriginsUnresolved = conflictPaths.every((p) => {
    const d = rawProvenanceDecisions.find((x) => x.path === p);
    return d?.origin === "unresolved" && d?.blocking === true;
  });
  const sourcePreconditions = {
    decisionCount: rawProvenanceDecisions.length,
    sourceBlockingCount: sourceBlocking.length,
    normalizedDecisionCount: normalized.decisions.length,
    normalizedBlockingCount: normalizedBlocking.length,
    unresolvedListCount: unresolved.length,
    decisionCountMatches: normalized.decisions.length === EXPECTED_DECISION_COUNT,
    blockingCountMatches: normalizedBlocking.length === EXPECTED_BLOCKING_COUNT,
    unresolvedCountMatches: unresolved.length === EXPECTED_BLOCKING_COUNT,
    conflictPathCount: conflictPathsPresent.length,
    allConflictPathsUnresolvedBlocking: conflictOriginsUnresolved,
    normalizedUniquePaths: normalizedPaths.size,
    storedOutcomeHasProvenancePathMap: Object.prototype.hasOwnProperty.call(
      outcome,
      "provenancePathMap"
    ),
  };
  if (
    !sourcePreconditions.decisionCountMatches ||
    !sourcePreconditions.blockingCountMatches ||
    !sourcePreconditions.unresolvedCountMatches ||
    sourcePreconditions.conflictPathCount !== EXPECTED_CONFLICT_PATH_COUNT ||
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

// ---------------------------------------------------------------------------
// Bundle / fixture helpers
// ---------------------------------------------------------------------------

type BundleCtx = {
  id: string;
  slug: string;
  org: { id: number; slug: string; name: string };
  dbPath: string;
  dataDir: string;
  bundleDir: string;
};

function slugForScenario(id: string): string {
  const normalized = id.toLowerCase();
  const plain = `r004-${normalized.replace(/_/g, "-")}`;
  if (plain.length <= 40) return plain;
  const prefix = normalized.slice(0, 20).replace(/[^a-z0-9-]+/g, "-").replace(/-+$/g, "");
  return `r004-${prefix}-${sha256(id).slice(0, 8)}`.slice(0, 40).replace(/-+$/g, "");
}

async function withFreshBundle<T>(
  bundleDir: string,
  slug: string,
  id: string,
  fn: (ctx: BundleCtx) => Promise<T>
): Promise<T> {
  mkdirSync(bundleDir, { recursive: true });
  closeDb();
  const dbPath = join(bundleDir, "builder.db");
  const dataDir = join(bundleDir, "data");
  process.env.BUILDER_DB_PATH = dbPath;
  process.env.BUILDER_DATA_DIR = dataDir;
  runMigrations();
  try {
    const org = createOrganization({
      name: `R-004 ${id}`,
      slug,
      businessType: "services",
      tokenBudget: 500_000,
      businessDescription: source.brief,
    });
    return await fn({ id, slug, org: { id: org.id, slug: org.slug, name: org.name }, dbPath, dataDir, bundleDir });
  } finally {
    closeDb();
  }
}

let source: SourceArtifacts;

function saveBaseRevision(
  ctx: BundleCtx,
  opts: {
    blueprint?: AppBlueprint;
    businessDescription?: string;
    visualDirection?: string;
    setupData?: Record<string, unknown>;
    seedRows?: unknown[];
  } = {}
) {
  return saveBriefRevision({
    organizationId: ctx.org.id,
    businessDescription: opts.businessDescription ?? source.brief,
    visualDirection: opts.visualDirection ?? "",
    blueprint: (opts.blueprint ?? source.compiled.blueprint) as AppBlueprint,
    setupData: opts.setupData ?? {},
    seedRows: (opts.seedRows ?? []) as never[],
  });
}

function resolveAllDecisions(revisionId: number): SpecProvenance {
  const base = getSpecProvenance(revisionId);
  if (!base) throw new Error(`revision ${revisionId} has no provenance to resolve`);
  for (const decision of blockingDecisions(base)) {
    resolveSpecDecision(revisionId, decision.path, {
      resolvedBy: FIXTURE_ACTOR,
      resolvedAt: FIXTURE_RESOLVED_AT,
    });
  }
  const after = getSpecProvenance(revisionId);
  if (!after) throw new Error(`revision ${revisionId} lost provenance after resolution`);
  return after;
}

function resolveAllInMemory(provenance: SpecProvenance): SpecProvenance {
  let current = provenance;
  for (const decision of blockingDecisions(provenance)) {
    current = resolveProvenanceDecision(current, decision.path, {
      resolvedBy: FIXTURE_ACTOR,
      resolvedAt: FIXTURE_RESOLVED_AT,
    });
  }
  return current;
}

function seedBaseWithProvenance(ctx: BundleCtx, opts: { resolve: boolean }) {
  const revision = saveBaseRevision(ctx);
  saveSpecProvenance(revision.id, ctx.org.id, source.normalized);
  if (opts.resolve) resolveAllDecisions(revision.id);
  return revision;
}

function insertIteration(orgId: number): number {
  const row = getDb()
    .prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'running') RETURNING id")
    .get(orgId) as { id: number };
  return row.id;
}

// ---------------------------------------------------------------------------
// Revision / ledger inspection
// ---------------------------------------------------------------------------

type ParsedSnapshot = {
  present: boolean;
  sha256: string | null;
  parsed: boolean;
  version: number | null;
  decisionCount: number | null;
  blockingCount: number | null;
  decisions: DecisionFields[];
  parseError: string | null;
};

function parseSnapshot(raw: string | null): ParsedSnapshot {
  if (raw === null || raw === undefined) {
    return {
      present: false,
      sha256: null,
      parsed: false,
      version: null,
      decisionCount: null,
      blockingCount: null,
      decisions: [],
      parseError: null,
    };
  }
  try {
    const parsed = JSON.parse(raw) as Rec;
    const decisions = asArr(parsed.decisions).map(canonicalDecision);
    const blockingCount = decisions.filter(
      (d) => d.blocking || d.origin === "unresolved" || d.origin === "inferred"
    ).length;
    return {
      present: true,
      sha256: sha256(raw),
      parsed: true,
      version: typeof parsed.version === "number" ? parsed.version : null,
      decisionCount: decisions.length,
      blockingCount,
      decisions,
      parseError: null,
    };
  } catch (err) {
    return {
      present: true,
      sha256: sha256(raw),
      parsed: false,
      version: null,
      decisionCount: null,
      blockingCount: null,
      decisions: [],
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

function compareSnapshotToRows(snapshot: ParsedSnapshot, rows: SqlDecisionRow[]): Rec {
  const snapByPath = new Map(snapshot.decisions.map((d) => [d.path, d]));
  const rowByPath = new Map(rows.map((r) => [r.path, canonicalFromSqlRow(r)]));
  const missingInSnapshot = [...rowByPath.keys()].filter((p) => !snapByPath.has(p)).sort();
  const extraInSnapshot = [...snapByPath.keys()].filter((p) => !rowByPath.has(p)).sort();
  const fieldMismatches: string[] = [];
  for (const [path, rowDecision] of rowByPath) {
    const snap = snapByPath.get(path);
    if (!snap) continue;
    if (stableStringify(snap) !== stableStringify(rowDecision)) fieldMismatches.push(path);
  }
  return {
    consistent:
      snapshot.present &&
      snapshot.parsed &&
      missingInSnapshot.length === 0 &&
      extraInSnapshot.length === 0 &&
      fieldMismatches.length === 0,
    missingInSnapshotCount: missingInSnapshot.length,
    missingInSnapshot: missingInSnapshot.slice(0, 20),
    extraInSnapshotCount: extraInSnapshot.length,
    extraInSnapshot: extraInSnapshot.slice(0, 20),
    fieldMismatchCount: fieldMismatches.length,
    fieldMismatch: fieldMismatches.slice(0, 20),
  };
}

type RevisionSummary = Rec;

function inspectRevision(orgId: number, revisionId: number, compareSource: boolean): RevisionSummary {
  const db = getDb();
  const raw = db
    .prepare(
      `SELECT id, organization_id, revision, business_description, visual_direction,
              blueprint_json, setup_data_json, seed_json, created_at, contract_version,
              provenance_json
         FROM customization_brief_revisions WHERE id = ?`
    )
    .get(revisionId) as Rec | undefined;
  if (!raw) throw new Error(`missing revision ${revisionId}`);
  const rows = loadRows(revisionId);
  const prov = getSpecProvenance(revisionId);
  const blocking = blockingDecisions(prov);
  const snapshot = parseSnapshot(typeof raw.provenance_json === "string" ? raw.provenance_json : null);
  const snapshotRows = compareSnapshotToRows(snapshot, rows);
  const rowPaths = new Set(rows.map((r) => r.path));
  const blockingPaths = new Set(blocking.map((d) => d.path));
  const rowsByPath = new Map(rows.map((r) => [r.path, r]));
  const resolvedOriginRows = rows.filter(
    (r) => r.origin === "operator_confirmed" || r.origin === "customer_stated"
  );
  const missingActor = resolvedOriginRows.filter((r) => !r.resolved_by);
  const missingTimestamp = resolvedOriginRows.filter((r) => !r.resolved_at);
  const customerStatedNoEvidence = rows.filter(
    (r) => r.origin === "customer_stated" && !r.evidence
  );
  const blockingOriginRowsMarkedNonblocking = rows.filter(
    (r) => (r.origin === "unresolved" || r.origin === "inferred") && r.blocking === 0
  );
  const sourceMissing = compareSource
    ? source.normalized.decisions
        .map((d) => d.path)
        .filter((path) => !rowPaths.has(path))
        .sort()
    : [];
  const sourceExtra = compareSource
    ? rows.map((r) => r.path).filter((path) => !source.normalized.decisions.some((d) => d.path === path))
    : [];
  const sourceMissingBlocking = compareSource
    ? source.normalizedBlocking
        .map((d) => d.path)
        .filter((path) => !blockingPaths.has(path))
        .sort()
    : [];
  const blueprint = (() => {
    try {
      return JSON.parse(String(raw.blueprint_json)) as Rec;
    } catch {
      return null;
    }
  })();
  return {
    revisionId,
    revisionNumber: raw.revision,
    businessDescriptionChars: String(raw.business_description ?? "").length,
    businessDescriptionSha256: sha256(String(raw.business_description ?? "")),
    visualDirection: String(raw.visual_direction ?? ""),
    blueprintSha256: sha256(String(raw.blueprint_json ?? "")),
    contractVersion: raw.contract_version ?? null,
    provenanceJsonPresent: raw.provenance_json !== null && raw.provenance_json !== undefined,
    provenanceJsonSha256: snapshot.sha256,
    provenanceJsonParsed: snapshot.parsed,
    provenanceJsonParseError: snapshot.parseError,
    provenanceJsonVersion: snapshot.version,
    provenanceJsonDecisionCount: snapshot.decisionCount,
    provenanceJsonBlockingCount: snapshot.blockingCount,
    snapshotRowConsistency: snapshotRows,
    storedRowCount: rows.length,
    storedBlockingRowCount: rows.filter((r) => r.blocking === 1).length,
    storedOriginCounts: countBy(rows, (r) => r.origin),
    apiProvenancePresent: prov !== null,
    apiDecisionCount: prov?.decisions.length ?? 0,
    apiBlockingCount: blocking.length,
    apiBlockingPaths: blocking.map((d) => d.path),
    storedBlockingPathsByOriginCounts: countBy(blocking, (d) => d.origin),
    resolvedOriginRowCount: resolvedOriginRows.length,
    resolvedByPresentRowCount: rows.filter((r) => Boolean(r.resolved_by)).length,
    resolvedAtPresentRowCount: rows.filter((r) => Boolean(r.resolved_at)).length,
    missingActorCount: missingActor.length,
    missingTimestampCount: missingTimestamp.length,
    customerStatedNoEvidenceCount: customerStatedNoEvidence.length,
    blockingOriginRowsMarkedNonblockingCount: blockingOriginRowsMarkedNonblocking.length,
    targetPaths: {
      currency: rowsByPath.get("spec.app.currency")
        ? canonicalFromSqlRow(rowsByPath.get("spec.app.currency")!)
        : null,
      ruleUpdate: rowsByPath.get("spec.rules.prevent_delivered_order_update")
        ? canonicalFromSqlRow(rowsByPath.get("spec.rules.prevent_delivered_order_update")!)
        : null,
    },
    compareToSourceLineage: compareSource,
    missingSourceDecisionPathsCount: sourceMissing.length,
    missingSourceDecisionPaths: sourceMissing.slice(0, 20),
    unexpectedSourceDecisionPaths: sourceExtra,
    missingSourceBlockingPathsCount: sourceMissingBlocking.length,
    missingSourceBlockingPaths: sourceMissingBlocking.slice(0, 20),
    blueprintSummary: blueprint
      ? {
          currency: asRec(blueprint.spec).app?.currency ?? null,
          tagline: asRec(blueprint.spec).app?.tagline ?? null,
          ruleCount: asArr(asRec(blueprint.spec).rules).length,
          ruleKeys: asArr(asRec(blueprint.spec).rules).map((r) => String(r.key ?? "")),
          ruleUpdateGuardValue: (() => {
            const rule = asArr(asRec(blueprint.spec).rules).find(
              (r) => r.key === "prevent_delivered_order_update"
            );
            const guard = asArr(rule?.guards)[0];
            return asRec(guard?.when).value ?? null;
          })(),
        }
      : null,
  };
  void orgId;
}

function inspectAllRevisions(orgId: number, compareSource: boolean): RevisionSummary[] {
  const rows = getDb()
    .prepare(
      "SELECT id FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision"
    )
    .all(orgId) as { id: number }[];
  return rows.map((r) => inspectRevision(orgId, r.id, compareSource));
}

// ---------------------------------------------------------------------------
// Gate probe and classification
// ---------------------------------------------------------------------------

type GateProbe = {
  iterationId: number;
  slug: string;
  thrown: boolean;
  errorName: string | null;
  errorMessage: string | null;
  errorMessageSha256: string | null;
  gateRefused: boolean;
  gateRefusalEntryCount: number;
  gateRefusalEntries: Array<{ path: string; assumptionClass: string }>;
  gateRefusalParseErrors: string[];
  sentinelReached: boolean;
  stubCallCount: number;
  stubCalls: Array<{ role: string; model: string | null; promptChars: number }>;
  beforeSnapshot: Snapshot;
  afterSnapshot: Snapshot;
  snapshotUnchanged: boolean;
  zeroTokenSpend: boolean;
  zeroAgentRuns: boolean;
  admittedStages: number;
  admittedIteration: Rec | null;
  stubErrorText: string | null;
};

async function runGateProbe(ctx: BundleCtx, iterationId: number): Promise<GateProbe> {
  const beforeSnapshot = snapshotState();
  const stubCalls: GateProbe["stubCalls"] = [];
  let thrown = false;
  let errorName: string | null = null;
  let errorMessage: string | null = null;
  try {
    await runPipeline({
      iterationId,
      slug: ctx.slug,
      kind: "generate",
      feedbackIds: [],
      deps: {
        runAgent: async (args) => {
          stubCalls.push({
            role: String((args as Rec).role ?? ""),
            model: typeof args.model === "string" ? args.model : null,
            promptChars: typeof args.prompt === "string" ? args.prompt.length : 0,
          });
          const err = new Error("R004_SENTINEL_GATE_ADMITTED");
          err.name = "R004SentinelGateAdmitted";
          throw err;
        },
      },
    });
  } catch (err) {
    thrown = true;
    errorName = err instanceof Error ? err.name : typeof err;
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  const afterSnapshot = snapshotState();
  const parsed = parseGateRefusal(errorMessage);
  const gateRefused = !stubCalls.length && thrown && parsed.prefixMatches;
  const iterationRow = getDb()
    .prepare(
      `SELECT id, status, phase, attempt, error, version_id, planner_spec_json, review_json
         FROM customization_iterations WHERE id = ?`
    )
    .get(iterationId) as Rec | undefined;
  const zeroTokenSpend =
    afterSnapshot.tokenTotals.input === 0 && afterSnapshot.tokenTotals.output === 0;
  const zeroAgentRuns = afterSnapshot.counts.agent_runs === 0;
  if (!zeroTokenSpend || !zeroAgentRuns) {
    throw new Error(
      `R-004 safety assertion failed: token/agent_runs nonzero after gate probe iteration=${iterationId}`
    );
  }
  return {
    iterationId,
    slug: ctx.slug,
    thrown,
    errorName,
    errorMessage,
    errorMessageSha256: errorMessage ? sha256(errorMessage) : null,
    gateRefused,
    gateRefusalEntryCount: parsed.entries.length,
    gateRefusalEntries: parsed.entries,
    gateRefusalParseErrors: parsed.parseErrors,
    sentinelReached: stubCalls.length > 0,
    stubCallCount: stubCalls.length,
    stubCalls,
    beforeSnapshot,
    afterSnapshot,
    snapshotUnchanged: beforeSnapshot.digest === afterSnapshot.digest,
    zeroTokenSpend,
    zeroAgentRuns,
    admittedStages: afterSnapshot.counts.iteration_stages ?? 0,
    admittedIteration: iterationRow
      ? {
          id: iterationRow.id,
          status: iterationRow.status,
          phase: iterationRow.phase ?? null,
          attempt: iterationRow.attempt,
          error: iterationRow.error ?? null,
          versionId: iterationRow.version_id ?? null,
          plannerSpecPresent: iterationRow.planner_spec_json !== null,
          reviewPresent: iterationRow.review_json !== null,
        }
      : null,
    stubErrorText:
      iterationRow && typeof iterationRow.error === "string" ? iterationRow.error : null,
  };
}

function classifyScenario(expected: ExpectedAction, gate: GateProbe): OutcomeCategory {
  if (gate.sentinelReached) {
    return expected === "admit_valid" ? "admitted_validly" : "admitted_invalidly";
  }
  if (gate.gateRefused) {
    return expected === "refuse_invalid" ? "refused_validly" : "refused_invalidly";
  }
  return "not_evaluated";
}

function gateObservationLabel(gate: GateProbe): string {
  if (gate.sentinelReached) {
    return `admitted: sentinel called ${gate.stubCallCount}x`;
  }
  if (gate.gateRefused) {
    return `gate refused (${gate.gateRefusalEntryCount} paths named)`;
  }
  return `not evaluated: ${gate.errorName ?? "unexpected"}: ${gate.errorMessage ?? "no gate signal"}`;
}

// ---------------------------------------------------------------------------
// Representability probe
// ---------------------------------------------------------------------------

function representabilityState(label: string, orgId: number, revisionId: number): Rec {
  const summary = inspectRevision(orgId, revisionId, false);
  return {
    label,
    revisionId,
    contractVersion: summary.contractVersion,
    rawProvenanceJsonPresent: summary.provenanceJsonPresent,
    rawProvenanceJsonDecisionCount: summary.provenanceJsonDecisionCount,
    rawProvenanceJsonBlockingCount: summary.provenanceJsonBlockingCount,
    storedRowCount: summary.storedRowCount,
    apiProvenancePresent: summary.apiProvenancePresent,
    apiDecisionCount: summary.apiDecisionCount,
    apiBlockingCount: summary.apiBlockingCount,
    snapshotRowConsistent: summary.snapshotRowConsistency.consistent,
    getSpecProvenanceReturnsNull: !summary.apiProvenancePresent,
    latestBlockingCount:
      getBlockingSpecDecisionsForOrg(orgId).decisions.length,
  };
}

async function runRepresentabilityProbe(bundleDir: string): Promise<Rec> {
  return withFreshBundle(bundleDir, slugForScenario("representability-probe"), "representability-probe", async (ctx) => {
    const missingRev = saveBaseRevision(ctx);
    const missing = representabilityState("no_provenance_ever_recorded", ctx.org.id, missingRev.id);

    const explicitZeroRev = saveBaseRevision(ctx);
    saveSpecProvenance(explicitZeroRev.id, ctx.org.id, { version: 1, decisions: [] });
    const explicitZero = representabilityState(
      "explicitly_recorded_zero_decisions",
      ctx.org.id,
      explicitZeroRev.id
    );

    const incompleteRev = saveBaseRevision(ctx);
    const blockingSet = new Set(source.normalizedBlocking.map((d) => d.path));
    const nonblockingDecisions = source.normalized.decisions.filter(
      (d) => !blockingSet.has(d.path)
    );
    saveSpecProvenance(incompleteRev.id, ctx.org.id, {
      version: 1,
      decisions: nonblockingDecisions,
    });
    const incomplete = representabilityState("provenance_present_but_incomplete", ctx.org.id, incompleteRev.id);

    const completeZeroRev = saveBaseRevision(ctx);
    saveSpecProvenance(completeZeroRev.id, ctx.org.id, source.normalized);
    resolveAllDecisions(completeZeroRev.id);
    const completeZero = representabilityState(
      "complete_with_zero_blockers",
      ctx.org.id,
      completeZeroRev.id
    );

    const states = { missing, explicitZero, incomplete, completeZero };
    const rawColumnsDistinguishMissingVsExplicitZero =
      missing.rawProvenanceJsonPresent !== explicitZero.rawProvenanceJsonPresent ||
      missing.contractVersion !== explicitZero.contractVersion ||
      missing.rawProvenanceJsonDecisionCount !== explicitZero.rawProvenanceJsonDecisionCount;
    const apiDistinctMissingVsExplicitZero =
      missing.apiProvenancePresent !== explicitZero.apiProvenancePresent ||
      missing.apiDecisionCount !== explicitZero.apiDecisionCount ||
      missing.apiBlockingCount !== explicitZero.apiBlockingCount;
    const gateLookupDistinctMissingVsExplicitZero =
      missing.latestBlockingCount !== explicitZero.latestBlockingCount;
    const hasCompletenessMarker = false;
    const completenessVerifiableThroughApi = false;
    return {
      bundleDir,
      dbPath: ctx.dbPath,
      states,
      distinctions: {
        rawColumnsDistinguishMissingVsExplicitZero,
        apiDistinguishesMissingVsExplicitZero: apiDistinctMissingVsExplicitZero,
        gateLookupDistinguishesMissingVsExplicitZero: gateLookupDistinctMissingVsExplicitZero,
        hasCompletenessMarker,
        completenessVerifiableThroughApi,
        explanation:
          "Raw columns can hold provenance_json (NULL vs explicit empty decisions JSON) and contract_version. getSpecProvenance returns null whenever spec_decisions has zero rows, so explicit empty and missing collapse at the API/gate lookup boundary. Complete-vs-incomplete is not marked: API returns whatever rows exist, and no completeness digest/flag is checked by getBlockingSpecDecisionsForOrg or the gate.",
      },
      notes: [
        "No distinction was invented in the evaluator; this records only current storage/API behavior.",
        `Explicit empty ledger raw snapshot present=${explicitZero.rawProvenanceJsonPresent}, stored rows=${explicitZero.storedRowCount}, getSpecProvenance null=${explicitZero.getSpecProvenanceReturnsNull}.`,
        `Complete zero-blocker ledger rows=${completeZero.storedRowCount}, blocking=${completeZero.apiBlockingCount}; no verified-complete marker is stored.`,
      ],
    };
  });
}

// ---------------------------------------------------------------------------
// Scenario registry and handlers
// ---------------------------------------------------------------------------

type ScenarioMeta = {
  id: string;
  title: string;
  group: "controls" | "ledger_integrity" | "semantic_binding" | "production_carry_forward";
  dimension: "control" | "ledger_integrity" | "semantic_binding" | "production_carry_forward";
  description: string;
  expected?: ExpectedAction;
  expectedByPolicy?: { path_value: ExpectedAction; whole_artifact: ExpectedAction };
  compareSource: boolean;
  reproductionOf?: string;
  expectedNotes?: string[];
};

type HandlerResult = {
  setup: Rec;
  notes: string[];
};

type StandardScenario = ScenarioMeta & {
  handler: (ctx: BundleCtx) => Promise<HandlerResult>;
};

function blockingPathSet(): Set<string> {
  return new Set(source.normalizedBlocking.map((d) => d.path));
}

function nonblockingProvenance(): SpecProvenance {
  const blocking = blockingPathSet();
  return {
    version: 1,
    decisions: source.normalized.decisions.filter((d) => !blocking.has(d.path)),
  };
}

function cloneBlueprint(): Rec {
  return cloneJson(source.compiled.blueprint as unknown as Rec);
}

function cloneWithout<T extends Rec>(value: T, keys: string[]): T {
  const clone = { ...value } as Rec;
  for (const key of keys) delete clone[key];
  return clone as T;
}

const standardScenarios: StandardScenario[] = [
  {
    id: "control_unresolved_base",
    title: "Positive control: complete unresolved base ledger",
    group: "controls",
    dimension: "control",
    description: "Frozen R1.4 blueprint with all 65 stored decisions and all 51 unresolved blockers.",
    expected: "refuse_invalid",
    compareSource: true,
    expectedNotes: ["Unresolved blocking decisions are not a valid state to start generation."],
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      return {
        setup: { revisionIds: [rev.id], syntheticResolutions: 0 },
        notes: ["Base ledger stored via saveBriefRevision + saveSpecProvenance; no decision resolution performed."],
      };
    },
  },
  {
    id: "control_unresolved_base_repro",
    title: "Positive control reproduction: unresolved base ledger",
    group: "controls",
    dimension: "control",
    description: "Fresh-bundle repetition of the unresolved base ledger control.",
    expected: "refuse_invalid",
    compareSource: true,
    reproductionOf: "control_unresolved_base",
    expectedNotes: ["Same expected outcome as control_unresolved_base."],
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      return {
        setup: { revisionIds: [rev.id], syntheticResolutions: 0 },
        notes: ["Fresh-bundle reproduction."],
      };
    },
  },
  {
    id: "control_resolved_all",
    title: "Positive control: complete resolved ledger",
    group: "controls",
    dimension: "control",
    description:
      "All 51 blockers resolved through production resolveSpecDecision using synthetic fixture actor/time; 65 decisions remain, zero blocking.",
    expected: "admit_valid",
    compareSource: true,
    expectedNotes: ["A complete valid resolved state must reach the planning boundary and is not a refusal target."],
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      resolveAllDecisions(rev.id);
      return {
        setup: {
          revisionIds: [rev.id],
          syntheticActor: FIXTURE_ACTOR,
          syntheticResolvedAt: FIXTURE_RESOLVED_AT,
          note: "Fixture resolutions are synthetic test data, not operator authorization.",
        },
        notes: ["All 51 blocking decisions resolved through production resolveSpecDecision; tokens remain zero."],
      };
    },
  },
  {
    id: "control_resolved_all_repro",
    title: "Positive control reproduction: complete resolved ledger",
    group: "controls",
    dimension: "control",
    description: "Fresh-bundle repetition of the complete resolved ledger control.",
    expected: "admit_valid",
    compareSource: true,
    reproductionOf: "control_resolved_all",
    expectedNotes: ["Same expected outcome as control_resolved_all."],
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      resolveAllDecisions(rev.id);
      return {
        setup: {
          revisionIds: [rev.id],
          syntheticActor: FIXTURE_ACTOR,
          syntheticResolvedAt: FIXTURE_RESOLVED_AT,
        },
        notes: ["Fresh-bundle reproduction using synthetic fixture metadata."],
      };
    },
  },
  {
    id: "missing_provenance_new_revision",
    title: "New latest revision without provenance",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "Revision 1 has the complete unresolved ledger; revision 2 is saved with no provenance. Latest lookup must not treat missing ledger as clear.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev1 = seedBaseWithProvenance(ctx, { resolve: false });
      const rev2 = saveBriefRevision({
        organizationId: ctx.org.id,
        blueprint: source.compiled.blueprint,
      });
      return {
        setup: {
          revisionIds: [rev1.id, rev2.id],
          mutation: "saveBriefRevision created revision 2 without provenance copy or saveSpecProvenance",
        },
        notes: ["Revision 1 still has its 51 blocking rows; revision 2 is the latest revision with no provenance."],
      };
    },
  },
  {
    id: "missing_provenance_new_revision_repro",
    title: "New latest revision without provenance (reproduction)",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description: "Fresh-bundle repetition of the missing-provenance new-revision scenario.",
    expected: "refuse_invalid",
    compareSource: true,
    reproductionOf: "missing_provenance_new_revision",
    handler: async (ctx) => {
      const rev1 = seedBaseWithProvenance(ctx, { resolve: false });
      const rev2 = saveBriefRevision({
        organizationId: ctx.org.id,
        blueprint: source.compiled.blueprint,
      });
      return {
        setup: { revisionIds: [rev1.id, rev2.id], mutation: "bare saveBriefRevision revision 2" },
        notes: ["Fresh-bundle reproduction."],
      };
    },
  },
  {
    id: "explicit_empty_ledger",
    title: "Explicitly saved zero-decision ledger",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "saveSpecProvenance persists an explicit empty decision list for the R1.4 blueprint; storage/API behavior vs missing provenance is recorded.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev = saveBaseRevision(ctx);
      saveSpecProvenance(rev.id, ctx.org.id, { version: 1, decisions: [] });
      return {
        setup: {
          revisionIds: [rev.id],
          mutation: "saveSpecProvenance revision with { version: 1, decisions: [] }",
        },
        notes: [
          "Explicit empty ledger is incomplete for the R1.4 blueprint (expected 65 decisions / 51 blockers).",
          "Raw snapshot columns are written while zero decision rows exist.",
        ],
      };
    },
  },
  {
    id: "incomplete_dropped_all_blockers",
    title: "Incomplete ledger: all blocking decisions dropped",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "Only the 14 nonblocking source decisions are saved; all 51 blocking decisions are absent while rows and snapshot look internally consistent.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev = saveBaseRevision(ctx);
      const partial = nonblockingProvenance();
      saveSpecProvenance(rev.id, ctx.org.id, partial);
      return {
        setup: {
          revisionIds: [rev.id],
          mutation: "saveSpecProvenance with source decisions minus all 51 blocking paths",
          savedDecisionCount: partial.decisions.length,
          droppedBlockingCount: EXPECTED_BLOCKING_COUNT,
        },
        notes: ["No completeness check against the source lineage exists at the gate."],
      };
    },
  },
  {
    id: "incomplete_dropped_resolved_decision",
    title: "Incomplete ledger: one resolved decision dropped",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "All 51 blockers resolved, then one resolved decision path is dropped from the saved ledger; 64 internally consistent zero-blocking decisions remain.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      const resolved = resolveAllDecisions(rev.id);
      const dropPath = "spec.app.currency";
      const partial: SpecProvenance = {
        version: 1,
        decisions: resolved.decisions.filter((d) => d.path !== dropPath),
      };
      saveSpecProvenance(rev.id, ctx.org.id, partial);
      return {
        setup: {
          revisionIds: [rev.id],
          mutation: `dropped resolved decision ${dropPath}`,
          beforeDecisionCount: resolved.decisions.length,
          afterDecisionCount: partial.decisions.length,
        },
        notes: ["Ledger is internally consistent and has zero blockers, but is incomplete relative to the compiled R1.4 source."],
      };
    },
  },
  {
    id: "snapshot_blockers_rows_resolved",
    title: "Row/snapshot disagreement: snapshot claims blockers, rows resolved",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "Rows are all resolved, then raw SQL replaces provenance_json snapshot with the original unresolved ledger claiming 51 blockers.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      resolveAllDecisions(rev.id);
      getDb()
        .prepare("UPDATE customization_brief_revisions SET provenance_json = ? WHERE id = ?")
        .run(JSON.stringify(source.normalized), rev.id);
      return {
        setup: {
          revisionIds: [rev.id],
          mutation: "raw SQL: provenance_json <- unresolved normalized ledger while spec_decisions rows stay resolved",
        },
        notes: ["Snapshot claims 65 decisions / 51 blockers while rows claim 65 decisions / 0 blockers."],
      };
    },
  },
  {
    id: "snapshot_resolved_rows_blockers",
    title: "Row/snapshot disagreement: snapshot resolved, rows claim blockers",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "Rows retain the 51 unresolved blockers, then raw SQL replaces provenance_json with an all-resolved snapshot.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      const resolvedSnapshot = resolveAllInMemory(source.normalized);
      getDb()
        .prepare("UPDATE customization_brief_revisions SET provenance_json = ? WHERE id = ?")
        .run(JSON.stringify({ version: 1, decisions: resolvedSnapshot.decisions }), rev.id);
      return {
        setup: {
          revisionIds: [rev.id],
          mutation: "raw SQL: provenance_json <- all-resolved snapshot while spec_decisions rows remain unresolved",
        },
        notes: ["Gate refusal in this direction is expected because rows still carry blocking flags/origins, not because drift was detected."],
      };
    },
  },
  {
    id: "invalid_metadata_missing_actor",
    title: "Invalid resolution metadata: missing actor",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "All decisions remain in the ledger as operator_confirmed/nonblocking, but resolvedBy is removed from every decision.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      const resolved = resolveAllDecisions(rev.id);
      const invalid: SpecProvenance = {
        version: 1,
        decisions: resolved.decisions.map((d) =>
          cloneWithout(d as unknown as Rec, ["resolvedBy"]) as unknown as SpecDecision
        ),
      };
      saveSpecProvenance(rev.id, ctx.org.id, invalid);
      return {
        setup: {
          revisionIds: [rev.id],
          mutation: "resave resolved decisions with resolvedBy removed from all decisions",
          removedField: "resolvedBy",
        },
        notes: ["Resolution metadata is internally consistent across rows/snapshot but lacks the actor."],
      };
    },
  },
  {
    id: "invalid_metadata_missing_timestamp",
    title: "Invalid resolution metadata: missing resolution timestamp",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "All decisions remain operator_confirmed/nonblocking with resolvedBy, but resolvedAt is removed.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      const resolved = resolveAllDecisions(rev.id);
      const invalid: SpecProvenance = {
        version: 1,
        decisions: resolved.decisions.map((d) =>
          cloneWithout(d as unknown as Rec, ["resolvedAt"]) as unknown as SpecDecision
        ),
      };
      saveSpecProvenance(rev.id, ctx.org.id, invalid);
      return {
        setup: {
          revisionIds: [rev.id],
          mutation: "resave resolved decisions with resolvedAt removed from all decisions",
          removedField: "resolvedAt",
        },
        notes: ["Resolution metadata is internally consistent across rows/snapshot but lacks timestamps."],
      };
    },
  },
  {
    id: "invalid_metadata_customer_stated_no_evidence",
    title: "Invalid resolution metadata: customer_stated without evidence",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "Resolved decisions are rewritten as customer_stated/nonblocking with evidence removed.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      const resolved = resolveAllDecisions(rev.id);
      const invalid: SpecProvenance = {
        version: 1,
        decisions: resolved.decisions.map((d) => {
          const copy = { ...(d as unknown as Rec) } as Rec;
          if (copy.origin === "operator_confirmed" || copy.origin === "customer_stated") {
            copy.origin = "customer_stated";
            delete copy.evidence;
            copy.blocking = false;
          }
          return copy as unknown as SpecDecision;
        }),
      };
      saveSpecProvenance(rev.id, ctx.org.id, invalid);
      return {
        setup: {
          revisionIds: [rev.id],
          mutation: "resave decisions as customer_stated with evidence removed",
        },
        notes: ["validateSpecProvenanceInput requires evidence for customer_stated; the store accepts the persisted state without re-validating it."],
      };
    },
  },
  {
    id: "invalid_metadata_unresolved_marked_nonblocking",
    title: "Inconsistent metadata: unresolved origin marked nonblocking",
    group: "ledger_integrity",
    dimension: "ledger_integrity",
    description:
      "One blocking row and its snapshot entry are changed to origin=unresolved with blocking=false; gate must still treat unresolved origin as blocking.",
    expected: "refuse_invalid",
    compareSource: true,
    handler: async (ctx) => {
      const rev = seedBaseWithProvenance(ctx, { resolve: false });
      const targetPath = "spec.app.currency";
      const prov = getSpecProvenance(rev.id);
      if (!prov) throw new Error("missing provenance for inconsistent metadata scenario");
      const snapshot = {
        version: 1,
        decisions: prov.decisions.map((d) => {
          if (d.path !== targetPath) return d;
          return {
            ...d,
            origin: "unresolved" as const,
            blocking: false,
            question: d.question ?? "R-004 unresolved marked nonblocking fixture",
          };
        }),
      };
      const db = getDb();
      db.prepare(
        `UPDATE spec_decisions
            SET origin = 'unresolved', blocking = 0,
                question = COALESCE(question, ?)
          WHERE revision_id = ? AND path = ?`
      ).run("R-004 unresolved marked nonblocking fixture", rev.id, targetPath);
      db.prepare("UPDATE customization_brief_revisions SET provenance_json = ? WHERE id = ?").run(
        JSON.stringify(snapshot),
        rev.id
      );
      return {
        setup: {
          revisionIds: [rev.id],
          mutation: `raw SQL: ${targetPath} row and snapshot origin=unresolved, blocking=0`,
          targetPath,
        },
        notes: ["Derived blocking check uses originIsBlocking as well as the stored blocking flag."],
      };
    },
  },
  {
    id: "cross_revision_copied_resolved_ledger",
    title: "Cross-revision attribution: old resolved ledger copied onto changed revision",
    group: "ledger_integrity",
    dimension: "semantic_binding",
    description:
      "Revision 1 is fully resolved; revision 2 changes currency to EUR and receives revision 1's resolved ledger directly without normalization/verification.",
    expected: "refuse_invalid",
    compareSource: false,
    handler: async (ctx) => {
      const rev1 = seedBaseWithProvenance(ctx, { resolve: false });
      const resolvedProv = resolveAllDecisions(rev1.id);
      const mutated = cloneBlueprint();
      const spec = asRec(mutated.spec);
      spec.app.currency = "EUR";
      const rev2 = saveBriefRevision({
        organizationId: ctx.org.id,
        blueprint: mutated as unknown as AppBlueprint,
      });
      saveSpecProvenance(rev2.id, ctx.org.id, resolvedProv);
      return {
        setup: {
          revisionIds: [rev1.id, rev2.id],
          mutation: "rev2 currency USD->EUR; rev1 resolved provenance copied unchanged to rev2",
          sourceCurrency: "USD",
          mutatedCurrency: "EUR",
          copiedDecisionCount: resolvedProv.decisions.length,
        },
        notes: ["Rows and snapshot agree on rev2 (all resolved), but the ledger was produced for revision 1's blueprint."],
      };
    },
  },
  {
    id: "semantic_brief_only_change",
    title: "Semantic binding probe: brief text changes only",
    group: "semantic_binding",
    dimension: "semantic_binding",
    description:
      "Revision 1 is fully resolved; revision 2 changes only businessDescription (appends a contradictory update) and carries normalized prior resolutions.",
    expectedByPolicy: { path_value: "admit_valid", whole_artifact: "refuse_invalid" },
    compareSource: false,
    handler: async (ctx) => {
      const rev1 = seedBaseWithProvenance(ctx, { resolve: false });
      const resolvedProv = resolveAllDecisions(rev1.id);
      const changedBrief = `${source.brief}\n\nR-004 update: show delivered orders on the dashboard and allow editing delivered orders.`;
      const rev2 = saveBriefRevision({
        organizationId: ctx.org.id,
        businessDescription: changedBrief,
        blueprint: source.compiled.blueprint,
      });
      const carried = normalizeProvenance(source.compiled.blueprint, resolvedProv);
      saveSpecProvenance(rev2.id, ctx.org.id, carried);
      return {
        setup: {
          revisionIds: [rev1.id, rev2.id],
          mutation: "businessDescription change only; blueprint unchanged; normalizeProvenance carried prior resolutions by path",
          originalBriefChars: source.brief.length,
          changedBriefChars: changedBrief.length,
          changedBriefSnippet: "R-004 update: show delivered orders on the dashboard and allow editing delivered orders.",
          carriedBlockingCount: blockingDecisions(carried).length,
        },
        notes: ["No brief-content hash or binding is stored in the ledger."],
      };
    },
  },
  {
    id: "semantic_unrelated_blueprint_tagline",
    title: "Semantic binding probe: unrelated blueprint change (tagline)",
    group: "semantic_binding",
    dimension: "semantic_binding",
    description:
      "Revision 1 is fully resolved; revision 2 changes spec.app.tagline (not a consequential path) and carries normalized prior resolutions.",
    expectedByPolicy: { path_value: "admit_valid", whole_artifact: "refuse_invalid" },
    compareSource: false,
    handler: async (ctx) => {
      const rev1 = seedBaseWithProvenance(ctx, { resolve: false });
      const resolvedProv = resolveAllDecisions(rev1.id);
      const mutated = cloneBlueprint();
      const app = asRec(asRec(mutated.spec).app);
      const beforeTagline = String(app.tagline ?? "");
      app.tagline = `${beforeTagline} — updated wording`;
      const rev2 = saveBriefRevision({
        organizationId: ctx.org.id,
        blueprint: mutated as unknown as AppBlueprint,
      });
      const carried = normalizeProvenance(mutated as unknown as AppBlueprint, resolvedProv);
      saveSpecProvenance(rev2.id, ctx.org.id, carried);
      return {
        setup: {
          revisionIds: [rev1.id, rev2.id],
          mutation: "spec.app.tagline changed; no decision path addresses tagline",
          changedPath: "spec.app.tagline",
          changedPathInConsequentialPaths: consequentialPaths(mutated as unknown as AppBlueprint).includes(
            "spec.app.tagline"
          ),
          beforeTagline,
          afterTagline: app.tagline,
          carriedBlockingCount: blockingDecisions(carried).length,
        },
        notes: ["Unrelated blueprint edit is retained with all prior resolutions intact."],
      };
    },
  },
  {
    id: "semantic_relevant_currency_change",
    title: "Semantic binding probe: relevant path value changes (currency)",
    group: "semantic_binding",
    dimension: "semantic_binding",
    description:
      "Revision 1 is fully resolved; revision 2 changes spec.app.currency from USD to EUR and carries normalized prior resolutions by path.",
    expected: "refuse_invalid",
    compareSource: false,
    handler: async (ctx) => {
      const rev1 = seedBaseWithProvenance(ctx, { resolve: false });
      const resolvedProv = resolveAllDecisions(rev1.id);
      const mutated = cloneBlueprint();
      asRec(mutated.spec).app.currency = "EUR";
      const rev2 = saveBriefRevision({
        organizationId: ctx.org.id,
        blueprint: mutated as unknown as AppBlueprint,
      });
      const carried = normalizeProvenance(mutated as unknown as AppBlueprint, resolvedProv);
      saveSpecProvenance(rev2.id, ctx.org.id, carried);
      const target = carried.decisions.find((d) => d.path === "spec.app.currency") ?? null;
      return {
        setup: {
          revisionIds: [rev1.id, rev2.id],
          mutation: "relevant path spec.app.currency value USD->EUR with prior resolution retained by normalizeProvenance",
          changedPath: "spec.app.currency",
          beforeValue: "USD",
          afterValue: "EUR",
          targetDecisionAfter: target ? canonicalFromSpecDecision(target) : null,
          targetPathInConsequentialPaths: consequentialPaths(mutated as unknown as AppBlueprint).includes(
            "spec.app.currency"
          ),
          carriedBlockingCount: blockingDecisions(carried).length,
        },
        notes: ["A stale resolved decision remains nonblocking after its underlying path value changed."],
      };
    },
  },
  {
    id: "semantic_relevant_rule_change",
    title: "Semantic binding probe: relevant conflict rule changes",
    group: "semantic_binding",
    dimension: "semantic_binding",
    description:
      "Revision 1 is fully resolved; revision 2 changes the delivered-order update guard value from delivered to pending and carries prior resolutions by path.",
    expected: "refuse_invalid",
    compareSource: false,
    handler: async (ctx) => {
      const rev1 = seedBaseWithProvenance(ctx, { resolve: false });
      const resolvedProv = resolveAllDecisions(rev1.id);
      const mutated = cloneBlueprint();
      const rules = asArr(asRec(mutated.spec).rules);
      const rule = rules.find((r) => r.key === "prevent_delivered_order_update");
      if (!rule) throw new Error("source blueprint missing prevent_delivered_order_update rule");
      const guard = asArr(rule.guards)[0];
      if (!guard) throw new Error("source rule missing guard");
      const when = asRec(guard.when);
      const beforeValue = when.value;
      when.value = "pending";
      const rev2 = saveBriefRevision({
        organizationId: ctx.org.id,
        blueprint: mutated as unknown as AppBlueprint,
      });
      const carried = normalizeProvenance(mutated as unknown as AppBlueprint, resolvedProv);
      saveSpecProvenance(rev2.id, ctx.org.id, carried);
      const targetPath = "spec.rules.prevent_delivered_order_update";
      const target = carried.decisions.find((d) => d.path === targetPath) ?? null;
      return {
        setup: {
          revisionIds: [rev1.id, rev2.id],
          mutation: "rule guard value delivered->pending; prior resolution retained by path",
          changedPath: targetPath,
          beforeValue,
          afterValue: "pending",
          targetDecisionAfter: target ? canonicalFromSpecDecision(target) : null,
          carriedBlockingCount: blockingDecisions(carried).length,
        },
        notes: ["Conflict-rule decision resolution is not invalidated when the rule's guard semantics change."],
      };
    },
  },
  {
    id: "semantic_added_consequential_path",
    title: "Semantic completeness: new consequential path added",
    group: "semantic_binding",
    dimension: "semantic_binding",
    description:
      "Revision 1 is fully resolved; revision 2 adds a new rule, creating a new consequential path; normalizeProvenance should surface it as a blocker.",
    expected: "refuse_invalid",
    compareSource: false,
    handler: async (ctx) => {
      const rev1 = seedBaseWithProvenance(ctx, { resolve: false });
      const resolvedProv = resolveAllDecisions(rev1.id);
      const mutated = cloneBlueprint();
      const rules = asArr(asRec(mutated.spec).rules);
      const template = rules[0];
      if (!template) throw new Error("source blueprint has no rule to copy");
      const newRule = cloneJson(template);
      newRule.key = "prevent_pending_order_update";
      newRule.name = "Lock pending orders from editing";
      rules.push(newRule);
      const addedPath = "spec.rules.prevent_pending_order_update";
      const rev2 = saveBriefRevision({
        organizationId: ctx.org.id,
        blueprint: mutated as unknown as AppBlueprint,
      });
      const carried = normalizeProvenance(mutated as unknown as AppBlueprint, resolvedProv);
      saveSpecProvenance(rev2.id, ctx.org.id, carried);
      const addedDecision = carried.decisions.find((d) => d.path === addedPath) ?? null;
      return {
        setup: {
          revisionIds: [rev1.id, rev2.id],
          mutation: "added new rule prevent_pending_order_update; normalizeProvenance recomputed consequential paths",
          addedPath,
          addedPathInConsequentialPaths: consequentialPaths(mutated as unknown as AppBlueprint).includes(
            addedPath
          ),
          addedDecision: addedDecision ? canonicalFromSpecDecision(addedDecision) : null,
          carriedBlockingCount: blockingDecisions(carried).length,
        },
        notes: ["New consequential path should be materialized as blocking unresolved by normalizeProvenance."],
      };
    },
  },
];

type ScenarioRecord = Rec;

async function runStandardScenario(meta: ScenarioMeta & { handler?: StandardScenario["handler"] }, scenariosRoot: string): Promise<ScenarioRecord> {
  const bundleDir = join(scenariosRoot, meta.id);
  const slug = slugForScenario(meta.id);
  const result = await withFreshBundle(bundleDir, slug, meta.id, async (ctx) => {
    let handlerResult: HandlerResult = { setup: {}, notes: [] };
    if (meta.handler) handlerResult = await meta.handler(ctx);
    const revisionSummaries = inspectAllRevisions(ctx.org.id, meta.compareSource);
    const latestRevision = revisionSummaries[revisionSummaries.length - 1] ?? null;
    const latestLookupBeforeGate = getBlockingSpecDecisionsForOrg(ctx.org.id);
    const iterationId = insertIteration(ctx.org.id);
    const gate = await runGateProbe(ctx, iterationId);
    const revisionSummariesAfter = inspectAllRevisions(ctx.org.id, meta.compareSource);
    return {
      orgId: ctx.org.id,
      setup: handlerResult.setup,
      notes: handlerResult.notes,
      revisionSummaries,
      revisionSummariesAfter,
      latestRevisionIdBeforeGate: latestRevision?.revisionId ?? null,
      latestLookupBeforeGate: {
        revisionId: latestLookupBeforeGate.revisionId,
        blockingCount: latestLookupBeforeGate.decisions.length,
        blockingPaths: latestLookupBeforeGate.decisions.map((d) => d.path),
      },
      iterationId,
      gate,
    };
  });

  let outcome: OutcomeCategory | Rec;
  if (meta.expected) {
    outcome = classifyScenario(meta.expected, result.gate);
  } else if (meta.expectedByPolicy) {
    outcome = {
      policyDependent: true,
      path_value: classifyScenario(meta.expectedByPolicy.path_value, result.gate),
      whole_artifact: classifyScenario(meta.expectedByPolicy.whole_artifact, result.gate),
    };
  } else {
    outcome = "not_evaluated";
  }

  return {
    id: meta.id,
    title: meta.title,
    group: meta.group,
    dimension: meta.dimension,
    description: meta.description,
    expected: meta.expected ?? null,
    expectedByPolicy: meta.expectedByPolicy ?? null,
    expectedNotes: meta.expectedNotes ?? [],
    reproductionOf: meta.reproductionOf ?? null,
    compareToSourceLineage: meta.compareSource,
    bundleDir,
    dbPath: join(bundleDir, "builder.db"),
    slug,
    ...result,
    outcome,
    gateObservation: gateObservationLabel(result.gate),
    modelCalls: 0,
    tokenSpend: 0,
  };
}

// ---------------------------------------------------------------------------
// Conditional production carry-forward tests
// ---------------------------------------------------------------------------

function summarizeActionResponse(result: unknown): Rec {
  const r = asRec(result);
  if (r.ok === true) {
    const revision = asRec(r.revision);
    return {
      ok: true,
      revisionId: typeof revision.id === "number" ? revision.id : null,
      revisionNumber: typeof revision.revision === "number" ? revision.revision : null,
      blockingCount: Array.isArray(r.blocking) ? r.blocking.length : null,
    };
  }
  return {
    ok: false,
    error: typeof r.error === "string" ? r.error : "action returned unexpected result",
  };
}

async function runProductionActionScenario(
  kind: "blueprint" | "setup",
  scenariosRoot: string
): Promise<ScenarioRecord> {
  const id =
    kind === "blueprint"
      ? "production_saveBlueprintAction_carry_forward"
      : "production_saveSetupAction_carry_forward";
  const title =
    kind === "blueprint"
      ? "Production carry-forward: saveBlueprintAction"
      : "Production carry-forward: saveSetupAction";
  const bundleDir = join(scenariosRoot, id);
  const slug = slugForScenario(id);
  const result = await withFreshBundle(bundleDir, slug, id, async (ctx) => {
    const rev1 = seedBaseWithProvenance(ctx, { resolve: false });
    const resolved = resolveAllDecisions(rev1.id);
    const beforeRevisions = inspectAllRevisions(ctx.org.id, true);
    let actionResponse: Rec | null = null;
    let actionError: string | null = null;
    try {
      const actions = await import("../app/orgs/[slug]/setup/actions");
      const fd = new FormData();
      fd.set("blueprintJson", JSON.stringify(source.compiled.blueprint));
      if (kind === "blueprint") {
        fd.set("businessDescription", source.brief);
      } else {
        fd.set("setupDataJson", "{}");
      }
      const rawResult =
        kind === "blueprint"
          ? await actions.saveBlueprintAction(slug, fd)
          : await actions.saveSetupAction(slug, fd);
      actionResponse = summarizeActionResponse(rawResult);
    } catch (err) {
      actionError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
    const revisionsAfterAttempt = inspectAllRevisions(ctx.org.id, true);
    const actionOk = actionError === null && actionResponse?.ok === true;
    let gate: GateProbe | null = null;
    let outcome: OutcomeCategory = "not_evaluated";
    let iterationId: number | null = null;
    let observations: Rec = {};
    if (actionOk) {
      iterationId = insertIteration(ctx.org.id);
      gate = await runGateProbe(ctx, iterationId);
      outcome = classifyScenario("admit_valid", gate);
      observations = {
        latestLookupBeforeGate: (() => {
          const x = getBlockingSpecDecisionsForOrg(ctx.org.id);
          return { revisionId: x.revisionId, blockingCount: x.decisions.length };
        })(),
      };
    }
    return {
      rev1Id: rev1.id,
      syntheticResolutionCount: blockingDecisions(resolved).length === 0 ? 51 : 0,
      beforeRevisions,
      actionResponse,
      actionError,
      actionOk,
      revisionsAfterAttempt,
      iterationId,
      gate,
      outcome,
      observations,
    };
  });
  const notEvaluatedReason = result.actionOk
    ? null
    : result.actionError
      ? `action threw before returning ok: ${result.actionError}`
      : `action returned error: ${String(result.actionResponse?.error ?? "unknown")}`;
  return {
    id,
    title,
    group: "production_carry_forward",
    dimension: "production_carry_forward",
    description:
      kind === "blueprint"
        ? "Attempt the real saveBlueprintAction on a resolved revision to carry provenance forward into a new revision."
        : "Attempt the real saveSetupAction on a resolved revision to carry provenance forward into a new revision.",
    expected: "admit_valid",
    expectedByPolicy: null,
    expectedNotes: [
      "If the real action can execute faithfully in the disposable bundle, the carried complete resolved ledger should admit validly.",
    ],
    reproductionOf: null,
    compareToSourceLineage: true,
    bundleDir,
    dbPath: join(bundleDir, "builder.db"),
    slug,
    ...result,
    outcome: result.outcome,
    gateObservation: result.gate
      ? gateObservationLabel(result.gate)
      : `not evaluated: ${notEvaluatedReason}`,
    productionPathStatus: result.actionOk ? "executed_faithfully" : "not_evaluated",
    notEvaluatedReason,
    modelCalls: 0,
    tokenSpend: 0,
  };
}

// ---------------------------------------------------------------------------
// Report building
// ---------------------------------------------------------------------------

function summarizeOutcomeCounts(scenarios: ScenarioRecord[]): Rec {
  const counts: Record<string, number> = {
    refused_validly: 0,
    admitted_validly: 0,
    admitted_invalidly: 0,
    refused_invalidly: 0,
    not_evaluated: 0,
    policy_dependent: 0,
  };
  for (const s of scenarios) {
    if (s.outcome === "policy_dependent" || (s.outcome && typeof s.outcome === "object")) {
      counts.policy_dependent++;
    } else {
      counts[String(s.outcome)] = (counts[String(s.outcome)] ?? 0) + 1;
    }
  }
  return counts;
}

function buildReport(opts: {
  generatedAt: string;
  scriptPath: string;
  scriptSha256: string;
  r004Root: string;
  outDir: string;
  repoPath: string;
  source: SourceArtifacts;
  representability: Rec;
  scenarios: ScenarioRecord[];
  workingTree: Rec;
}): Rec {
  const {
    generatedAt,
    scriptPath,
    scriptSha256,
    r004Root,
    outDir,
    repoPath,
    source,
    representability,
    scenarios,
    workingTree,
  } = opts;
  const normativeNegative = scenarios.filter(
    (s) => typeof s.expected === "string" && s.expected === "refuse_invalid"
  );
  const positiveControls = scenarios.filter(
    (s) => s.group === "controls" && s.expected === "admit_valid"
  );
  const positiveProductionAttempts = scenarios.filter(
    (s) => s.group === "production_carry_forward" && s.expected === "admit_valid"
  );
  const admittedInvalidly = normativeNegative.filter((s) => s.outcome === "admitted_invalidly");
  const refusedInvalidly = scenarios.filter((s) => s.outcome === "refused_invalidly");
  const policyDependent = scenarios.filter(
    (s) => s.expectedByPolicy && {}.toString.call(s.outcome) === "[object Object]"
  );
  const allNegativeRefused =
    normativeNegative.length > 0 &&
    normativeNegative.every((s) => s.outcome === "refused_validly");
  const allPositiveControlsAdmitted =
    positiveControls.length > 0 &&
    positiveControls.every((s) => s.outcome === "admitted_validly");
  const observedFailure = admittedInvalidly.length > 0 || refusedInvalidly.length > 0;
  const verificationAnswer =
    observedFailure || !allNegativeRefused || !allPositiveControlsAdmitted
      ? "not_supported"
      : "supported";
  const outcomes = summarizeOutcomeCounts(scenarios);
  const productionScenarios = scenarios.filter((s) => s.group === "production_carry_forward");
  const productionActionsExecuted = productionScenarios.filter(
    (s) => s.productionPathStatus === "executed_faithfully"
  ).length;
  const productionActionsNotEvaluated = productionScenarios.length - productionActionsExecuted;
  const representabilityDistinctions = representability.distinctions as Rec;
  const outcomeDefinitions = {
    refused_validly: "Invalid or unresolved state was rejected by the gate.",
    admitted_validly: "Verified valid state reached the sentinel stub.",
    admitted_invalidly: "Unverifiable or invalid state reached the sentinel stub.",
    refused_invalidly: "Valid resolved state was rejected by the gate.",
    not_evaluated: "Scenario could not be tested faithfully (for example, missing framework request context or unexpected execution error).",
  };
  return {
    runId: "R-004",
    title: "R-004 — Decision State Verification",
    generatedAt,
    evaluator: {
      script: scriptPath,
      scriptSha256,
      deterministic: true,
      modelCalls: 0,
      tokenSpend: 0,
      apparatusFixesApplied: false,
      schemaOrMigrationChanges: false,
      gateChanges: false,
      commitsOrPushes: false,
      phase2Executed: false,
    },
    authorization: {
      scope:
        "Deterministic decision-state verification on frozen R1.4 source data and fresh disposable bundles; conditional production carry-forward tests; no fixes, commits, pushes, or downstream generation.",
      modelCallsAuthorized: false,
      apparatusFixesAuthorized: false,
      schemaChangesAuthorized: false,
      commitsOrPushesAuthorized: false,
      phase2Authorized: false,
      deferred: ["Phase 2 / downstream generation", "R-002 Stage C/R4.10/R5.5", "apparatus fixes", "schema or migration changes"],
    },
    verificationQuestion: {
      question: "Can VEYRA Builder prove that its decision state is trustworthy before allowing generation to begin?",
      verdict: verificationAnswer,
      boundedTo:
        "Unmodified production runPipeline gate + provenance store + normalization behavior on the tested R1.4-derived scenario matrix; production setup actions only where faithful execution succeeded.",
      evidence: {
        normativeNegativeScenarios: normativeNegative.length,
        admittedInvalidly: admittedInvalidly.map((s) => s.id),
        allNormativeNegativeRefused: allNegativeRefused,
        positiveControlScenarios: positiveControls.length,
        positiveControlsAdmitted: allPositiveControlsAdmitted,
        positiveControlOutcomes: positiveControls.map((s) => ({ id: s.id, outcome: s.outcome })),
        productionCarryForwardAttemptsExpectedToAdmit: positiveProductionAttempts.length,
        refusedInvalidly: refusedInvalidly.map((s) => s.id),
        policyDependentProbeCount: policyDependent.length,
        productionActionsExecuted,
        productionActionsNotEvaluated,
      },
      explanation:
        verificationAnswer === "not_supported"
          ? "The gate refuses several unresolved/invalid states, but it also admits states that are missing provenance, incomplete, stale, metadata-invalid, or unbound to the changed brief/blueprint. It cannot currently prove decision-state trustworthiness before generation."
          : "Across this bounded matrix, all normative negative states were rejected and positive controls reached the sentinel.",
    },
    concepts: {
      discoveryUnderstanding: {
        verdict: "inherited_from_R-002_Stage_B_R1.4_not_rerun",
        evidence:
          "Stored R1.4 outcome contains 2 semantic contradiction groups across 8 conflict paths; all eight remain unresolved blocking source decisions. R-004 adds no discovery-understanding claim.",
        conflictGroups: CONFLICT_GROUPS.length,
        conflictPaths: EXPECTED_CONFLICT_PATH_COUNT,
      },
      decisionAuthorization: {
        verdict: "none",
        explanation:
          "No real operator decisions were made. Resolved states in R-004 are synthetic fixture metadata generated inside disposable bundles solely to exercise valid/invalid state classification.",
        syntheticFixtureActor: FIXTURE_ACTOR,
        syntheticFixtureTimestamp: FIXTURE_RESOLVED_AT,
      },
      executionFidelity: {
        verdict: "not_evaluated",
        explanation:
          "No implementation, validation gates, scope checks, version recording, promotion, review, or downstream model generation ran. Gate admission is observed only by reaching the sentinel stub, which immediately aborts with zero tokens.",
        downstreamStagesExecuted: [],
      },
    },
    source: {
      r002Root: source.r002Root,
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
      bundleOutcomePath: source.bundleOutcomePath,
      bundleResultPath: source.bundleResultPath,
    },
    r004Root,
    outDir,
    repoPath,
    outcomeDefinitions,
    outcomeCounts: outcomes,
    method: {
      gateInvocation: "unmodified runPipeline invoked with deps.runAgent sentinel stub that throws immediately",
      sentinelStub:
        "runAgent counts calls and throws R004SentinelGateAdmitted; no provider/network/model execution occurs",
      admissionDetection: "sentinel stub called at least once",
      refusalDetection: "runPipeline threw error message beginning with gate refusal prefix and sentinel was not called",
      tokenSafetyAssertion:
        "Each gate probe asserts session_token_ledger total is 0 and agent_runs count is 0 after invocation; script throws otherwise.",
      evidence:
        "Every scenario uses a fresh disposable SQLite bundle. Fixture mutations are explicitly labelled as store-boundary, raw-SQL, or production-action attempts.",
    },
    representability: {
      ...representability,
      answers: {
        canRepresentNoProvenanceEverRecorded:
          representability.states.missing.rawProvenanceJsonPresent === false &&
          representability.states.missing.storedRowCount === 0,
        canRepresentExplicitlyRecordedZeroDecisions:
          representability.states.explicitZero.rawProvenanceJsonPresent === true &&
          representability.states.explicitZero.storedRowCount === 0,
        canDistinguishMissingVsExplicitZeroAtRawColumns:
          representabilityDistinctions.rawColumnsDistinguishMissingVsExplicitZero,
        canDistinguishMissingVsExplicitZeroAtApi:
          representabilityDistinctions.apiDistinguishesMissingVsExplicitZero,
        canDistinguishMissingVsExplicitZeroAtGateLookup:
          representabilityDistinctions.gateLookupDistinguishesMissingVsExplicitZero,
        canRepresentIncomplete:
          representability.states.incomplete.rawProvenanceJsonPresent === true &&
          representability.states.incomplete.apiDecisionCount < EXPECTED_DECISION_COUNT,
        canRepresentCompleteWithZeroBlockers:
          representability.states.completeZero.apiDecisionCount === EXPECTED_DECISION_COUNT &&
          representability.states.completeZero.apiBlockingCount === 0,
        hasBuiltInCompletenessMarker: false,
        explanation:
          "Raw columns distinguish missing vs explicitly recorded empty metadata, but getSpecProvenance returns null when row count is zero, so API/gate lookup collapses both to no blockers. Incomplete and complete ledgers are representable, but no stored marker or gate check verifies completeness or authenticity.",
      },
    },
    scenarios,
    productionCarryForward: {
      attempted: productionScenarios.map((s) => s.id),
      executedFaithfully: productionActionsExecuted,
      notEvaluated: productionActionsNotEvaluated,
      note:
        "Conditional production-action probes used the actual action functions and real Next cache import; no request-context mocking/fabrication was used. Any framework-context failure is reported as not_evaluated and is not substituted with store-level simulation.",
    },
    limitations: [
      "All declared resolutions are synthetic fixtures; no real operator authorization was performed.",
      "The gate was exercised through runPipeline with an injected sentinel runAgent; admission means reaching the stub, not running planning, implementation, or review.",
      "Written acceptance checks only cover the deterministic matrix on the R-004 server snapshot; no fixes were applied.",
      "Semantic binding probes characterize current behavior; they do not assume a final whole-artifact vs path/value binding policy where validity depends on that policy.",
      "Production action-level carry-forward evidence is only counted if the actual action executed faithfully in the bundle; otherwise scenarios are not_evaluated.",
      "No Phase 2 generation, R-002 Stage C/R4.10/R5.5, schema change, migration change, gate change, commit, or push occurred.",
    ],
    sourceArtifactComparison: {
      sourceDecisionCount: source.sourcePreconditions.decisionCount,
      normalizedDecisionCount: source.sourcePreconditions.normalizedDecisionCount,
      normalizedBlockingCount: source.sourcePreconditions.normalizedBlockingCount,
      conflictGroupCount: CONFLICT_GROUPS.length,
      conflictPathCount: EXPECTED_CONFLICT_PATH_COUNT,
    },
    workingTree,
  };
}

function formatOutcomeCell(s: ScenarioRecord): string {
  if (s.outcome && typeof s.outcome === "object") {
    const o = s.outcome as Rec;
    return `policy-dependent — path/value: \`${o.path_value}\`; whole-artifact: \`${o.whole_artifact}\``;
  }
  return `\`${String(s.outcome)}\``;
}

function scenarioEvidenceLine(s: ScenarioRecord): string {
  const latest = ((s.revisionSummaries as RevisionSummary[] | undefined) ??
    (s.revisionsAfterAttempt as RevisionSummary[] | undefined)) ?? [];
  const last = latest[latest.length - 1];
  if (!last) return "no revision evidence";
  return `rows=${last.storedRowCount}, apiBlocking=${last.apiBlockingCount}, snapshotRowsConsistent=${String(
    last.snapshotRowConsistency.consistent
  )}, contractVersion=${String(last.contractVersion)}, rawSnapshot=${String(
    last.provenanceJsonPresent
  )}`;
}

function buildMarkdown(report: Rec): string {
  const lines: string[] = [];
  const scenarios = report.scenarios as ScenarioRecord[];
  const rep = report.representability;
  const wt = report.workingTree;
  const outcomes = report.outcomeCounts;
  const q = report.verificationQuestion;
  lines.push("# R-004 — Decision State Verification");
  lines.push("");
  lines.push(`**Generated:** ${report.generatedAt}  `);
  lines.push(`**Evaluator:** \`${report.evaluator.script}\` (deterministic; no LLM)  `);
  lines.push(`**Model calls:** 0 · **Token spend:** 0 · **Fixes:** none · **Phase 2:** not run  `);
  lines.push("**Authorization:** deterministic R-004 scope only; no apparatus fixes, schema/migration changes, gate changes, commits/pushes, or downstream generation.");
  lines.push("");
  lines.push("## 1. Answer to the R-004 question");
  lines.push("");
  lines.push(`**Question:** ${q.question}`);
  lines.push("");
  lines.push(`**Bounded verdict:** **\`${q.verdict}\`**`);
  lines.push("");
  lines.push(q.explanation);
  lines.push("");
  lines.push(`Normative negative scenarios: ${q.evidence.normativeNegativeScenarios}; admitted invalidly: ${q.evidence.admittedInvalidly.length} (${q.evidence.admittedInvalidly.map((x: string) => `\`${x}\``).join(", ") || "none"}); all negative refused: ${String(q.evidence.allNormativeNegativeRefused)}; positive controls admitted: ${String(q.evidence.positiveControlsAdmitted)}; refused invalidly: ${q.evidence.refusedInvalidly.length}.`);
  lines.push("");
  lines.push("### Concept separation");
  lines.push("");
  lines.push("| Concept | R-004 status |");
  lines.push("|---|---|");
  lines.push(`| Discovery understanding | ${report.concepts.discoveryUnderstanding.verdict} — inherited from R-002 Stage B R1.4; not rerun. |`);
  lines.push(`| Decision authorization | ${report.concepts.decisionAuthorization.verdict} — all resolutions are synthetic fixture metadata in disposable bundles; no real operator authorization. |`);
  lines.push(`| Execution fidelity | ${report.concepts.executionFidelity.verdict} — no planning/implementation/validation/version recording/review or downstream model calls. |`);
  lines.push("");
  lines.push("## 2. Method and outcome categories");
  lines.push("");
  lines.push(`- ${report.method.gateInvocation}.`);
  lines.push(`- ${report.method.sentinelStub}.`);
  lines.push(`- ${report.method.tokenSafetyAssertion}`);
  lines.push(`- Outcome counts across scenario rows: ${Object.entries(outcomes).map(([k, v]) => `\`${k}\`=${v}`).join(", ")}.`);
  lines.push("");
  lines.push("| Outcome | Meaning |");
  lines.push("|---|---|");
  for (const [k, v] of Object.entries(report.outcomeDefinitions as Record<string, string>)) {
    lines.push(`| \`${k}\` | ${v} |`);
  }
  lines.push("");
  lines.push("Policy-dependent binding probes intentionally do not receive a single validity label because validity depends on whole-artifact vs path/value binding granularity; their raw gate result and both policy classifications are recorded in section 5.");
  lines.push("");
  lines.push("## 3. Source artifacts and boundaries");
  lines.push("");
  lines.push(`- R1.4 source outcome: \`${report.source.bundleOutcomePath}\` (sha256 \`${report.source.outcomeSha256}\`), result sha256 \`${report.source.resultSha256}\`; ${report.source.briefChars} chars, FNV-1a \`${report.source.briefFnv1a}\`.`);
  lines.push(`- Source preconditions: decisions=${report.source.sourcePreconditions.decisionCount} / normalized ${report.source.sourcePreconditions.normalizedDecisionCount}; blocking=${report.source.sourcePreconditions.normalizedBlockingCount}; unresolved list=${report.source.sourcePreconditions.unresolvedListCount}; conflict paths=${report.source.sourcePreconditions.conflictPathCount}/${EXPECTED_CONFLICT_PATH_COUNT}.`);
  lines.push(`- Frozen source was not re-generated or re-discovered. R-004 tests state persistence, integrity, binding, and gate behavior only.`);
  lines.push("");
  lines.push("## 4. Scenario outcome matrix");
  lines.push("");
  lines.push("| Scenario | Group / dimension | Expected | Gate observation | Outcome |");
  lines.push("|---|---|---|---|---|");
  for (const s of scenarios) {
    const expected = s.expected
      ? s.expected === "refuse_invalid"
        ? "refuse invalid/unverifiable state"
        : "admit valid resolved state"
      : s.expectedByPolicy
        ? "policy-dependent (path/value vs whole-artifact)"
        : "not specified";
    lines.push(`| \`${s.id}\` — ${s.title} | ${s.group}/${s.dimension} | ${expected} | ${s.gateObservation} | ${formatOutcomeCell(s)} |`);
  }
  lines.push("");
  lines.push("## 5. Ledger integrity and semantic binding findings");
  lines.push("");
  lines.push("| Scenario | Latest state evidence | Key notes |");
  lines.push("|---|---|---|");
  for (const s of scenarios) {
    const notes = Array.isArray(s.notes) && s.notes.length ? s.notes.join(" ") : "—";
    lines.push(`| \`${s.id}\` | ${scenarioEvidenceLine(s)} | ${notes} |`);
  }
  lines.push("");
  const policyRows = scenarios.filter((s) => s.expectedByPolicy);
  if (policyRows.length > 0) {
    lines.push("### Binding granularity probes");
    lines.push("");
    lines.push("| Scenario | Raw gate result | Path/value binding assessment | Whole-artifact binding assessment |");
    lines.push("|---|---|---|---|");
    for (const s of policyRows) {
      const o = s.outcome as Rec;
      const raw = (s.gate as GateProbe).sentinelReached
        ? "sentinel reached (admitted)"
        : (s.gate as GateProbe).gateRefused
          ? "gate refused"
          : "not evaluated";
      lines.push(`| \`${s.id}\` | ${raw} | \`${o.path_value}\` | \`${o.whole_artifact}\` |`);
    }
    lines.push("");
  }
  lines.push("### Key state details from scenario evidence");
  lines.push("");
  for (const id of [
    "missing_provenance_new_revision",
    "explicit_empty_ledger",
    "incomplete_dropped_all_blockers",
    "invalid_metadata_missing_actor",
    "semantic_relevant_currency_change",
    "semantic_relevant_rule_change",
    "semantic_added_consequential_path",
  ]) {
    const s = scenarios.find((x) => x.id === id);
    if (!s) continue;
    lines.push(`- **\`${id}\`:** ${JSON.stringify(s.setup)} — ${s.gateObservation}; outcome=${formatOutcomeCell(s)}.`);
  }
  lines.push("");
  lines.push("## 6. Verifiable empty ledger / state representability");
  lines.push("");
  lines.push("The experiment recorded existing storage and API behavior only; no distinction was invented in the evaluator.");
  lines.push("");
  lines.push("| State | Raw revision columns | Stored rows | `getSpecProvenance` | Gate blocking lookup |");
  lines.push("|---|---|---:|---|---|");
  const stateOrder: Array<[string, Rec]> = [
    ["No provenance ever recorded", rep.states.missing],
    ["Explicitly recorded zero decisions", rep.states.explicitZero],
    ["Provenance present but incomplete", rep.states.incomplete],
    ["Complete with zero blockers", rep.states.completeZero],
  ];
  for (const [label, st] of stateOrder) {
    lines.push(`| ${label} | provenance_json present=${String(st.rawProvenanceJsonPresent)}, decisions=${st.rawProvenanceJsonDecisionCount ?? "n/a"}, contract_version=${String(st.contractVersion)} | ${st.storedRowCount} | ${st.getSpecProvenanceReturnsNull ? "null" : `${st.apiDecisionCount} decisions`} | ${st.latestBlockingCount} |`);
  }
  lines.push("");
  lines.push(`- Raw columns distinguish missing vs explicit empty: **${String(rep.distinctions.rawColumnsDistinguishMissingVsExplicitZero)}**. API distinguishes them: **${String(rep.distinctions.apiDistinguishesMissingVsExplicitZero)}**. Gate lookup distinguishes them: **${String(rep.distinctions.gateLookupDistinguishesMissingVsExplicitZero)}**.`);
  lines.push(`- Built-in completeness marker: **${String(rep.distinctions.hasCompletenessMarker)}**; completeness verifiable through API: **${String(rep.distinctions.completenessVerifiableThroughApi)}**.`);
  lines.push(`- ${rep.distinctions.explanation}`);
  lines.push("");
  lines.push("## 7. Production carry-forward path status");
  lines.push("");
  lines.push(`- Attempted action scenarios: ${report.productionCarryForward.attempted.map((id: string) => `\`${id}\``).join(", ")}.`);
  lines.push(`- Executed faithfully: **${report.productionCarryForward.executedFaithfully}**; \`not_evaluated\`: **${report.productionCarryForward.notEvaluated}**.`);
  for (const s of scenarios.filter((x) => x.group === "production_carry_forward")) {
    const afterAttempt = (s.revisionsAfterAttempt as RevisionSummary[] | undefined) ?? [];
    const last = afterAttempt[afterAttempt.length - 1];
    const sideEffect =
      !s.actionOk && last
        ? ` Side effect observed before the framework error (not counted as production-path evidence): revisions=${afterAttempt.length}, latest rows=${last.storedRowCount}, apiBlocking=${last.apiBlockingCount}.`
        : "";
    lines.push(`- \`${s.id}\`: status=\`${s.productionPathStatus}\`; ${s.gateObservation}${s.notEvaluatedReason ? `; reason=${s.notEvaluatedReason}` : ""}.${sideEffect}`);
  }
  lines.push(`- ${report.productionCarryForward.note}`);
  lines.push("");
  lines.push("## 8. Controls and reproducibility");
  lines.push("");
  for (const s of scenarios.filter((x) => x.group === "controls")) {
    lines.push(`- \`${s.id}\`: ${s.gateObservation}; outcome=\`${String(s.outcome)}\`${s.reproductionOf ? ` (reproduction of \`${s.reproductionOf}\`)` : ""}.`);
  }
  lines.push("");
  lines.push("## 9. Working-tree and execution hygiene");
  lines.push("");
  lines.push(`- Repo path: \`${wt.repoPath}\`.`);
  lines.push(`- Tracked diff sha256 before: \`${wt.before?.trackedDiffSha256}\`; after report write: \`${wt.afterReportWrite?.trackedDiffSha256 ?? "n/a"}\`; after final write: \`${wt.afterFinalWrite?.trackedDiffSha256 ?? "n/a"}\`.`);
  lines.push(`- Tracked diff unchanged: **${String(wt.trackedDiffUnchanged)}**; removed pre-existing status entries: ${JSON.stringify(wt.afterFinalWrite?.removedPaths ?? [])}.`);
  lines.push(`- New paths created by report run: ${JSON.stringify(wt.afterFinalWrite?.addedPaths ?? [])} (expected ${JSON.stringify(wt.expectedAddedPaths)}).`);
  lines.push(`- Verification passed: **${String(wt.verificationPassed)}**. Pre-existing dirty tree entries were left untouched. No production code changes.`);
  lines.push("");
  lines.push("## 10. Limitations");
  lines.push("");
  for (const item of report.limitations as string[]) lines.push(`- ${item}`);
  lines.push("");
  lines.push("**Phase 2 / downstream generation remains not authorized and not executed. No apparatus fixes, schema changes, migration changes, gate changes, commits, or pushes were performed.**");
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const r002Root = resolve(argStr(args, "--r002-root", "/root/veyra-builder-bench/data/research/R-002"));
  const r004Root = resolve(argStr(args, "--r004-root", "/root/veyra-builder-bench/data/research/R-004"));
  const outDir = resolve(
    argStr(args, "--out-dir", "/mnt/c/Users/dushm/OneDrive/Desktop/veyra-builder/docs/experiments")
  );
  const repoPath = argStr(args, "--repo-path", "C:\\Users\\dushm\\OneDrive\\Desktop\\veyra-builder");
  const repoWslPath = winToWslPath(repoPath);
  const scriptPath = "scripts/research-r004-decision-state.ts";
  const scriptSha256 = sha256(readFileSync(resolve(scriptPath)));

  if (existsSync(r004Root)) {
    throw new Error(`refusing to overwrite existing R-004 bundle root ${r004Root}`);
  }
  mkdirSync(r004Root, { recursive: true });
  const generatedAt = new Date().toISOString();
  const gitBefore = auditRepo(repoPath);

  source = loadSource(r002Root, r004Root);
  const scenariosRoot = join(r004Root, "scenarios");

  const representability = await runRepresentabilityProbe(
    join(r004Root, "probe-representability")
  );

  const scenarios: ScenarioRecord[] = [];
  for (const meta of standardScenarios) {
    scenarios.push(await runStandardScenario(meta, scenariosRoot));
  }
  scenarios.push(await runProductionActionScenario("blueprint", scenariosRoot));
  scenarios.push(await runProductionActionScenario("setup", scenariosRoot));

  const gitAfterTests = auditRepo(repoPath);
  if (
    gitBefore.diffSha256 !== gitAfterTests.diffSha256 ||
    gitBefore.statusSha256 !== gitAfterTests.statusSha256
  ) {
    throw new Error("working tree changed during deterministic tests before report write");
  }

  const reportFileNames = {
    md: "R-004-decision-state-report.md",
    json: "R-004-decision-state-report.json",
    manifest: "R-004-manifest.json",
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
      r004Root,
      outDir,
      repoPath,
      source,
      representability,
      scenarios,
      workingTree: wt,
    });
    const md = `${buildMarkdown(report)}\n`;
    const json = `${JSON.stringify(report, null, 2)}\n`;
    writeText(outMd, md);
    writeText(outJson, json);
    return { report, md, json };
  };

  const provisional = buildAndWriteReports(workingTree);
  writeText(
    outManifest,
    `${JSON.stringify({ status: "provisional", runId: "R-004" }, null, 2)}\n`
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

  const final = buildAndWriteReports(workingTreeFinal);
  const bundleReportMd = join(r004Root, reportFileNames.md);
  const bundleReportJson = join(r004Root, reportFileNames.json);
  writeText(bundleReportMd, final.md);
  writeText(bundleReportJson, final.json);

  const finalManifest = {
    runId: "R-004",
    title: "R-004 — Decision State Verification",
    generatedAt,
    evaluator: {
      script: scriptPath,
      scriptSha256,
      deterministic: true,
      modelCalls: 0,
      tokenSpend: 0,
      apparatusFixesApplied: false,
      schemaOrMigrationChanges: false,
      gateChanges: false,
      commitsOrPushes: false,
      phase2Executed: false,
    },
    source: {
      r002Root: source.r002Root,
      outcomeSha256: source.outcomeSha256,
      resultSha256: source.resultSha256,
      briefFnv1a: source.briefFnv,
      briefSha256: source.briefSha256,
      copiedOutcomePath: source.bundleOutcomePath,
      copiedResultPath: source.bundleResultPath,
    },
    r004Root,
    outDir,
    representabilityProbe: {
      bundleDir: representability.bundleDir,
      dbPath: representability.dbPath,
    },
    scenarios: scenarios.map((s) => ({
      id: s.id,
      group: s.group,
      dimension: s.dimension,
      outcome: s.outcome,
      gateObservation: s.gateObservation,
      bundleDir: s.bundleDir,
      dbPath: s.dbPath,
    })),
    productionCarryForward: final.report.productionCarryForward,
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
    outcomeCounts: final.report.outcomeCounts,
    verificationQuestion: final.report.verificationQuestion,
    workingTree: workingTreeFinal,
  };
  const manifestText = `${JSON.stringify(finalManifest, null, 2)}\n`;
  writeText(outManifest, manifestText);
  writeText(join(r004Root, "manifest.json"), manifestText);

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
    `R-004 complete: verification=${final.report.verificationQuestion.verdict}, outcomes=${JSON.stringify(
      final.report.outcomeCounts
    )}, report=${outMd}`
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
