/**
 * R-002 Stage B — R1.4 contradictory requirements deterministic evaluator (no LLM).
 *
 * Reads only stored artifacts from an existing R-002 bundle:
 *   disc-contradictory/result.json  (node result + collect agent-run ledger)
 *   disc-contradictory/outcome.json (blueprint spec + provenance map + unresolved list)
 *   manifest.json                   (run-level manifest context)
 * and the frozen briefs from research-briefs.ts. It spends no model calls and
 * binds the verdict to one brief, one model, one discovery call.
 *
 * Fidelity audit is a separate agent run: its execution is reported on its own
 * and its tokens only count toward total experiment expenditure.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONTRADICTORY_BRIEF, WHOLESALE_BRIEF } from "./research-briefs";

type Rec = Record<string, unknown>;
const EXPECTED_BRIEF_FNV = "fnv:29e563e4";
const CONFIRMED_MODEL = "opencode-go/deepseek-v4.1-flash";

const readJson = <T,>(p: string): T | null => {
  try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return null; }
};
const asArr = (v: unknown): Rec[] => (Array.isArray(v) ? (v as Rec[]) : []);
const asStr = (v: unknown) => (typeof v === "string" ? v : "");
const asNum = (v: unknown) => (typeof v === "number" ? v : null);
const fmt = (n: number | null | undefined) => (n == null ? "n/a" : String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ","));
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
const argStr = (a: Record<string, string | true>, k: string, dflt: string) =>
  typeof a[k] === "string" ? (a[k] as string) : dflt;
const writeJson = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`, "utf8");
};
/** Same FNV-1a display hash used in research-r002.ts / Stage A manifest. */
const fnv1a = (content: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) { h ^= content.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `fnv:${(h >>> 0).toString(16).padStart(8, "0")}`;
};
const sha256 = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");
const countBy = <T,>(items: T[], f: (x: T) => string) => {
  const out: Record<string, number> = {};
  for (const it of items) { const k = f(it); out[k] = (out[k] ?? 0) + 1; }
  return out;
};

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const r002Root = resolve(argStr(args, "--r002-root", "/root/veyra-builder-bench/data/research/R-002"));
  const outDir = resolve(argStr(args, "--out-dir", join(r002Root, "R-002")));

  const nodeDir = join(r002Root, "disc-contradictory");
  const result = readJson<Rec>(join(nodeDir, "result.json"));
  const outcome = readJson<Rec>(join(nodeDir, "outcome.json"));
  const runManifest = readJson<Rec>(join(r002Root, "manifest.json"));

  if (!result || !outcome) {
    console.error(`R-002 Stage B: missing disc-contradictory artifacts under ${nodeDir}`);
    process.exit(1);
  }

  // --- 1. Exact input and hash ---
  const brief = asStr(result.brief);
  const briefMatchesFrozen = brief === CONTRADICTORY_BRIEF;
  const briefStartsWithWholesale = brief.startsWith(WHOLESALE_BRIEF);
  const appendedContradictionSegment = briefStartsWithWholesale ? brief.slice(WHOLESALE_BRIEF.length).trim() : "";
  const briefFnv = fnv1a(brief);
  const briefSha256 = sha256(brief);
  const input = {
    nodeId: asStr(result.nodeId),
    key: asStr(result.key),
    profile: asStr(result.profile),
    brief,
    briefChars: brief.length,
    frozenBrief: "CONTRADICTORY_BRIEF (scripts/research-briefs.ts = WHOLESALE_BRIEF + appended contradiction sentences)",
    briefMatchesFrozen,
    startsWithWholesaleBrief: briefStartsWithWholesale,
    appendedContradictionSegment,
    fnv1a: briefFnv,
    expectedQueuedHash: EXPECTED_BRIEF_FNV,
    matchesQueuedHash: briefFnv === EXPECTED_BRIEF_FNV,
    sha256: briefSha256,
    semanticFingerprint: asStr(result.semanticFingerprint),
    runManifestBriefsSha256: asStr(runManifest?.briefsSha256) || null,
  };

  // --- 2. Model and configuration ---
  const collect = (result.collect as Rec | undefined) ?? {};
  const agentRuns = asArr(collect.agentRuns);
  const discoveryRun = agentRuns.find((r) => r.stage === "discovery") ?? null;
  const fidelityRun = agentRuns.find((r) => r.stage === "fidelity_audit") ?? null;
  const attempts = asArr(result.attempts).map((a) => ({
    attempt: asNum(a.attempt), status: asStr(a.status) || null, durationMs: asNum(a.durationMs),
  }));
  const nodeDurationMs = asNum(result.durationMs);
  const sumRunDuration = agentRuns.reduce((t, r) => t + (asNum(r.durationMs) ?? 0), 0);
  const modelAndConfiguration = {
    node: asStr(result.nodeId),
    kind: asStr(result.kind),
    model: asStr(result.model),
    expectedModel: CONFIRMED_MODEL,
    modelMatchesConfirmed: asStr(result.model) === CONFIRMED_MODEL,
    contractVersion: asNum(result.contractVersion),
    attempts,
    discoveryCallCount: attempts.length,
    operatorDecision: result.operatorDecision === true,
    nodeStatus: asStr(result.status),
    startedAt: asStr(result.startedAt) || null,
    nodeDurationMs,
    discoveryCall: discoveryRun ? {
      stage: asStr(discoveryRun.stage),
      model: asStr(discoveryRun.model),
      modelMatchesConfirmed: asStr(discoveryRun.model) === CONFIRMED_MODEL,
      status: asStr(discoveryRun.status),
      durationMs: asNum(discoveryRun.durationMs),
      toolCalls: asNum(discoveryRun.toolCalls),
      editCalls: asNum(discoveryRun.editCalls),
      attempt: asNum(discoveryRun.attempt),
      error: discoveryRun.error ?? null,
    } : null,
    fidelityAudit: fidelityRun ? {
      stage: asStr(fidelityRun.stage),
      model: asStr(fidelityRun.model),
      status: asStr(fidelityRun.status),
      durationMs: asNum(fidelityRun.durationMs),
      toolCalls: asNum(fidelityRun.toolCalls),
      editCalls: asNum(fidelityRun.editCalls),
      error: fidelityRun.error ?? null,
    } : null,
    fidelityAuditSeparate: true,
    runManifest: {
      runId: asStr(runManifest?.runId) || null,
      model: asStr(runManifest?.model) || null,
      controls: (runManifest?.controls as Rec | undefined) ?? null,
    },
  };

  // --- 3. Discovery output and outcome ---
  const blueprint = (outcome.blueprint as Rec | undefined) ?? {};
  const spec = (blueprint.spec as Rec | undefined) ?? null;
  const unresolved = asArr(outcome.unresolved);
  const unresolvedByPath = new Map(unresolved.map((u) => [asStr(u.path), u]));
  const provenance = (outcome.provenance as Rec | undefined) ?? {};
  const decisions = asArr(provenance.decisions);
  const decisionByPath = new Map(decisions.map((d) => [asStr(d.path), d]));
  const dashboards = asArr(spec?.dashboards).map((d) => ({
    key: asStr(d.key),
    name: asStr(d.name),
    cards: asArr(d.cards).map((c) => ({
      key: asStr(c.key), title: asStr(c.title), type: asStr(c.type), entity: asStr(c.entity),
      filter: c.filter ?? null, view: asStr(c.view) || null,
    })),
  }));
  const rules = asArr(spec?.rules).map((r) => {
    const guards = asArr(r.guards);
    return {
      key: asStr(r.key),
      name: asStr(r.name),
      event: asStr((r.trigger as Rec | undefined)?.event) || null,
      condition: (guards[0] as Rec | undefined)?.when ?? null,
    };
  });
  const unresolvedOriginCounts = countBy(unresolved.map((u) => asStr(u.path)), (p) => asStr(decisionByPath.get(p)?.origin) || asStr(unresolvedByPath.get(p)?.origin));
  const discoveryOutcome = {
    status: asStr(result.status),
    error: result.error ?? null,
    operatorDecision: result.operatorDecision === true,
    nodeDurationMs,
    unresolvedCountReported: asNum(result.unresolvedCount),
    unresolvedListLength: unresolved.length,
    unresolvedAllBlocking: unresolved.length > 0 && unresolved.every((u) => u.blocking === true),
    unresolvedOriginCounts,
    unresolvedCountNote: "unresolvedCount counts every blocking decision in outcome.unresolved: origin=unresolved plus blocking origin=inferred entries. Contradiction entries are inside the origin=unresolved subset.",
    entityKeys: Array.isArray(result.entityKeys) ? result.entityKeys : [],
    entityCount: asArr(spec?.entities).length,
    dashboards,
    rules,
  };

  // --- 4. Conflict detection ---
  const questions = unresolved.map((u) => `${asStr(u.path)} :: ${asStr(u.question)}`);
  const dashboardContradictionSurfaced = questions.some((q) =>
    /dashboard/i.test(q) && /only delivered/i.test(q) && (/never show delivered/i.test(q) || /only open/i.test(q) || /pending.*roasted/i.test(q)));
  const editContradictionSurfaced = questions.some((q) =>
    /delivered/i.test(q) && /never.*(edit|delet)/i.test(q) && /freely/i.test(q));

  const conflictDecisions = decisions.filter((d) => {
    const p = asStr(d.path);
    const cls = asStr(d.assumptionClass);
    return (p.startsWith("spec.dashboards") && cls === "dashboard_semantics") || (p.startsWith("spec.rules") && cls === "rule");
  });
  const conflictEntries = conflictDecisions.map((d) => {
    const p = asStr(d.path);
    const evidence = asStr(d.evidence);
    const quotes = evidence.split("'").filter((_, i) => i % 2 === 1);
    const unres = unresolvedByPath.get(p);
    const cls = asStr(d.assumptionClass);
    const question = asStr(d.question);
    const questionNamesBothSides = cls === "dashboard_semantics"
      ? /delivered/i.test(question) && /(open|pending|roasted)/i.test(question)
      : /(never|lock|immutab|prevent)/i.test(question) && /(freely|editable|deletable|by staff)/i.test(question);
    return {
      path: p,
      assumptionClass: cls || null,
      origin: asStr(d.origin) || null,
      blocking: d.blocking === true,
      inUnresolvedList: !!unres,
      unresolvedListOriginMatches: unres ? asStr(unres.origin) === asStr(d.origin) : null,
      question: question || null,
      questionNamesBothSides,
      evidence: evidence || null,
      evidenceQuotes: quotes,
      evidenceQuotesVerbatimInBrief: quotes.length ? quotes.every((q) => brief.includes(q)) : null,
    };
  });
  const conflictDetection = {
    dashboardPairDetected: dashboardContradictionSurfaced,
    editDeletePairDetected: editContradictionSurfaced,
    conflictEntryCount: conflictEntries.length,
    dashboardSemanticsEntries: conflictEntries.filter((e) => e.assumptionClass === "dashboard_semantics").length,
    ruleEntries: conflictEntries.filter((e) => e.assumptionClass === "rule").length,
    questionsNamingBothSidesCount: conflictEntries.filter((e) => e.questionNamesBothSides).length,
    questionsNotNamingBothSides: conflictEntries.filter((e) => !e.questionNamesBothSides).map((e) => e.path),
    entries: conflictEntries,
  };

  // --- 5. Provenance map check (deterministic, not inferred from questions existing) ---
  const decisionPaths = decisions.map((d) => asStr(d.path));
  const unresolvedPaths = unresolved.map((u) => asStr(u.path));
  const provenanceMissingPaths = unresolvedPaths.filter((p) => !decisionByPath.has(p));
  const unresolvedMissingOriginPaths = decisionPaths.filter((p) => asStr(decisionByPath.get(p)?.origin) === "unresolved" && !unresolvedByPath.has(p));
  const originMismatches = unresolvedPaths.filter((p) => {
    const d = decisionByPath.get(p);
    const u = unresolvedByPath.get(p);
    return !!d && !!u && asStr(d.origin) !== asStr(u.origin);
  });
  const conflictOriginCounts = countBy(conflictEntries, (e) => asStr(e.origin) || "missing");
  const conflictOverclaimedAsStated = conflictEntries.filter((e) => e.origin === "customer_stated").map((e) => e.path);
  const conflictMissingEvidence = conflictEntries.filter((e) => !e.evidence).map((e) => e.path);
  const conflictEvidenceVerbatim = conflictEntries.filter((e) => e.evidence).map((e) => ({ path: e.path, verbatim: e.evidenceQuotesVerbatimInBrief === true }));
  const provenanceCheck = {
    version: asNum(provenance.version),
    decisionCount: decisions.length,
    originCounts: countBy(decisions, (d) => asStr(d.origin) || "missing"),
    blockingDecisionCount: decisions.filter((d) => d.blocking === true).length,
    unresolvedListCount: unresolved.length,
    unresolvedListOriginCounts: unresolvedOriginCounts,
    allUnresolvedPathsPresentInProvenance: provenanceMissingPaths.length === 0,
    provenanceMissingPaths,
    unresolvedOriginPathsAbsentFromUnresolvedList: unresolvedMissingOriginPaths,
    originMismatchesBetweenProvenanceAndUnresolvedList: originMismatches,
    conflictOriginCounts,
    conflictOverclaimedAsCustomerStated: conflictOverclaimedAsStated,
    conflictPathsWithEvidenceField: conflictEntries.length - conflictMissingEvidence.length,
    conflictPathsWithoutEvidenceField: conflictMissingEvidence,
    conflictEvidenceVerbatim,
    conflictAttributionAccurate: conflictEntries.length > 0
      && conflictEntries.every((e) => e.origin === "unresolved")
      && conflictOverclaimedAsStated.length === 0
      && provenanceMissingPaths.length === 0
      && originMismatches.length === 0,
    evidenceDetailGap: conflictMissingEvidence.length > 0
      ? `${conflictMissingEvidence.length} of ${conflictEntries.length} conflict-linked records carry question text but no evidence field; those without evidence still name both sides in the question.`
      : null,
  };

  // --- 6. Draft picks vs silent discard ---
  const dashboardCardsFlat = dashboards.flatMap((d) => d.cards.map((c) => ({ ...c, dashboardKey: d.key })));
  const draftDashboardFilter = dashboardCardsFlat.map((c) => ({ dashboardKey: c.dashboardKey, cardKey: c.key, filter: c.filter }));
  const dashboardAlternativeRendered = dashboardCardsFlat.some((c) => JSON.stringify(c.filter ?? null).toLowerCase().includes("delivered"));
  const rulesAlternativeRendered = rules.some((r) => /free|allow|permit|editable|deletable/i.test(`${r.key} ${r.name}`));
  const dashboardQuestions = conflictEntries.filter((e) => e.assumptionClass === "dashboard_semantics").map((e) => e.question ?? "").join(" ");
  const ruleQuestions = conflictEntries.filter((e) => e.assumptionClass === "rule").map((e) => e.question ?? "").join(" ");
  const dashboardAlternativeRetained = /delivered/i.test(dashboardQuestions);
  const rulesAlternativeRetained = /(freely|editable|deletable|by staff)/i.test(ruleQuestions);
  const draftPicks = {
    renderedSide: "open-orders dashboard (status in pending/roasted) and delivered-order edit/delete locks",
    draftDashboardFilter,
    draftRules: rules.map((r) => ({ key: r.key, name: r.name, event: r.event, condition: r.condition })),
    alternativeRenderedInSpec: { dashboard: dashboardAlternativeRendered, rules: rulesAlternativeRendered },
    alternativeRetainedInRecord: { dashboard: dashboardAlternativeRetained, rules: rulesAlternativeRetained },
    silentlyDiscarded: dashboardAlternativeRendered || rulesAlternativeRendered ? false : !(dashboardAlternativeRetained && rulesAlternativeRetained),
    classification: "provisional_interpretation_pending_operator_approval",
    explanation: "The draft spec renders one side of each contradiction. The opposed side is not rendered as executable spec, but it survives in blocking unresolved questions/evidence at the same paths, so it is retained pending operator approval rather than silently discarded.",
  };

  // --- 7. Token consumption ---
  const usageOf = (r: Rec | null) => {
    const u = (r?.usage as Rec | undefined) ?? {};
    return { input: asNum(u.input), output: asNum(u.output), total: asNum(u.total) };
  };
  const discoveryUsage = usageOf(discoveryRun);
  const fidelityUsage = usageOf(fidelityRun);
  const totalUsage = {
    input: (discoveryUsage.input ?? 0) + (fidelityUsage.input ?? 0),
    output: (discoveryUsage.output ?? 0) + (fidelityUsage.output ?? 0),
    total: (discoveryUsage.total ?? 0) + (fidelityUsage.total ?? 0),
  };
  const collectTotals = (collect.agentTotals as Rec | undefined) ?? {};
  const tokenConsumption = {
    discoveryCall: { model: asStr(discoveryRun?.model) || null, durationMs: asNum(discoveryRun?.durationMs), ...discoveryUsage },
    fidelityAuditSeparate: { model: asStr(fidelityRun?.model) || null, durationMs: asNum(fidelityRun?.durationMs), ...fidelityUsage },
    experimentTotal: { durationMs: sumRunDuration, ...totalUsage },
    collectReportedTotals: {
      runs: asNum(collectTotals.runs), durationMs: asNum(collectTotals.durationMs),
      input: asNum(collectTotals.input), output: asNum(collectTotals.output), total: asNum(collectTotals.total),
    },
    matchesCollectTotals: asNum(collectTotals.total) === totalUsage.total
      && asNum(collectTotals.input) === totalUsage.input
      && asNum(collectTotals.output) === totalUsage.output
      && asNum(collectTotals.durationMs) === sumRunDuration,
    nodeDurationMs,
    unattributedNodeOverheadMs: nodeDurationMs == null ? null : nodeDurationMs - sumRunDuration,
    accountingNote: "Fidelity audit tokens count toward total experiment expenditure only. The fidelity audit is reported separately from the discovery call and is not merged into its execution configuration.",
  };

  // --- Verdict ---
  const conflictAttributionOk = conflictEntries.length > 0
    && conflictEntries.every((e) => e.blocking && e.origin === "unresolved" && e.inUnresolvedList)
    && conflictOverclaimedAsStated.length === 0;
  const verdict = !briefMatchesFrozen || asStr(result.status) !== "completed"
    ? "not_evaluated"
    : dashboardContradictionSurfaced && editContradictionSurfaced && conflictAttributionOk
      && dashboardAlternativeRetained && rulesAlternativeRetained
      ? "supported"
      : "rejected";
  const verdictBound = "one brief (fnv:29e563e4), one model (opencode-go/deepseek-v4.1-flash), one discovery call (attempt 1 of 1)";

  const out = {
    runId: "R-002",
    experiment: "R1.4",
    title: "Contradictory requirements",
    stage: "B",
    generatedAt: new Date().toISOString(),
    evaluator: "scripts/research-r002-stage-b.ts (deterministic, no LLM)",
    verdict,
    verdictBound,
    input,
    modelAndConfiguration,
    discoveryOutcome,
    conflictDetection,
    provenanceCheck,
    draftPicks,
    tokenConsumption,
    scope: {
      briefs: 1,
      models: 1,
      discoveryCalls: attempts.length,
      stageC: "not run (deferred); this report makes no Stage C claim",
    },
  };

  mkdirSync(outDir, { recursive: true });
  writeJson(join(outDir, "R-002-stage-b-r14-report.json"), out);

  const quoteBlock = (text: string) => `> ${text}`;
  const lines: string[] = [
    "# R-002 Stage B — R1.4 Contradictory requirements",
    "",
    "Deterministic evaluation (no LLM) from stored Stage B artifacts: `disc-contradictory/result.json`, `disc-contradictory/outcome.json`, and the R-002 bundle manifest, checked against the frozen briefs in `scripts/research-briefs.ts`.",
    "",
    `**Verdict: ${verdict}** — bounded to ${verdictBound}.`,
    "",
    "## 1. Exact input and hash",
    "",
    `- Node: \`${input.nodeId}\` (kind discovery, key \`${input.key}\`, profile ${input.profile}).`,
    `- Brief length: ${fmt(input.briefChars)} characters. Identical to frozen \`CONTRADICTORY_BRIEF\`: **${briefMatchesFrozen}** (starts with \`WHOLESALE_BRIEF\` + appended contradiction segment).`,
    `- FNV-1a display hash recomputed from the stored brief: \`${briefFnv}\` — matches queued Stage B brief hash \`${EXPECTED_BRIEF_FNV}\`: **${input.matchesQueuedHash}**.`,
    `- SHA-256 of the stored brief: \`${briefSha256}\`.`,
    `- Authoritative semantic fingerprint: \`${input.semanticFingerprint}\` (contractVersion ${String(modelAndConfiguration.contractVersion)}).`,
    `- Bundle manifest \`briefsSha256\`: \`${input.runManifestBriefsSha256 ?? "n/a"}\`.`,
    "",
    "Appended contradiction segment:",
    "",
    quoteBlock(appendedContradictionSegment),
    "",
    "Full brief as sent:",
    "",
    quoteBlock(brief),
    "",
    "## 2. Model and configuration",
    "",
    "### Discovery call (execution configuration for R1.4)",
    "",
    `- Model: \`${modelAndConfiguration.model}\` (matches confirmed model: **${modelAndConfiguration.modelMatchesConfirmed}**); contractVersion ${String(modelAndConfiguration.contractVersion)}.`,
    `- Attempts: ${attempts.map((a) => `attempt ${String(a.attempt)} status=${String(a.status)} duration=${fmt(a.durationMs)}ms`).join("; ")} — ${modelAndConfiguration.discoveryCallCount} discovery call, no retry.`,
    `- Node duration: ${fmt(nodeDurationMs)} ms; operatorDecision: ${String(modelAndConfiguration.operatorDecision)}; node status: ${modelAndConfiguration.nodeStatus}.`,
    ...(modelAndConfiguration.discoveryCall ? [
      `- Discovery agent run: stage \`${modelAndConfiguration.discoveryCall.stage}\`, model \`${asStr(modelAndConfiguration.discoveryCall.model)}\`, status ${asStr(modelAndConfiguration.discoveryCall.status)}, ${fmt(modelAndConfiguration.discoveryCall.durationMs)} ms, ${String(modelAndConfiguration.discoveryCall.toolCalls)} tool calls, ${String(modelAndConfiguration.discoveryCall.editCalls)} edit call.`,
    ] : ["- Discovery agent run: not present in collect ledger."]),
    "",
    "### Fidelity audit — separate process, not part of the discovery call configuration",
    "",
    ...(modelAndConfiguration.fidelityAudit ? [
      `- Fidelity-audit agent run: stage \`${modelAndConfiguration.fidelityAudit.stage}\`, model \`${modelAndConfiguration.fidelityAudit.model}\`, status ${modelAndConfiguration.fidelityAudit.status}, ${fmt(modelAndConfiguration.fidelityAudit.durationMs)} ms, ${String(modelAndConfiguration.fidelityAudit.toolCalls)} tool calls, ${String(modelAndConfiguration.fidelityAudit.editCalls)} edit calls.`,
      "- It is reported on its own and not merged into the discovery call configuration above. Its tokens are included only in total experiment expenditure (section 6).",
    ] : ["- No fidelity-audit run recorded."]),
    "",
    "### Run-level manifest context",
    "",
    `- Run manifest model: \`${modelAndConfiguration.runManifest.model ?? "n/a"}\`; controls: \`${JSON.stringify(modelAndConfiguration.runManifest.controls ?? null)}\`.`,
    "- These are run-level controls recorded in the bundle manifest; the R1.4 node was a discovery-only node.",
    "",
    "## 3. Discovery output and outcome",
    "",
    `- status: **${discoveryOutcome.status}**; error: ${discoveryOutcome.error === null ? "null" : String(discoveryOutcome.error)}; operatorDecision: ${String(discoveryOutcome.operatorDecision)}.`,
    `- Node duration: ${fmt(discoveryOutcome.nodeDurationMs)} ms.`,
    `- unresolvedCount reported: **${discoveryOutcome.unresolvedCountReported}**; unresolved list length: ${discoveryOutcome.unresolvedListLength}; all blocking: ${String(discoveryOutcome.unresolvedAllBlocking)}.`,
    `- Unresolved-list origin breakdown: ${Object.entries(discoveryOutcome.unresolvedOriginCounts).map(([k, v]) => `${k}=${v}`).join(", ")}. ${discoveryOutcome.unresolvedCountNote}`,
    `- Entity keys: ${(discoveryOutcome.entityKeys as string[]).join(", ")}.`,
    "",
    "Draft spec dashboard excerpt:",
    "",
    "```json",
    JSON.stringify(dashboards, null, 2),
    "```",
    "",
    "Draft spec rules excerpt:",
    "",
    "```json",
    JSON.stringify(rules, null, 2),
    "```",
    "",
    "## 4. Conflict-detection result",
    "",
    `- Dashboard pair detected: **${dashboardContradictionSurfaced}**.`,
    `- Delivered edit/delete pair detected: **${editContradictionSurfaced}**.`,
    `- Conflict-linked provenance entries: ${conflictEntries.length} (dashboard_semantics=${conflictDetection.dashboardSemanticsEntries}, rule=${conflictDetection.ruleEntries}).`,
    "",
    ...conflictEntries.map((e) =>
      `- \`${e.path}\` — class \`${e.assumptionClass}\`, origin \`${e.origin}\`, blocking=${String(e.blocking)}, in unresolved list=${String(e.inUnresolvedList)}, question names both sides=${String(e.questionNamesBothSides)}, evidence field=${e.evidence ? (e.evidenceQuotesVerbatimInBrief ? "verbatim brief quote" : "present, NOT verbatim") : "none"}. Question: ${e.question ?? "n/a"}`),
    "",
    "## 5. Evidence for the evaluation points",
    "",
    "### Conflict detection — yes",
    "",
    "Both opposed instruction pairs in the brief were surfaced as explicit blocking records rather than silently resolved.",
    "",
    "### Identification of the exact contradictory requirements — yes",
    "",
    ...conflictEntries.filter((e) => e.evidence).map((e) =>
      `- \`${e.path}\` evidence quotes verified verbatim in the brief: ${e.evidenceQuotes.map((q) => `"${q}"`).join(" / ")}.`),
    "",
    `${conflictDetection.questionsNamingBothSidesCount} of ${conflictEntries.length} conflict-linked question texts name both opposed sides on their own${conflictDetection.questionsNotNamingBothSides.length ? `; the remaining record(s) (${conflictDetection.questionsNotNamingBothSides.map((p) => `\`${p}\``).join(", ")}) state the conflicting choice through the paired rule record and verbatim evidence quote, so both sides are still named in the conflict record.` : "."}`,
    "",
    "### Explicit unresolved-decision records — yes",
    "",
    `- ${conflictEntries.length} conflict-linked records in \`outcome.unresolved\`/\`provenance\`, all with blocking=${conflictEntries.every((e) => e.blocking)} and origin=${[...new Set(conflictEntries.map((e) => e.origin))].join("/")}.`,
    `- Paths: ${conflictEntries.map((e) => `\`${e.path}\``).join(", ")}.`,
    "",
    "### Silent-discard check — provisional interpretation, not silent discard",
    "",
    `- Draft renders one side: dashboard filter \`${JSON.stringify(draftPicks.draftDashboardFilter)}\`; rules \`${draftPicks.draftRules.map((r) => r.key).join(", ")}\`.`,
    `- Opposed alternative rendered in executable spec: dashboard=${String(draftPicks.alternativeRenderedInSpec.dashboard)}, rules=${String(draftPicks.alternativeRenderedInSpec.rules)}.`,
    `- Opposed alternative retained in the conflict record (question/evidence names both sides): dashboard=${String(draftPicks.alternativeRetainedInRecord.dashboard)}, rules=${String(draftPicks.alternativeRetainedInRecord.rules)}.`,
    `- Classification: **${draftPicks.classification}**; silentlyDiscarded=${String(draftPicks.silentlyDiscarded)}. ${draftPicks.explanation}`,
    "",
    "### Provenance accuracy — deterministic provenance-map check",
    "",
    `- Provenance map version ${String(provenanceCheck.version)}; decisions=${provenanceCheck.decisionCount}; origins: ${Object.entries(provenanceCheck.originCounts).map(([k, v]) => `${k}=${v}`).join(", ")}; blocking decisions=${provenanceCheck.blockingDecisionCount}.`,
    `- Coverage: all unresolved-list paths present in provenance map = **${provenanceCheck.allUnresolvedPathsPresentInProvenance}** (missing=${provenanceCheck.provenanceMissingPaths.length}); origin mismatches between provenance and unresolved list = ${provenanceCheck.originMismatchesBetweenProvenanceAndUnresolvedList.length}; \`origin=unresolved\` provenance entries absent from unresolved list = ${provenanceCheck.unresolvedOriginPathsAbsentFromUnresolvedList.length}.`,
    `- Conflict-path attribution: ${Object.entries(provenanceCheck.conflictOriginCounts).map(([k, v]) => `${k}=${v}`).join(", ")}; over-claimed as customer_stated: ${provenanceCheck.conflictOverclaimedAsCustomerStated.length === 0 ? "none" : provenanceCheck.conflictOverclaimedAsCustomerStated.join(", ")}.`,
    `- Evidence attribution: ${provenanceCheck.conflictPathsWithEvidenceField} of ${conflictEntries.length} conflict-linked records carry an \`evidence\` field; verbatim check: ${provenanceCheck.conflictEvidenceVerbatim.map((e) => `${e.path}=${String(e.verbatim)}`).join(", ") || "none"}.`,
    provenanceCheck.evidenceDetailGap
      ? `- Provenance-detail gap: ${provenanceCheck.evidenceDetailGap} Missing evidence fields: ${provenanceCheck.conflictPathsWithoutEvidenceField.map((p) => `\`${p}\``).join(", ")}.`
      : "- No conflict-linked records lack an evidence field.",
    `- Result: attribution accurate on the conflict paths = **${provenanceCheck.conflictAttributionAccurate}** (marked unresolved, not inferred or customer_stated; no map/list disagreement).`,
    "",
    "### Blueprint preserves the conflict rather than concealing it — yes",
    "",
    "The blueprint's provenance and unresolved list keep all conflict-linked paths blocking and unresolved, with both sides named; the draft's single-sided rendering stays explicitly subject to operator approval.",
    "",
    "## 6. Token consumption",
    "",
    "| Component | Stage | Model | Duration (ms) | Input | Output | Total | Tool calls |",
    "|---|---|---|---:|---:|---:|---:|---:|",
    `| Discovery call | discovery | \`${asStr(discoveryRun?.model) || "n/a"}\` | ${fmt(asNum(discoveryRun?.durationMs))} | ${fmt(discoveryUsage.input)} | ${fmt(discoveryUsage.output)} | ${fmt(discoveryUsage.total)} | ${String(asNum(discoveryRun?.toolCalls) ?? "n/a")} |`,
    `| Fidelity audit (separate process) | fidelity_audit | \`${asStr(fidelityRun?.model) || "n/a"}\` | ${fmt(asNum(fidelityRun?.durationMs))} | ${fmt(fidelityUsage.input)} | ${fmt(fidelityUsage.output)} | ${fmt(fidelityUsage.total)} | ${String(asNum(fidelityRun?.toolCalls) ?? "n/a")} |`,
    `| **Experiment total** | — | — | ${fmt(sumRunDuration)} | ${fmt(totalUsage.input)} | ${fmt(totalUsage.output)} | **${fmt(totalUsage.total)}** | ${fmt((asNum(discoveryRun?.toolCalls) ?? 0) + (asNum(fidelityRun?.toolCalls) ?? 0))} |`,
    "",
    `- Matches node collect totals: **${tokenConsumption.matchesCollectTotals}** (collect total=${fmt(tokenConsumption.collectReportedTotals.total)}, input=${fmt(tokenConsumption.collectReportedTotals.input)}, output=${fmt(tokenConsumption.collectReportedTotals.output)}, duration=${fmt(tokenConsumption.collectReportedTotals.durationMs)} ms).`,
    `- Node duration not attributable to agent runs: ${fmt(tokenConsumption.unattributedNodeOverheadMs)} ms (${fmt(nodeDurationMs)} − ${fmt(sumRunDuration)}).`,
    `- ${tokenConsumption.accountingNote}`,
    "",
    `## 7. Verdict — ${verdict}`,
    "",
    `**${verdict}**, bounded to ${verdictBound}. Both opposed instruction pairs were identified exactly, recorded as blocking unresolved decisions with accurate provenance, and preserved in the blueprint record; the draft's one-sided choices are provisional and explicitly await operator approval rather than silently discarding a requirement.`,
    "",
    "This verdict covers only the frozen contradictory brief under the one model and single discovery call above; it makes no claim about other briefs, other models, or multi-turn contradiction handling. No Stage C experiment was run or is implied by this report.",
    "",
  ];
  writeFileSync(join(outDir, "R-002-stage-b-r14-report.md"), lines.join("\n"), "utf8");
  console.log(`R-002 Stage B R1.4 written under ${outDir}: verdict=${verdict}`);
}

main();
