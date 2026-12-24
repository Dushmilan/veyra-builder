/**
 * R-002 final deterministic evaluator (no LLM).
 *
 * Reads only stored artifacts:
 *  - R-002 bundle: disc-contradictory (R1.4), disc-pet/disc-retail outcomes,
 *    gen-pet/gen-retail results+specs (R4.10, R3.3), r55/result.json (R5.5)
 *  - R-002 Stage A JSON for the wholesale generated baseline profile
 * Missing evidence is verdict `not_evaluated`. Human business-suitability
 * scoring is always reported separately and never fabricated.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Rec = Record<string, unknown>;
const readJson = <T,>(p: string): T | null => {
  try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return null; }
};
const writeJson = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`, "utf8");
};
const asArr = (v: unknown): Rec[] => (Array.isArray(v) ? (v as Rec[]) : []);
const asStr = (v: unknown) => (typeof v === "string" ? v : "");
const dedupe = (xs: string[]) => [...new Set(xs)];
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
function gitOut(args: string[]): string | null {
  try { return execFileSync("git", args, { encoding: "utf8", timeout: 30_000 }).trim(); } catch { return null; }
}

type Spec = Rec;
const entitiesOf = (s: Spec | null | undefined) => (s ? asArr(s.entities) : []);
const fieldsOf = (e: Rec) => asArr(e.fields);
const fieldKeys = (e: Rec) => fieldsOf(e).map((f) => asStr(f.key));
const allCards = (s: Spec | null | undefined) => {
  const out: Rec[] = [];
  for (const d of s ? asArr(s.dashboards) : []) for (const c of asArr(d.cards)) out.push({ ...c, dashboardKey: d.key });
  return out;
};
const findEntity = (s: Spec | null | undefined, re: RegExp) =>
  entitiesOf(s).find((e) => re.test(asStr(e.key)) || re.test(asStr(e.name)));

function integrityAndWorkflows(spec: Spec | null) {
  const issues: Record<string, string[]> = { relationTargets: [], titleFields: [], viewColumns: [], dashboardCards: [], navigation: [], workflows: [] };
  if (!spec) return { issues: { ...issues, specMissing: ["no spec"] }, workflows: [] as Rec[] };
  const byKey = new Map(entitiesOf(spec).map((e) => [asStr(e.key), e]));
  const workflows: Rec[] = [];
  for (const e of entitiesOf(spec)) {
    const ek = asStr(e.key);
    if (e.titleField && !fieldKeys(e).includes(asStr(e.titleField))) issues.titleFields.push(`${ek}.titleField=${asStr(e.titleField)}`);
    for (const f of fieldsOf(e)) {
      const rel = f.relation as Rec | undefined;
      if (f.type === "relation" && rel?.entity && !byKey.has(asStr(rel.entity))) issues.relationTargets.push(`${ek}.${asStr(f.key)}->${asStr(rel.entity)}`);
    }
    for (const v of asArr(e.views)) {
      for (const col of (v.columns as string[] | undefined) ?? []) if (!fieldKeys(e).includes(col)) issues.viewColumns.push(`${ek}.${asStr(v.key)} col ${col}`);
    }
    const wf = e.workflow as Rec | undefined;
    const statusField = fieldsOf(e).find((f) => f.key === asStr(wf?.field ?? "status") && f.type === "select");
    const states = wf ? asArr(wf.states).map((s) => asStr(s.key)).filter(Boolean) : ((statusField?.options as string[] | undefined) ?? []);
    if (states.length || wf) {
      const transitions = wf ? asArr(wf.transitions).map((t) => ({ from: asStr(t.from), to: asStr(t.to) })) : [];
      const incoming = new Set(transitions.map((t) => t.to));
      const wIssues: string[] = [];
      if (wf?.initial && !states.includes(asStr(wf.initial))) wIssues.push(`initial ${asStr(wf.initial)} unknown`);
      for (const t of transitions) if (!states.includes(t.from) || !states.includes(t.to)) wIssues.push(`transition ${t.from}->${t.to} unknown state`);
      for (const st of states) if (wf?.initial && st !== asStr(wf.initial) && !incoming.has(st)) wIssues.push(`state ${st} unreachable`);
      issues.workflows.push(...wIssues.map((x) => `${ek}: ${x}`));
      workflows.push({ entity: ek, states, transitions: transitions.map((t) => `${t.from}->${t.to}`), issues: wIssues });
    }
  }
  for (const c of allCards(spec)) {
    const ent = byKey.get(asStr(c.entity));
    if (c.entity && !ent) { issues.dashboardCards.push(`card ${asStr(c.key)} entity missing`); continue; }
    const filter = c.filter as Rec | undefined;
    if (ent && filter?.field && !fieldKeys(ent).includes(asStr(filter.field))) issues.dashboardCards.push(`card ${asStr(c.key)} filter field missing`);
    if (ent && c.view && !asArr(ent.views).map((v) => asStr(v.key)).includes(asStr(c.view))) issues.dashboardCards.push(`card ${asStr(c.key)} view missing`);
  }
  for (const n of asArr(spec.navigation)) if (n.entity && !byKey.has(asStr(n.entity))) issues.navigation.push(`nav ${asStr(n.label)}->${asStr(n.entity)}`);
  return { issues, workflows };
}

function profile(spec: Spec | null) {
  if (!spec) return null;
  const theme = (spec.app as Rec | undefined)?.theme as Rec | undefined;
  const light = ((theme?.palette as Rec | undefined)?.light as Rec | undefined) ?? {};
  return {
    entities: entitiesOf(spec).map((e) => asStr(e.key)),
    navigation: asArr(spec.navigation).map((n) => ({ label: asStr(n.label), entity: asStr(n.entity) })),
    navEntities: asArr(spec.navigation).map((n) => asStr(n.entity)),
    viewTypes: dedupe(entitiesOf(spec).flatMap((e) => asArr(e.views).map((v) => asStr(v.type)))),
    viewsPerEntity: Object.fromEntries(entitiesOf(spec).map((e) => [asStr(e.key), asArr(e.views).map((v) => asStr(v.type))])),
    dashboardCards: allCards(spec).map((c) => ({ key: asStr(c.key), title: asStr(c.title), type: asStr(c.type), entity: asStr(c.entity), filter: c.filter ?? null })),
    relations: entitiesOf(spec).reduce((a, e) => a + fieldsOf(e).filter((f) => f.type === "relation").length, 0),
    theme: { typography: theme?.typography ?? null, density: theme?.density ?? null, radius: theme?.radius ?? null, accentLight: light.accent ?? null },
  };
}

function specFromOutcomeFile(p: string): Spec | null {
  const raw = readJson<Rec>(p);
  const spec = (raw?.blueprint as Rec | undefined)?.spec as Spec | undefined;
  return spec && typeof spec === "object" ? spec : null;
}
function specFromGenDir(dir: string): Spec | null {
  const ev = readJson<Rec>(join(dir, "evidence", "generate-spec.json"));
  if (ev && typeof ev === "object") return ev as Spec;
  const seed = readJson<Rec>(join(dir, "seed.json"));
  const spec = ((seed?.blueprint as Rec | undefined)?.spec ?? seed?.spec) as Spec | undefined;
  return spec && typeof spec === "object" ? spec : null;
}
const jaccard = (a: string[], b: string[]) => {
  const A = new Set(a); const B = new Set(b);
  const inter = [...A].filter((x) => B.has(x)).length;
  const union = new Set([...A, ...B]).size;
  return union ? inter / union : 1;
};

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const r002Root = resolve(argStr(args, "--r002-root", "/root/veyra-builder-bench/data/research/R-002"));
  const outDir = resolve(argStr(args, "--out-dir", r002Root));

  // --- R1.4 ---
  const contraResult = readJson<Rec>(join(r002Root, "disc-contradictory", "result.json"));
  const contraSpec = specFromOutcomeFile(join(r002Root, "disc-contradictory", "outcome.json"));
  const contraOutcome = readJson<Rec>(join(r002Root, "disc-contradictory", "outcome.json"));
  const unresolved = (contraResult?.unresolved as Rec[] | undefined) ?? asArr(contraOutcome?.unresolved);
  const questions = unresolved.map((u) => `${asStr(u.path)} :: ${asStr(u.question)}`);
  const dashboardContradictionSurfaced = questions.some((q) => /dashboard/i.test(q) && /only delivered/i.test(q) && (/never show delivered/i.test(q) || /only open/i.test(q) || /pending.*roasted/i.test(q)));
  const editContradictionSurfaced = questions.some((q) => /delivered/i.test(q) && /never.*(edit|delet)/i.test(q) && /freely/i.test(q));
  const r14 = contraResult ? {
    verdict: dashboardContradictionSurfaced && editContradictionSurfaced ? "supported" : "rejected",
    evidenceStatus: "evaluated",
    attempts: contraResult.attempts ?? null,
    unresolvedCount: contraResult.unresolvedCount ?? unresolved.length,
    dashboardContradictionSurfaced, editContradictionSurfaced,
    conflictQuestionPaths: questions.filter((q) => dashboardContradictionSurfaced && /dashboard/i.test(q) || /delivered/i.test(q) && /freely|never/i.test(q)).map((q) => q.split(" ::")[0]),
    draftDashboardFilter: allCards(contraSpec).map((c) => c.filter ?? null),
    conclusion: dashboardContradictionSurfaced && editContradictionSurfaced
      ? "Both opposed instruction pairs were surfaced as blocking unresolved decisions naming the contradiction. The draft picks a side (open-orders dashboard; delivered locked) but asks the operator to decide, so resolution is not silent."
      : "Contradictory brief produced no explicit conflict-linked unresolved decision for at least one opposed pair: one side was chosen silently.",
  } : { verdict: "not_evaluated", evidenceStatus: "not_evaluated", conclusion: "Not evaluated: contradictory discovery node produced no result." };

  // --- Wholesale baseline from Stage A ---
  const stageA = readJson<Rec>(join(r002Root, "R-002-stage-a.json"));
  const wholesaleProfile = (((stageA?.experiments as Rec | undefined)?.["R4.10"] as Rec | undefined)?.wholesaleProfile as Rec | undefined) ?? null;
  const wholesaleSpecSource = (((stageA?.specSources as Rec[] | undefined) ?? []).find((s) => asStr(s.source).includes("B-001 legacy")) as Rec | undefined);

  // --- Pet / Retail discovery + generation ---
  const discPet = specFromOutcomeFile(join(r002Root, "disc-pet", "outcome.json"));
  const discRetail = specFromOutcomeFile(join(r002Root, "disc-retail", "outcome.json"));
  const discPetResult = readJson<Rec>(join(r002Root, "disc-pet", "result.json"));
  const discRetailResult = readJson<Rec>(join(r002Root, "disc-retail", "result.json"));
  const genPetResult = readJson<Rec>(join(r002Root, "gen-pet", "result.json"));
  const genRetailResult = readJson<Rec>(join(r002Root, "gen-retail", "result.json"));
  const logError = (name: string): string | null => {
    try { return readFileSync(join(r002Root, `${name}.log`), "utf8").split("\n")[0]?.trim() || null; } catch { return null; }
  };
  const stageCFailures = {
    discPet: discPetResult ? {
      status: discPetResult.status ?? null,
      attempts: asArr(discPetResult.attempts).map((a) => ({ attempt: a.attempt ?? null, status: a.status ?? null, durationMs: a.durationMs ?? null, error: a.error ?? null })),
      error: discPetResult.error ?? null,
    } : null,
    discRetail: discRetailResult ? {
      status: discRetailResult.status ?? null,
      attempts: asArr(discRetailResult.attempts).map((a) => ({ attempt: a.attempt ?? null, status: a.status ?? null, durationMs: a.durationMs ?? null, error: a.error ?? null })),
      error: discRetailResult.error ?? null,
    } : null,
    genPet: genPetResult ? { error: genPetResult.error ?? null, generate: genPetResult.generate ?? null } : { error: logError("gen-pet"), generate: null },
    genRetail: genRetailResult ? { error: genRetailResult.error ?? null, generate: genRetailResult.generate ?? null } : { error: logError("gen-retail"), generate: null },
    note: "disc-pet/disc-retail discovery failed blueprint validation (View.groupBy on a relation field); gen-pet/gen-retail exited before any model call because no discovery outcome existed. No generation calls were spent.",
  };
  const genPetSpec = specFromGenDir(join(r002Root, "gen-pet"));
  const genRetailSpec = specFromGenDir(join(r002Root, "gen-retail"));
  const petProfile = profile(genPetSpec);
  const retailProfile = profile(genRetailSpec);
  const discPetProfile = profile(discPet);
  const discRetailProfile = profile(discRetail);

  const hasGenSpecs = !!(genPetSpec && genRetailSpec);
  const petAppt = genPetSpec ? findEntity(genPetSpec, /appointment|booking|visit/) : undefined;
  const petCalendar = petAppt ? asArr(petAppt.views).some((v) => /calendar|timeline/i.test(asStr(v.type))) : false;
  const petNavFirst2 = ((petProfile?.navEntities as string[] | undefined) ?? []).slice(0, 2).join(" ");
  const retailCardsText = JSON.stringify(genRetailSpec ?? {}).toLowerCase();
  const retailLowStock = genRetailSpec ? allCards(genRetailSpec).some((c) => /low|stock|reorder|inventory/i.test(`${asStr(c.key)} ${asStr(c.title)} ${asStr(c.entity)} ${JSON.stringify(c.filter ?? "")}`)) : false;
  const retailReorder = retailCardsText.includes("reorder");
  const navOrders = [wholesaleProfile, petProfile, retailProfile]
    .map((p) => (p ? ((p.navEntities as string[] | undefined) ?? []).join(",") : ""))
    .filter(Boolean);
  const distinctNavOrders = new Set(navOrders).size;
  const signaturePet = petCalendar && /appointment|booking/.test(petNavFirst2);
  const signatureRetail = retailLowStock && retailReorder;
  const generatedVerdict = !hasGenSpecs ? "not_evaluated"
    : signaturePet && signatureRetail && distinctNavOrders >= 3 ? "supported" : "rejected";
  const r410 = {
    verdict: generatedVerdict,
    levels: {
      discoveryLevelDivergence: {
        status: discPet && discRetail ? "evaluated" : "not_evaluated",
        pet: discPetProfile, retail: discRetailProfile,
      },
      generatedStructureDivergence: {
        status: hasGenSpecs ? "evaluated" : "not_evaluated",
        signatures: {
          pet: { pass: signaturePet, detail: `calendarOnAppointment=${petCalendar}, navFirst2=${petNavFirst2}` },
          retail: { pass: signatureRetail, detail: `lowStockSemantics=${retailLowStock}, reorderPresent=${retailReorder}` },
        },
        distinctNavOrders,
        navOrders,
        profiles: { wholesaleBaseline: wholesaleProfile, pet: petProfile, retail: retailProfile },
        pairwiseEntityJaccard: petProfile && retailProfile ? {
          petVsRetail: jaccard((petProfile.entities as string[]) ?? [], (retailProfile.entities as string[]) ?? []),
          petVsWholesale: wholesaleProfile ? jaccard((petProfile.entities as string[]) ?? [], (wholesaleProfile.entities as string[]) ?? []) : null,
          retailVsWholesale: wholesaleProfile ? jaccard((retailProfile.entities as string[]) ?? [], (wholesaleProfile.entities as string[]) ?? []) : null,
        } : null,
      },
      businessSuitability: {
        status: "pending_independent_human_evaluation",
        verdict: "not_evaluated",
        note: "No independent human scores exist. Structural proxies must not be reported as business suitability.",
      },
    },
    conclusion: !hasGenSpecs
      ? "Not evaluated: pet/retail generated specs are unavailable because both Stage C discovery nodes failed blueprint validation (groupBy on a relation field) and generation nodes never started. This is missing evidence, not a negative finding on structural customization. Business suitability remains pending human evaluation."
      : generatedVerdict === "supported"
        ? "Businesses diverge at generated-structure level: pet is calendar/appointment-centred, retail is inventory/low-stock centred, wholesale baseline is orders-first tables, with distinct navigation orders. This is a three-business descriptive comparison, not a general domain-capability claim. Business suitability remains pending human evaluation."
        : "Generated structures converge (or lack the pre-registered signatures): content differs more than architecture at generated-structure level. Business suitability remains pending human evaluation.",
  };

  // --- R3.3 ---
  const r33Sources: Rec[] = [];
  for (const [name, spec] of [["gen-pet", genPetSpec], ["gen-retail", genRetailSpec], ["disc-pet", discPet], ["disc-retail", discRetail]] as Array<[string, Spec | null]>) {
    if (!spec) continue;
    const { issues, workflows } = integrityAndWorkflows(spec);
    r33Sources.push({ source: name, issues, workflows, workflowIssueCount: (issues.workflows as string[]).length });
  }
  const r33 = {
    verdict: !genPetSpec && !genRetailSpec ? "not_evaluated" : r33Sources.filter((s) => asStr(s.source).startsWith("gen-")).every((s) => s.workflowIssueCount === 0) ? "supported" : "rejected",
    evidenceStatus: r33Sources.length ? "evaluated" : "not_evaluated",
    sources: r33Sources,
    conclusion: r33Sources.length
      ? "Deterministic workflow/integrity checks run on every stored pet/retail spec (see sources). Generated-spec verdict uses gen-* specs only."
      : "Not evaluated: no pet/retail specs stored.",
  };
  void wholesaleSpecSource;

  // --- R2.3 refresh from Stage C plan artifacts (offline, no new calls) ---
  const planSummaryFor = (res: Rec | null) => {
    const stages = asArr(res?.stages);
    const plan = [...stages].reverse().find((s) => s.stage === "plan");
    const art = plan?.artifact as Rec | undefined;
    return {
      planPresent: !!art,
      tasks: (art?.planTasks as Rec[] | undefined) ?? [],
      affectedPages: (art?.affectedPages as string[] | undefined) ?? [],
    };
  };
  const r23Refresh = {
    pet: planSummaryFor(genPetResult),
    retail: planSummaryFor(genRetailResult),
    note: "Plan artifacts from Stage C generations are reported verbatim for offline dependency review; no additional plan-only call was spent.",
  };

  // --- R5.5 ---
  const r55Result = readJson<Rec>(join(r002Root, "r55", "result.json"));
  const r55Void = readJson<Rec>(join(r002Root, "r55-void-attempt-1", "result.json"));
  const r55Enrich = readJson<Rec>(join(r002Root, "r55", "enrich-evidence.json"));
  const r55 = r55Result ? {
    verdict: r55Result.boardInSpec === true || r55Result.boardInDiff === true ? (r55Result.gatesOk === true ? "supported" : "inconclusive") : "rejected",
    evidenceStatus: "evaluated",
    iterationStatus: r55Result.status ?? null,
    startError: r55Result.startError ?? null,
    error: r55Result.error ?? null,
    headSha: r55Result.headSha ?? null,
    baselineHead: r55Result.baselineHead ?? null,
    modelEnv: r55Result.modelEnv ?? null,
    changedPaths: r55Result.changedPaths ?? [],
    orderViewTypesAfter: r55Result.orderViewTypesAfter ?? [],
    boardInSpec: r55Result.boardInSpec ?? null,
    boardInDiff: r55Result.boardInDiff ?? null,
    gatesOk: r55Result.gatesOk ?? null,
    stages: r55Result.stages ?? [],
    agentRuns: r55Result.agentRuns ?? [],
    enrichEvidence: r55Enrich,
    voidAttempt: r55Void ? {
      reason: "VOID: launcher omitted role model env, so enrichment ran default glm-5.3 instead of the confirmed DeepSeek model; no plan/implement/gates ran.",
      error: r55Void.error ?? null,
      headSha: r55Void.headSha ?? null,
      status: r55Void.status ?? null,
    } : null,
    conclusion: (r55Result.boardInSpec === true || r55Result.boardInDiff === true)
      ? `Structural board change realised in ${r55Result.boardInSpec ? "spec" : "diff"}${r55Result.gatesOk === true ? " with passing gates" : " but gates not confirmed passing"}. Capture/promotion status is reported separately from iteration status (${asStr(r55Result.status)}).`
      : `No structural board change was realised in final spec or diff (HEAD unchanged at baseline; order view types after: ${JSON.stringify(r55Result.orderViewTypesAfter ?? [])}). The single valid feedback step failed at requirement enrichment before plan/implement/gates: ${asStr(r55Result.error)}. This rejects the end-to-end single-step outcome as run; it does not test whether the planner/implementer could build a board if enrichment succeeded.`,
  } : {
    verdict: "not_evaluated", evidenceStatus: "not_evaluated",
    conclusion: "Not evaluated: R5.5 single-step runner produced no result (deferred or not run).",
  };

  const human = {
    status: "pending_independent_human_evaluation",
    packets: hasGenSpecs ? "to_be_generated_from_actual_stage_c_applications" : "not_generated_no_generated_applications",
    verdict: "not_evaluated",
  };

  const out = {
    runId: "R-002",
    generatedAt: new Date().toISOString(),
    model: "opencode-go/deepseek-v4.1-flash",
    experiments: { "R1.4": r14, "R2.3-refresh": r23Refresh, "R3.3": r33, "R4.10": r410, "R5.5": r55 },
    stageCFailures,
    humanEvaluation: human,
    generationRuns: {
      pet: genPetResult ? { generate: genPetResult.generate ?? null, headSha: (genPetResult.snapshot as Rec | undefined)?.headSha ?? null } : null,
      retail: genRetailResult ? { generate: genRetailResult.generate ?? null, headSha: (genRetailResult.snapshot as Rec | undefined)?.headSha ?? null } : null,
    },
  };

  mkdirSync(outDir, { recursive: true });
  writeJson(join(outDir, "R-002-final.json"), out);
  const validEnrich = asArr(r55Enrich?.validAttemptEnrichRuns)[0];
  const voidEnrich = asArr(r55Enrich?.voidAttemptEnrichRuns)[0];
  const lines = [
    "# R-002 final evaluation (deterministic, no LLM)", "",
    `Model (all roles): \`opencode-go/deepseek-v4.1-flash\`. Missing evidence is \`not_evaluated\`, never a negative finding.`, "",
    "Scope: only R1.4, R2.3 (offline refresh), R3.3, R4.10, R5.5, on corrected R-001/B-001 evidence. No broad rerun; R1.1 remains rejected at n=3 with no new calls.", "",
    `## R1.4 Contradictory requirements — ${r14.verdict}`, "",
    r14.conclusion, "",
    `- attempts: ${JSON.stringify(r14.attempts ?? null)}; unresolved: ${String(r14.unresolvedCount ?? "n/a")}.`,
    `- conflict-linked question paths: ${JSON.stringify(r14.conflictQuestionPaths ?? [])}.`, "",
    `## R2.3 Planner dependency accounting — offline refresh`, "",
    `- Stage A verdict stands; no Stage B plan-only call was spent.`,
    `- pet planPresent=${r23Refresh.pet.planPresent}; retail planPresent=${r23Refresh.retail.planPresent}. ${r23Refresh.note}`, "",
    `## R3.3 Workflow integrity — ${r33.verdict}`, "",
    r33.conclusion, "",
    ...r33Sources.map((s) => `- ${asStr(s.source)}: workflowIssues=${String(s.workflowIssueCount)}; integrity=${Object.entries((s.issues as Rec) ?? {}).map(([k, v]) => `${k}=${(v as string[]).length}`).join(", ")}.`),
    "",
    `## R4.10 Structural customization — ${r410.verdict} (generated-structure level only)`, "",
    r410.conclusion, "",
    hasGenSpecs
      ? `- signatures: pet pass=${signaturePet}; retail pass=${signatureRetail}; distinctNavOrders=${distinctNavOrders}.`
      : "- signatures: not_evaluated (no generated specs).",
    `- discovery-level structures: disc-pet status=${asStr(stageCFailures.discPet?.status ?? "missing")}; disc-retail status=${asStr(stageCFailures.discRetail?.status ?? "missing")}.`,
    `- stage C failures: disc-pet error=${asStr(stageCFailures.discPet?.error ?? "n/a")}; disc-retail error=${asStr(stageCFailures.discRetail?.error ?? "n/a")}.`,
    `- gen-pet/gen-retail: ${asStr(stageCFailures.genPet?.error ?? "no result")} / ${asStr(stageCFailures.genRetail?.error ?? "no result")} (no generation model calls spent).`,
    `- business suitability: pending independent human evaluation (not_evaluated).`, "",
    `## R5.5 Structural UI change — ${r55.verdict}`, "",
    r55.conclusion, "",
    ...(r55Result ? [
      `- iterationStatus=${asStr(r55Result.status)}; error=${asStr(r55Result.error)}; headSha=${asStr(r55Result.headSha)}; baselineHead=${asStr(r55Result.baselineHead)}; changedPaths=${JSON.stringify(r55Result.changedPaths ?? [])}.`,
      `- modelEnv=${JSON.stringify(r55Result.modelEnv ?? null)}; stages=${asArr(r55Result.stages).length}; agentRuns=${asArr(r55Result.agentRuns).length}.`,
      `- orderViewTypesAfter=${JSON.stringify(r55Result.orderViewTypesAfter ?? [])}; boardInSpec=${String(r55Result.boardInSpec)}; boardInDiff=${String(r55Result.boardInDiff)}; gatesOk=${String(r55Result.gatesOk)}.`,
      ...(validEnrich ? [
        `- valid enrichment call: model=${asStr(validEnrich.model)}; status=${asStr(validEnrich.status)}; durationMs=${String(validEnrich.duration_ms ?? "n/a")}; usage=${JSON.stringify(validEnrich.usage ?? null)}; error=${String(validEnrich.error ?? "none")}.`,
      ] : []),
    ] : ["- no R5.5 result file."]),
    ...(r55Void ? [
      `- void attempt 1 (harness misconfiguration): status=${asStr(r55Void.status)}; error=${asStr(r55Void.error)}; headSha=${asStr(r55Void.headSha)}. ${asStr((((r55 as unknown as Rec).voidAttempt as Rec | undefined) ?? {}).reason)}`,
      ...(voidEnrich ? [`- void attempt 1 enrichment call: model=${asStr(voidEnrich.model)}; status=${asStr(voidEnrich.status)}; durationMs=${String(voidEnrich.duration_ms ?? "n/a")}; usage=${JSON.stringify(voidEnrich.usage ?? null)}.`] : []),
    ] : []),
    "",
    "## Human evaluation", "",
    "- Status: pending availability. No scores are fabricated; blinded packets are built only from actual generated applications (none were generated in Stage C).", "",
  ];
  writeFileSync(join(outDir, "R-002-final-report.md"), lines.join("\n"), "utf8");
  console.log(`R-002 final written under ${outDir}`);
  void gitOut;
}

main();
