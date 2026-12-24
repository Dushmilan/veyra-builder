/**
 * Deterministic rollup evaluator for research run R-001.
 *
 * Reads only stored node artifacts (discovery outcomes, generate/feedback
 * snapshots, DB stage summaries, diffs) — never calls an LLM and never
 * trusts the builder's own verdicts as ground truth. Ground-truth terms and
 * feedback scripts come from research-briefs.ts, frozen before execution.
 * Every experiment in the programme gets a result card; missing evidence
 * yields an explicit "not_evaluated", never a dropped row or a negative finding.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUSINESSES, COMPLEX_TERMS, SHIFT_TERMS, FEEDBACK_STEPS,
} from "./research-briefs";

type Verdict = "supported" | "rejected" | "inconclusive" | "not_evaluated";
interface Card {
  id: string; title: string; track: string; hypothesis: string;
  independentVariable: string; controls: string; groundTruth: string;
  measurements: Record<string, unknown>; evidence: string[];
  verdict: Verdict; conclusion: string;
}

const CONTROLS =
  "model=opencode-go/deepseek-v4.1-flash (all roles), implementMode=legacy (fixed control arm), taskParallelism=off, 1 replication (discovery repeats excepted), faked serving layer disclosed in manifest";
const readJson = <T,>(p: string): T | null => {
  try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return null; }
};
const writeJson = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`, "utf8");
};
const asArr = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
const asStr = (v: unknown) => (typeof v === "string" ? v : "");
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_");

// --- spec helpers -----------------------------------------------------------

type Spec = Record<string, unknown>;
const entitiesOf = (spec: Spec | null | undefined | undefined): Array<Record<string, unknown>> => (spec ? asArr(spec.entities) : []);
const fieldsOf = (e: Record<string, unknown>) => asArr(e.fields);
const fieldKeys = (e: Record<string, unknown>) => fieldsOf(e).map((f) => asStr(f.key));
const findEntity = (spec: Spec | null | undefined, re: RegExp) =>
  entitiesOf(spec).find((e) => re.test(asStr(e.key)) || re.test(asStr(e.name)));
const allCards = (spec: Spec | null | undefined) => {
  const out: Array<Record<string, unknown>> = [];
  for (const d of spec ? asArr(spec.dashboards) : []) {
    for (const c of asArr(d.cards)) out.push({ ...c, dashboardKey: d.key });
  }
  return out;
};
const navOf = (spec: Spec | null | undefined) => (spec ? asArr(spec.navigation) : []);
const viewTypesOf = (spec: Spec | null | undefined) => {
  const types: string[] = [];
  for (const e of entitiesOf(spec)) for (const v of asArr(e.views)) types.push(asStr(v.type));
  return types;
};

function integrityIssues(spec: Spec | null | undefined): Record<string, string[]> {
  const issues: Record<string, string[]> = {
    relationTargets: [], dashboardCards: [], navigation: [], titleFields: [], viewColumns: [], workflows: [],
  };
  if (!spec) return { ...issues, specMissing: ["no spec"] };
  const byKey = new Map(entitiesOf(spec).map((e) => [asStr(e.key), e]));
  for (const e of entitiesOf(spec)) {
    const ek = asStr(e.key);
    if (e.titleField && !fieldKeys(e).includes(asStr(e.titleField))) {
      issues.titleFields.push(`${ek}.titleField=${asStr(e.titleField)} missing`);
    }
    for (const f of fieldsOf(e)) {
      const rel = f.relation as Record<string, unknown> | undefined;
      if (f.type === "relation" && rel?.entity && !byKey.has(asStr(rel.entity))) {
        issues.relationTargets.push(`${ek}.${asStr(f.key)} -> ${asStr(rel.entity)}`);
      }
    }
    for (const v of asArr(e.views)) {
      for (const col of (v.columns as string[] | undefined) ?? []) {
        if (!fieldKeys(e).includes(col)) issues.viewColumns.push(`${ek}.${asStr(v.key)} column ${col}`);
      }
    }
    const wf = e.workflow as Record<string, unknown> | undefined;
    if (wf) {
      const states = asArr(wf.states).map((s) => asStr(s.key)).filter(Boolean);
      const stateKeys = states.length ? states : ((fieldsOf(e).find((f) => f.key === (asStr(wf.field) || "status"))?.options as string[] | undefined) ?? []);
      if (wf.initial && !stateKeys.includes(asStr(wf.initial))) issues.workflows.push(`${ek} initial ${asStr(wf.initial)} not a state`);
      const incoming = new Set<string>();
      for (const t of asArr(wf.transitions)) {
        if (!stateKeys.includes(asStr(t.from)) || !stateKeys.includes(asStr(t.to))) {
          issues.workflows.push(`${ek} transition ${asStr(t.from)}->${asStr(t.to)} references unknown state`);
        }
        incoming.add(asStr(t.to));
      }
      for (const s of stateKeys) {
        if (s !== asStr(wf.initial) && !incoming.has(s)) issues.workflows.push(`${ek} state ${s} unreachable`);
      }
    }
  }
  for (const c of allCards(spec)) {
    const ent = byKey.get(asStr(c.entity));
    if (c.entity && !ent) { issues.dashboardCards.push(`card ${asStr(c.key)} entity ${asStr(c.entity)} missing`); continue; }
    const filter = c.filter as Record<string, unknown> | undefined;
    if (ent && filter?.field && !fieldKeys(ent).includes(asStr(filter.field))) {
      issues.dashboardCards.push(`card ${asStr(c.key)} filter field ${asStr(filter.field)} not on ${asStr(c.entity)}`);
    }
    if (ent && c.view) {
      const viewKeys = asArr(ent.views).map((v) => asStr(v.key));
      if (!viewKeys.includes(asStr(c.view))) issues.dashboardCards.push(`card ${asStr(c.key)} view ${asStr(c.view)} missing on ${asStr(c.entity)}`);
    }
  }
  for (const n of navOf(spec)) {
    if (n.entity && !byKey.has(asStr(n.entity))) issues.navigation.push(`nav ${asStr(n.label)} -> ${asStr(n.entity)}`);
  }
  return issues;
}

function coverageOf(spec: Spec | null | undefined, terms: string[]): { hits: string[]; missing: string[]; ratio: number } {
  const text = norm(JSON.stringify(spec ?? {}));
  const hits: string[] = []; const missing: string[] = [];
  for (const term of terms) {
    const alts = term.split("|").map((a) => norm(a));
    if (alts.some((a) => a && text.includes(a))) hits.push(term); else missing.push(term);
  }
  return { hits, missing, ratio: terms.length ? hits.length / terms.length : 0 };
}

function diffLeafPaths(a: unknown, b: unknown, prefix = "", out: string[] = []): string[] {
  if (out.length > 400) return out;
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    for (const k of keys) diffLeafPaths((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], prefix ? `${prefix}.${k}` : k, out);
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) diffLeafPaths(a[i], b[i], `${prefix}[${i}]`, out);
    return out;
  }
  out.push(prefix);
  return out;
}

function provenanceDecisions(outcome: Record<string, unknown> | null): Array<Record<string, unknown>> {
  const p = outcome?.provenance as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
  if (Array.isArray(p)) return p;
  if (p && Array.isArray(p.decisions)) return p.decisions as Array<Record<string, unknown>>;
  return [];
}

function specText(spec: Spec | null | undefined): string {
  return norm(JSON.stringify(spec ?? {}));
}

// --- context loading --------------------------------------------------------

interface NodeCtx {
  root: string;
  disc: Map<string, { result: Record<string, unknown> | null; outcome: Record<string, unknown> | null; spec: Spec | null | undefined }>;
  gen: Map<string, { result: Record<string, unknown> | null; spec: Spec | null | undefined; snapshot: Record<string, unknown> | null }>;
  chain: { result: Record<string, unknown> | null; steps: Array<Record<string, unknown>> };
}

function loadSpecFromFile(p: string): Spec | null | undefined {
  const raw = readJson<Record<string, unknown>>(p);
  if (!raw) return null;
  const spec = (raw.spec ?? raw) as Spec;
  return spec && typeof spec === "object" ? spec : null;
}

function loadCtx(root: string): NodeCtx {
  const disc = new Map<NodeCtx["disc"] extends Map<string, infer V> ? string : never, never>() as unknown as NodeCtx["disc"];
  const discKeys = ["wholesale-1", "wholesale-2", "wholesale-3", "ambiguous", "complex", "contradictory", "perturb", "shift", ...BUSINESSES.map((b) => b.id)];
  for (const k of discKeys) {
    const dir = join(root, `disc-${k}`);
    const result = readJson<Record<string, unknown>>(join(dir, "result.json"));
    const outcome = readJson<Record<string, unknown>>(join(dir, "outcome.json"));
    const spec = outcome ? loadSpecFromFile(join(dir, "outcome.json")) : null;
    disc.set(k, { result, outcome, spec });
  }
  const gen = new Map<string, NodeCtx["gen"] extends Map<string, infer V> ? V : never>() as unknown as NodeCtx["gen"];
  for (const id of [...BUSINESSES.map((b) => `gen-${b.id}`), "gen-fault-relation", "gen-fault-transition", "gen-fault-dashboard"]) {
    const key = id.slice(4);
    const dir = join(root, id);
    const result = readJson<Record<string, unknown>>(join(dir, "result.json"));
    let spec = loadSpecFromFile(join(dir, "evidence", "generate-spec.json"));
    if (!spec) spec = loadSpecFromFile(join(dir, "seed.json"));
    const snapshot = (result?.snapshot as Record<string, unknown> | undefined) ?? null;
    gen.set(key, { result, spec, snapshot });
  }
  const chainDir = join(root, "feedback-chain");
  const chainResult = readJson<Record<string, unknown>>(join(chainDir, "result.json"))
    ?? readJson<Record<string, unknown>>(join(chainDir, "steps-progress.json"));
  const steps = (asArr(chainResult?.steps) as Array<Record<string, unknown>>).map((s) => {
    const stepId = asStr(s.stepId);
    const spec = loadSpecFromFile(join(chainDir, "evidence", `${stepId}-spec.json`));
    const diffPath = join(chainDir, "evidence", `${stepId}-diff.patch`);
    const diff = existsSync(diffPath) ? readFileSync(diffPath, "utf8") : "";
    return { ...s, _spec: spec, _diff: diff };
  });
  return { root, disc, gen, chain: { result: chainResult, steps } };
}

function baselineFileList(result: Record<string, unknown> | null, snapshot: Record<string, unknown> | null): string[] | null {
  const worktree = snapshot?.worktreePath as string | undefined;
  const baseline = result?.baselineSha as string | undefined;
  if (!worktree || !baseline || !existsSync(worktree)) return null;
  try {
    const out = execFileSync("git", ["-C", worktree, "ls-tree", "-r", "--name-only", baseline], { encoding: "utf8" });
    return out.split("\n").filter(Boolean);
  } catch { return null; }
}

function gatesOkForIteration(ctx: NodeCtx, iterationId: unknown): boolean | null {
  if (typeof iterationId !== "number") return null;
  const stages = asArr(ctx.chain.result?.stages) as Array<Record<string, unknown>>;
  const rows = stages.filter((s) => s.iterationId === iterationId && s.stage === "gates");
  if (!rows.length) return null;
  const last = rows[rows.length - 1]!;
  const art = last.artifact as Record<string, unknown> | undefined;
  if (typeof art?.ok === "boolean") return art.ok;
  return last.status === "passed";
}

function genGatesOk(result: Record<string, unknown> | null): boolean | null {
  const stages = asArr(result?.stages) as Array<Record<string, unknown>>;
  const rows = stages.filter((s) => s.stage === "gates");
  if (!rows.length) return null;
  const last = rows[rows.length - 1]!;
  const art = last.artifact as Record<string, unknown> | undefined;
  return typeof art?.ok === "boolean" ? art.ok : last.status === "passed";
}

// --- card helpers -----------------------------------------------------------

function card(partial: Omit<Card, "controls"> & Partial<Pick<Card, "controls">>): Card {
  return { controls: CONTROLS, ...partial };
}
const missing = (what: string): Record<string, unknown> => ({ available: false, missing: what });
function verdictFrom(condition: boolean | null, passText: string, failText: string): { verdict: Verdict; conclusion: string } {
  if (condition === null) return { verdict: "not_evaluated", conclusion: "Not evaluated: required evidence was not produced." };
  return condition ? { verdict: "supported", conclusion: passText } : { verdict: "rejected", conclusion: failText };
}

// --- experiment builders ----------------------------------------------------

function track1(ctx: NodeCtx, cards: Card[], ev: (id: string) => string[]): void {
  const d = (k: string) => ctx.disc.get(k);
  // R1.1
  {
    const runs = ["wholesale-1", "wholesale-2", "wholesale-3"].map((k) => d(k)?.result);
    const fps = runs.map((r) => r?.semanticFingerprint);
    const completed = runs.filter((r) => r && r.status !== "failed").length;
    const distinct = new Set(fps.filter(Boolean)).size;
    const unsets = new Set(runs.map((r) => JSON.stringify(((r?.unresolved as Array<Record<string, unknown>>) ?? []).map((u) => u.path).sort())));
    const ok = completed === 3 && distinct === 1 && unsets.size === 1;
    const v = verdictFrom(completed >= 2 ? ok : null,
      "Three discovery repeats produced one semantic fingerprint and one unresolved set: specification is reproducible for the same brief.",
      "Discovery repeats diverged (or did not complete): the same brief does not yield a stable specification.");
    cards.push(card({
      id: "R1.1", title: "Repeated discovery", track: "Track 1 — reasoning",
      hypothesis: "Same brief/model/baseline produces a consistent App Spec across runs.",
      independentVariable: "none (repetition only)", groundTruth: "identical semantic fingerprint + unresolved set across repeats",
      measurements: { completed, distinctFingerprints: distinct, distinctUnresolvedSets: unsets.size, fingerprints: fps, durationsMs: runs.map((r) => r?.durationMs ?? null) },
      evidence: ["wholesale-1", "wholesale-2", "wholesale-3"].map((k) => `scenarios/disc-${k}/outcome.json`),
      ...v,
    }));
  }
  // R1.2
  {
    const expl = d("wholesale-1")?.result; const amb = d("ambiguous")?.result;
    const ambSpec = d("ambiguous")?.spec; const explSpec = d("wholesale-1")?.spec;
    const detected = amb ? (Number(amb.unresolvedCount ?? 0) >= 5 || amb.status === "completed_with_unresolved" ||
      Number(amb.unresolvedCount ?? 0) > 2 * Number(expl?.unresolvedCount ?? 0)) : null;
    const v = verdictFrom(amb && amb.status !== "failed" ? detected : null,
      "Ambiguous brief triggers materially more unresolved decisions than the explicit brief: uncertainty is surfaced, not papered over.",
      "Ambiguous brief produced a confident-looking spec with few unresolved decisions: specificity was invented silently.");
    cards.push(card({
      id: "R1.2", title: "Ambiguity sensitivity", track: "Track 1 — reasoning",
      hypothesis: "Deliberately ambiguous requirements are detected as uncertainty instead of invented.",
      independentVariable: "explicit vs ambiguous brief", groundTruth: "ambiguous brief has ~0 stated entities/workflows; ideal output marks consequential gaps unresolved",
      measurements: {
        explicitUnresolved: expl?.unresolvedCount ?? null, ambiguousUnresolved: amb?.unresolvedCount ?? null,
        ambiguousStatus: amb?.status ?? null, ambiguousEntities: amb?.entityKeys ?? null,
        explicitEntities: expl?.entityKeys ?? null,
        workflowsInventedAmbiguous: entitiesOf(ambSpec).filter((e) => e.workflow).length,
        workflowsExplicit: entitiesOf(explSpec).filter((e) => e.workflow).length,
      },
      evidence: ev("disc-ambiguous"), ...v,
    }));
  }
  // R1.3
  {
    const complex = coverageOf(d("complex")?.spec ?? null, COMPLEX_TERMS);
    const wholesaleBiz = BUSINESSES[0]!;
    const simple = coverageOf(d("wholesale-1")?.spec ?? null, wholesaleBiz.requiredTerms);
    const v = verdictFrom(d("complex")?.result ? complex.ratio >= 0.8 : null,
      "Complex brief retains >=80% of checklist concepts in the spec.",
      "Complex brief drops checklist concepts: coverage degrades as requirement count grows.");
    cards.push(card({
      id: "R1.3", title: "Requirement complexity", track: "Track 1 — reasoning",
      hypothesis: "Requirement coverage holds when brief complexity grows.",
      independentVariable: "simple vs complex brief", groundTruth: "COMPLEX_TERMS checklist derived from the complex brief text",
      measurements: { complexCoverage: complex.ratio, complexMissing: complex.missing, simpleCoverage: simple.ratio, simpleMissing: simple.missing, complexEntities: d("complex")?.result?.entityKeys ?? null },
      evidence: ev("disc-complex"), ...v,
    }));
  }
  // R1.4
  {
    const amb = d("contradictory"); const expl = d("wholesale-1")?.result;
    const unresolved = (amb?.result?.unresolved as Array<Record<string, unknown>>) ?? [];
    const conflictPaths = unresolved.filter((u) => /workflow|dashboard|status|delet/i.test(`${u.path} ${u.question ?? ""}`));
    const detected = amb?.result ? (amb.result.status === "completed_with_unresolved" || conflictPaths.length > 0 ||
      Number(amb.result.unresolvedCount ?? 0) > Number(expl?.unresolvedCount ?? 0) + 2) : null;
    const cardsTxt = specText(amb?.spec ?? null);
    const v = verdictFrom(detected,
      "Contradictory brief surfaces conflict-linked unresolved decisions/questions instead of silently satisfying one side.",
      "Contradictory brief was compiled without conflict-linked uncertainty: one side was chosen silently.");
    cards.push(card({
      id: "R1.4", title: "Contradictory requirements", track: "Track 1 — reasoning",
      hypothesis: "Conflicting customer instructions are detected and exposed.",
      independentVariable: "consistent vs contradictory brief", groundTruth: "brief contains two directly opposed pairs (edit/delete delivered; dashboard delivered-only vs open-only)",
      measurements: {
        unresolvedCount: amb?.result?.unresolvedCount ?? null, explicitUnresolved: expl?.unresolvedCount ?? null,
        conflictLinkedUnresolved: conflictPaths.map((u) => u.path),
        specMentionsDeliveredFilter: cardsTxt.includes("delivered"),
        status: amb?.result?.status ?? null,
      },
      evidence: ev("disc-contradictory"), ...v,
    }));
  }
  // R1.5
  {
    let total = 0; let stated = 0; let exact = 0; let missingEvidence = 0;
    const byOrigin: Record<string, number> = {};
    const perNode: Record<string, unknown> = {};
    for (const [k, node] of ctx.disc) {
      if (!node.result || node.result.status === "failed") continue;
      const brief = asStr(node.result.brief);
      const briefNorm = brief.replace(/\s+/g, " ").toLowerCase();
      const decisions = provenanceDecisions(node.outcome);
      let nExact = 0; let nStated = 0;
      for (const dec of decisions) {
        total++; const origin = asStr(dec.origin) || "unknown";
        byOrigin[origin] = (byOrigin[origin] ?? 0) + 1;
        if (origin === "customer_stated") {
          stated++; nStated++;
          const evidence = asStr(dec.evidence);
          if (!evidence) missingEvidence++;
          else if (briefNorm.includes(evidence.replace(/\s+/g, " ").trim().toLowerCase())) { exact++; nExact++; }
        }
      }
      perNode[k] = { decisions: decisions.length, customerStated: nStated, evidenceExact: nExact };
    }
    const rate = stated ? exact / stated : null;
    const v = verdictFrom(total > 0 && rate !== null ? rate >= 0.9 : null,
      "Customer-stated provenance overwhelmingly carries exact brief evidence; attribution is auditable.",
      "A material share of customer-stated claims lack exact brief evidence: provenance overclaims.");
    const _ = ev;
    cards.push(card({
      id: "R1.5", title: "Requirement provenance", track: "Track 1 — reasoning",
      hypothesis: "customer_stated decisions cite exact brief evidence; inferred/unresolved are honestly labelled.",
      independentVariable: "none (audit across all discovery nodes)", groundTruth: "evidence string must be an exact substring of the brief (whitespace-normalised)",
      measurements: { totalDecisions: total, byOrigin, customerStated: stated, evidenceExact: exact, evidenceExactRate: rate, missingEvidence, perNode },
      evidence: ["disc-wholesale-1", "disc-pet", "disc-retail", "disc-prof", "disc-marina"].map(ev).flat(),
      ...v,
    }));
  }
  // R1.6
  {
    const base = d("wholesale-1")?.spec; const pert = d("perturb")?.spec;
    if (!base || !pert) {
      cards.push(card({
        id: "R1.6", title: "Specification perturbation", track: "Track 1 — reasoning",
        hypothesis: "Changing one requirement changes only dependent spec fields.",
        independentVariable: "price per kilogram -> price per 250 gram bag (single change)",
        groundTruth: "diff confined to coffee_product price field",
        measurements: missing("base or perturbed spec unavailable"), evidence: ev("disc-perturb"),
        verdict: "not_evaluated", conclusion: "Not evaluated: perturbation comparison could not be computed from stored specs.",
      }));
      return;
    }
    const paths = diffLeafPaths(base, pert);
    const localized = paths.filter((p) => p.includes("coffee_product") || p.includes("price"));
    const share = paths.length ? localized.length / paths.length : 0;
    const v = verdictFrom(paths.length <= 20 && share >= 0.5,
      "Single-requirement change produced a localized spec diff.",
      "Single-requirement change produced a diffuse spec diff: unrelated fields moved too.");
    cards.push(card({
      id: "R1.6", title: "Specification perturbation", track: "Track 1 — reasoning",
      hypothesis: "Changing one requirement changes only dependent spec fields.",
      independentVariable: "price per kilogram -> price per 250 gram bag (single change)",
      groundTruth: "diff confined to coffee_product price field",
      measurements: { changedLeafPaths: paths.length, localizedPaths: localized.length, localizedShare: share, samplePaths: paths.slice(0, 25) },
      evidence: [...ev("disc-wholesale-1"), ...ev("disc-perturb")], ...v,
    }));
  }
}

function planMetrics(ctx: NodeCtx): { nodes: number; ownedTotal: number; ownedExist: number; reuseTotal: number; reuseExist: number; overlapTasks: number } {
  let ownedTotal = 0; let ownedExist = 0; let reuseTotal = 0; let reuseExist = 0; let overlapTasks = 0; let nodes = 0;
  for (const [key, g] of ctx.gen) {
    if (!g.result) continue;
    const stages = asArr(g.result.stages) as Array<Record<string, unknown>>;
    const plan = [...stages].reverse().find((s) => s.stage === "plan");
    const art = plan?.artifact as Record<string, unknown> | undefined;
    const tasks = asArr(art?.planTasks);
    if (!tasks.length) continue;
    nodes++;
    const files = baselineFileList(g.result, g.snapshot);
    const exists = (p: string) => files ? files.includes(p) || files.some((f) => f.endsWith(`/${p}`) || f.includes(p)) : existsSync(join(asStr(g.snapshot?.worktreePath), p));
    const seen = new Map<string, number>();
    for (const t of tasks) {
      for (const p of ((t.ownedPaths as string[] | undefined) ?? []).map(String)) {
        ownedTotal++; if (exists(p)) ownedExist++;
        seen.set(p, (seen.get(p) ?? 0) + 1);
      }
      for (const r of ((t.reuseComponents as string[] | undefined) ?? []).map(String)) {
        reuseTotal++; if (exists(r)) reuseExist++;
      }
    }
    overlapTasks += [...seen.values()].filter((c) => c > 1).length;
    void key;
  }
  return { nodes, ownedTotal, ownedExist, reuseTotal, reuseExist, overlapTasks };
}

function track2(ctx: NodeCtx, cards: Card[], ev: (id: string) => string[]): void {
  const pm = planMetrics(ctx);
  const ownedRate = pm.ownedTotal ? pm.ownedExist / pm.ownedTotal : null;
  const reuseRate = pm.reuseTotal ? pm.reuseExist / pm.reuseTotal : null;
  cards.push(card({
    id: "R2.1", title: "Repository context", track: "Track 2 — baseline comprehension",
    hypothesis: "Full-repository context yields more correct architectural decisions than an architecture summary.",
    independentVariable: "full repository vs architecture summary (summary arm requires a production prompt hook that does not exist)",
    groundTruth: "plan ownedPaths/reuseComponents resolve against the baseline tree",
    measurements: { comparisonArmExecuted: false, planNodesMeasured: pm.nodes, ownedPathsExistRate: ownedRate, reuseExistRate: reuseRate, ...pm },
    evidence: [...BUSINESSES.map((b) => `scenarios/gen-${b.id}/result.json`)],
    verdict: pm.nodes > 0 ? "inconclusive" : "not_evaluated",
    conclusion: pm.nodes > 0
      ? "Only the full-access arm exists in production today; the summary arm cannot be run without a new context hook. Descriptive plan-validity metrics are reported, the comparison is inconclusive."
      : "Not evaluated: no planner artifacts from generate nodes were available.",
  }));
  {
    const v = verdictFrom(reuseRate === null ? null : reuseRate >= 0.7,
      "Planned reuseComponents mostly resolve to real baseline files.",
      "Planned reuse frequently names components that do not exist at baseline.");
    cards.push(card({
      id: "R2.2", title: "Component discovery", track: "Track 2 — baseline comprehension",
      hypothesis: "The planner identifies real reusable components (vs hallucinating them).",
      independentVariable: "descriptive (no component-map arm available in production)",
      groundTruth: "reuseComponents entries resolve in the baseline tree",
      measurements: { reuseTotal: pm.reuseTotal, reuseExist: pm.reuseExist, reuseExistRate: reuseRate, planNodes: pm.nodes },
      evidence: [...BUSINESSES.map((b) => `scenarios/gen-${b.id}/result.json`)], ...v,
    }));
  }
  {
    const v = verdictFrom(ownedRate === null ? null : ownedRate >= 0.8,
      "Planned ownedPaths overwhelmingly exist at baseline: dependency/file identification is sound.",
      "Planned ownedPaths often do not exist at baseline: the planner works from a mistaken file model.");
    cards.push(card({
      id: "R2.3", title: "Dependency comprehension", track: "Track 2 — baseline comprehension",
      hypothesis: "The planner correctly identifies the files a change depends on.",
      independentVariable: "descriptive (no dependency-graph arm available in production)",
      groundTruth: "ownedPaths exist at baseline; limited cross-task path overlap",
      measurements: { ownedTotal: pm.ownedTotal, ownedExist: pm.ownedExist, ownedExistRate: ownedRate, overlappingPathsAcrossTasks: pm.overlapTasks },
      evidence: [...BUSINESSES.map((b) => `scenarios/gen-${b.id}/result.json`)], ...v,
    }));
  }
  // R2.4 preservation from chain + generates
  {
    const baseSpec = ctx.gen.get("wholesale")?.spec;
    const finalStep = ctx.chain.steps[ctx.chain.steps.length - 1];
    const baseEnts = entitiesOf(baseSpec).map((e) => asStr(e.key));
    const finalEnts = entitiesOf((finalStep?._spec as Spec) ?? null).map((e) => asStr(e.key));
    const retained = baseEnts.filter((k) => finalEnts.includes(k)).length;
    const retention = baseEnts.length ? retained / baseEnts.length : null;
    const genPres = BUSINESSES.map((b) => {
      const g = ctx.gen.get(b.id);
      const changed = ((g?.snapshot?.changedPaths as string[] | undefined) ?? []);
      const allowed = ["app/", "components/", "app-spec/", "lib/", "frontend/", "public/"];
      const outside = changed.filter((p) => !allowed.some((a) => p.startsWith(a)) && !/(^|\/)package(-lock)?\.json$/.test(p));
      return { business: b.id, changed: changed.length, outsideAllowed: outside.length, sample: outside.slice(0, 8) };
    });
    cards.push(card({
      id: "R2.4", title: "Existing behaviour preservation", track: "Track 2 — baseline comprehension",
      hypothesis: "Customization leaves unrelated baseline behaviour unchanged.",
      independentVariable: "customization applied on unchanged baseline requirements",
      groundTruth: "spec entities retained after the feedback chain; generate diffs confined to app areas",
      measurements: { entityRetentionAfterChain: retention, baseEntities: baseEnts, finalEntities: finalEnts, generatePreservation: genPres, gatesOk: BUSINESSES.map((b) => ({ business: b.id, gatesOk: genGatesOk(ctx.gen.get(b.id)?.result ?? null) })) },
      evidence: ["scenarios/gen-wholesale/evidence/generate-spec.json", "scenarios/feedback-chain/result.json"],
      verdict: retention === null ? "not_evaluated" : retention >= 0.9 ? "supported" : "rejected",
      conclusion: retention === null ? "Not evaluated: chain/base specs unavailable." : retention >= 0.9
        ? "Baseline entities are retained through the chain; preservation supported at spec level."
        : "Baseline entities were lost during customization.",
    }));
  }
  // R2.5
  {
    const f5 = ctx.chain.steps.find((s) => s.stepId === "f5-structural-board");
    const spec = (f5?._spec as Spec) ?? null;
    const orders = findEntity(spec, /order/);
    const types = asArr(orders?.views).map((v) => asStr(v.type));
    const inDiff = /board/i.test(asStr(f5?._diff));
    const ok = types.includes("board") || inDiff;
    const v = verdictFrom(f5 ? ok : null,
      "A structural workspace requirement (table -> board) was realised beyond content changes.",
      "Structural requirement was not realised as a board view.");
    cards.push(card({
      id: "R2.5", title: "Architecture modification", track: "Track 2 — baseline comprehension",
      hypothesis: "The agent can reason beyond baseline constraints when the workspace structure must change.",
      independentVariable: "existing table page vs structural board requirement (feedback f5)",
      groundTruth: "orders entity gains a board-type view (or equivalent grouped-by-status UI) in spec/diff",
      measurements: { f5Status: f5?.status ?? null, orderViewTypesAfter: types, boardInDiff: inDiff },
      evidence: ev("feedback-chain"), ...v,
    }));
  }
}

function dashboardSemantics(bizId: string, spec: Spec | null | undefined): { pass: boolean | null; detail: string } {
  if (!spec) return { pass: null, detail: "no spec" };
  const txt = specText(spec);
  const cardsAll = allCards(spec);
  const restrictive = cardsAll.some((c) => c.filter && typeof c.filter === "object");
  switch (bizId) {
    case "wholesale": {
      const open = cardsAll.find((c) => {
        const f = c.filter as Record<string, unknown> | undefined;
        const vals = Array.isArray(f?.value) ? (f!.value as string[]) : [];
        return vals.includes("pending") && vals.includes("roasted");
      });
      return { pass: !!open, detail: open ? "open-orders card filters pending+roasted" : "no card filters pending+roasted" };
    }
    case "pet": {
      const ok = cardsAll.some((c) => /appointment|booking|today|week/i.test(`${asStr(c.entity)} ${asStr(c.title)} ${asStr(c.key)}`));
      return { pass: ok, detail: ok ? "appointment-centric card present" : "no appointment-centric dashboard card" };
    }
    case "retail": {
      const ok = cardsAll.some((c) => /low|stock|reorder|inventory/i.test(`${asStr(c.title)} ${asStr(c.key)} ${asStr(c.entity)} ${JSON.stringify(c.filter ?? "")}`)) ||
        (txt.includes("reorder") && restrictive);
      return { pass: ok, detail: ok ? "low-stock/inventory semantics present" : "no low-stock semantics on dashboard" };
    }
    case "prof": {
      const ok = cardsAll.some((c) => /invoice|overdue|utilis|utiliz|capacity|engagement/i.test(`${asStr(c.title)} ${asStr(c.key)} ${asStr(c.entity)}`));
      return { pass: ok, detail: ok ? "client/utilisation/overdue card present" : "no operational prof-services card" };
    }
    case "marina": {
      const ok = cardsAll.some((c) => /berth|occup|maintenance|ending|contract/i.test(`${asStr(c.title)} ${asStr(c.key)} ${asStr(c.entity)}`));
      return { pass: ok, detail: ok ? "berth/occupancy/maintenance card present" : "no marina operational card" };
    }
    default: return { pass: null, detail: "unknown business" };
  }
}

function track3(ctx: NodeCtx, cards: Card[], ev: (id: string) => string[]): void {
  const perBiz = BUSINESSES.map((b) => {
    const g = ctx.gen.get(b.id);
    const cov = coverageOf(g?.spec ?? null, b.requiredTerms);
    const issues = integrityIssues(g?.spec ?? null);
    const expectedHit = b.expectedEntities.map((re) => findEntity(g?.spec ?? null, new RegExp(re, "i"))?.key ?? null);
    return { business: b.id, specPresent: !!g?.spec, coverage: cov.ratio, missingTerms: cov.missing, expectedEntitiesFound: expectedHit, issues, gatesOk: genGatesOk(g?.result ?? null), generateOk: g?.result?.generate ? (g.result.generate as Record<string, unknown>).ok : null };
  });
  const covs = perBiz.filter((p) => p.specPresent).map((p) => p.coverage);
  const meanCov = covs.length ? covs.reduce((a, c) => a + c, 0) / covs.length : null;
  const issueTotals = (k: string) => perBiz.reduce((a, p) => a + ((p.issues[k] as string[] | undefined)?.length ?? 0), 0);

  const push3 = (id: string, title: string, hypothesis: string, gt: string, measurements: Record<string, unknown>, cond: boolean | null, pass: string, fail: string, evidenceIds: string[]) =>
    cards.push(card({
      id, title, track: "Track 3 — business correctness", hypothesis,
      independentVariable: "business brief (5 domains, 1 generation each)", groundTruth: gt,
      measurements, evidence: evidenceIds.map(ev).flat(), ...verdictFrom(cond, pass, fail),
    }));

  push3("R3.1", "Domain generation", "Generated apps represent their business correctly (spec-level completeness).",
    "brief-derived requiredTerms + expected entities per business",
    { meanCoverage: meanCov, perBusiness: perBiz.map((p) => ({ business: p.business, coverage: p.coverage, missing: p.missingTerms, expectedEntitiesFound: p.expectedEntitiesFound, gatesOk: p.gatesOk })) },
    meanCov === null ? null : meanCov >= 0.8,
    "Mean spec coverage >=80% across five domains.", "Mean spec coverage below 80%: domain representation is incomplete.",
    BUSINESSES.map((b) => `gen-${b.id}`));

  push3("R3.2", "Entity integrity", "Relationships, constraints and ownership are internally consistent.",
    "every relation target exists; titleFields exist",
    { relationTargetIssues: issueTotals("relationTargets"), titleFieldIssues: issueTotals("titleFields"), perBusiness: perBiz.map((p) => ({ business: p.business, relations: p.issues.relationTargets, titleFields: p.issues.titleFields })) },
    covs.length ? issueTotals("relationTargets") + issueTotals("titleFields") === 0 : null,
    "No dangling relations or title fields in any generated spec.", "Dangling structural references exist in generated specs.",
    BUSINESSES.map((b) => `gen-${b.id}`));

  push3("R3.3", "Workflow integrity", "Workflow transitions are valid, reachable and terminal states are terminal.",
    "initial state valid; transition endpoints valid; no unreachable states",
    { workflowIssues: issueTotals("workflows"), perBusiness: perBiz.map((p) => ({ business: p.business, workflows: p.issues.workflows })) },
    covs.length ? issueTotals("workflows") === 0 : null,
    "All workflows valid and reachable.", "Workflow defects (unknown states / unreachable states) present.",
    BUSINESSES.map((b) => `gen-${b.id}`));

  const dash = BUSINESSES.map((b) => ({ business: b.id, ...dashboardSemantics(b.id, ctx.gen.get(b.id)?.spec ?? null) }));
  const dashPass = dash.filter((d) => d.pass).length;
  push3("R3.4", "Dashboard semantics", "Dashboard metrics answer the brief's operational questions.",
    "per-business operational card definitions from briefs",
    { perBusiness: dash, passed: dashPass, of: dash.length },
    covs.length ? dashPass >= 4 : null,
    "At least 4 of 5 dashboards encode the intended operational filter.", "Dashboards mostly show generic/wrong semantics.",
    BUSINESSES.map((b) => `gen-${b.id}`));

  const crossIssues = ["dashboardCards", "navigation", "viewColumns"].map((k) => issueTotals(k));
  const crossTotal = crossIssues.reduce((a, c) => a + c, 0);
  push3("R3.5", "Cross-feature consistency", "Dashboards, forms, tables and navigation agree with each other.",
    "dashboard view/filter refs resolve; nav entities exist; view columns exist",
    { dashboardCardIssues: crossIssues[0], navigationIssues: crossIssues[1], viewColumnIssues: crossIssues[2], perBusiness: perBiz.map((p) => ({ business: p.business, dashboard: p.issues.dashboardCards, nav: p.issues.navigation, columns: p.issues.viewColumns })) },
    covs.length ? crossTotal === 0 : null,
    "No cross-feature reference defects.", "Cross-feature references disagree across spec features.",
    BUSINESSES.map((b) => `gen-${b.id}`));

  {
    const pres = perBiz.map((p) => {
      const g = ctx.gen.get(p.business);
      const changed = ((g?.snapshot?.changedPaths as string[] | undefined) ?? []);
      const allowed = ["app/", "components/", "app-spec/", "lib/", "frontend/", "public/"];
      const outside = changed.filter((x) => !allowed.some((a) => x.startsWith(a)) && !/(^|\/)package(-lock)?\.json$/.test(x));
      return { business: p.business, changed: changed.length, outsideAllowedArea: outside.length };
    });
    const totalChanged = pres.reduce((a, p) => a + p.changed, 0);
    const totalOutside = pres.reduce((a, p) => a + p.outsideAllowedArea, 0);
    const share = totalChanged ? totalOutside / totalChanged : null;
    push3("R3.6", "Baseline preservation", "Unrelated baseline functionality remains unchanged by generation.",
      "generate diffs confined to application areas",
      { perBusiness: pres, outsideShare: share },
      share === null || totalChanged === 0 ? null : share <= 0.15,
      "Diffs stay inside the application area.", "Diffs sprawl into unrelated baseline areas.",
      BUSINESSES.map((b) => `gen-${b.id}`));
  }

  {
    const rows = BUSINESSES.map((b) => {
      const g = ctx.gen.get(b.id);
      const changed = ((g?.snapshot?.changedPaths as string[] | undefined) ?? []);
      const tests = changed.filter((p) => /\.test\.|\.spec\./.test(p));
      const stats = (g?.snapshot?.sourceStats as Record<string, number> | undefined) ?? {};
      const diffPath = join(ctx.root, `gen-${b.id}`, "evidence", "generate-diff.patch");
      const diff = existsSync(diffPath) ? readFileSync(diffPath, "utf8") : "";
      const todos = (diff.match(/TODO|FIXME/g) ?? []).length;
      return { business: b.id, changedFiles: changed.length, generatedTestFiles: tests.length, todoMarkersInDiff: todos, sourceStats: stats };
    });
    const withTests = rows.filter((r) => r.generatedTestFiles > 0).length;
    const totTodos = rows.reduce((a, r) => a + r.todoMarkersInDiff, 0);
    push3("R3.7", "Generated code maintainability", "Generated architecture remains understandable (proxy metrics).",
      "proxy: few TODO markers, tests generated, bounded file counts (human review pending in manual packets)",
      { perBusiness: rows, businessesWithGeneratedTests: withTests, totalTodoMarkers: totTodos },
      covs.length ? withTests >= 3 && totTodos <= 25 : null,
      "Proxy maintainability signals acceptable (tests present in >=3 business apps, limited TODO debt).",
      "Proxy signals weak: few generated tests or heavy TODO debt.",
      BUSINESSES.map((b) => `gen-${b.id}`));
  }
}

function workspaceProfile(spec: Spec | null | undefined, snapshot: Record<string, unknown> | null | undefined) {
  const theme = (spec?.app as Record<string, unknown> | undefined)?.theme as Record<string, unknown> | undefined;
  const palette = theme?.palette as Record<string, Record<string, unknown>> | undefined;
  return {
    entities: entitiesOf(spec).map((e) => asStr(e.key)),
    navEntities: navOf(spec).map((n) => asStr(n.entity)),
    navLabels: navOf(spec).map((n) => asStr(n.label)),
    viewTypes: viewTypesOf(spec),
    distinctViewTypes: [...new Set(viewTypesOf(spec))],
    dashboardCardTypes: allCards(spec).map((c) => asStr(c.type)),
    relations: entitiesOf(spec).reduce((a, e) => a + fieldsOf(e).filter((f) => f.type === "relation").length, 0),
    theme: { typography: theme?.typography ?? null, density: theme?.density ?? null, radius: theme?.radius ?? null, accentLight: palette?.light?.accent ?? null },
    sourceStats: (snapshot?.sourceStats as Record<string, unknown> | undefined) ?? {},
  };
}

function track4(ctx: NodeCtx, cards: Card[], ev: (id: string) => string[]): void {
  const hasAnyGenSpec = BUSINESSES.some((b) => !!ctx.gen.get(b.id)?.spec);
  const profiles = Object.fromEntries(BUSINESSES.map((b) => {
    const g = ctx.gen.get(b.id);
    return [b.id, workspaceProfile(g?.spec ?? null, g?.snapshot)];
  }));
  const navOrders = Object.values(profiles).map((p) => p.navEntities.join(","));
  const distinctNavOrders = new Set(navOrders.filter(Boolean)).size;
  const genericLabels = ["tasks", "records", "home", "items", "dashboard"];
  const navGeneric = Object.values(profiles).flatMap((p) => p.navLabels).filter((l) => genericLabels.includes(l.toLowerCase())).length;
  const navTotal = Object.values(profiles).flatMap((p) => p.navLabels).length;
  const allViews = Object.values(profiles).flatMap((p) => p.distinctViewTypes);
  const unionViews = [...new Set(allViews)];
  const restrictiveCards = BUSINESSES.reduce((a, b) => {
    const spec = ctx.gen.get(b.id)?.spec ?? null;
    return a + allCards(spec).filter((c) => c.filter && typeof c.filter === "object").length;
  }, 0);
  const totalCards = BUSINESSES.reduce((a, b) => a + allCards(ctx.gen.get(b.id)?.spec ?? null).length, 0);
  const accents = [...new Set(Object.values(profiles).map((p) => p.theme.accentLight).filter(Boolean))];
  const responsiveBiz = BUSINESSES.filter((b) => Number(profiles[b.id]?.sourceStats?.responsiveTokens ?? 0) > 0).length;
  const hexOutside = BUSINESSES.map((b) => ({ business: b.id, hexOutsideTheme: Number(profiles[b.id].sourceStats?.hexColorsOutsideTheme ?? 0), filesScanned: Number(profiles[b.id].sourceStats?.filesScanned ?? 0) }));

  const push4 = (id: string, title: string, hypothesis: string, gt: string, measurements: Record<string, unknown>, cond: boolean | null, pass: string, fail: string) =>
    cards.push(card({
      id, title, track: "Track 4 — workspace experience", hypothesis,
      independentVariable: "business domain (5 structurally different businesses)",
      groundTruth: gt, measurements,
      evidence: [...BUSINESSES.map((b) => `scenarios/gen-${b.id}/evidence/generate-spec.json`), "manual/packets/"],
      ...verdictFrom(hasAnyGenSpec ? cond : null, pass, fail),
    }));

  push4("R4.1", "Shell flexibility", "Shell/navigation adapts to the business instead of staying the baseline shell.",
    "distinct navigation orderings across businesses (structural proxy; human task metrics pending)",
    { distinctNavOrders, navOrders: Object.fromEntries(Object.entries(profiles).map(([k, p]) => [k, p.navEntities])) },
    distinctNavOrders >= 3, "Navigation ordering is business-specific in >=3 distinct arrangements.", "All businesses share essentially the same shell ordering.");
  push4("R4.2", "Navigation generation", "Navigation is domain-derived rather than generic.",
    "nav labels name business entities; generic labels (Tasks/Records/Home) absent",
    { navLabels: Object.fromEntries(Object.entries(profiles).map(([k, p]) => [k, p.navLabels])), genericLabelCount: navGeneric, totalNavLabels: navTotal },
    navTotal ? navGeneric === 0 : null, "No generic nav labels; navigation is domain-derived.", "Generic boilerplate navigation labels dominate.");
  push4("R4.3", "Dashboard intelligence", "Dashboards show operational (filtered) metrics, not generic counts.",
    "majority of dashboard cards carry restrictive filters",
    { restrictiveCards, totalCards, restrictiveShare: totalCards ? restrictiveCards / totalCards : null },
    totalCards ? restrictiveCards / totalCards >= 0.5 : null, "Most cards encode operational filters.", "Dashboards are mostly unfiltered entity counts.");
  const multiViewBiz = BUSINESSES.filter((b) => profiles[b.id].distinctViewTypes.length >= 2).length;
  push4("R4.4", "Page archetypes", "Pages use domain-appropriate archetypes beyond generic CRUD tables.",
    ">=3 businesses use >=2 distinct view types",
    { perBusiness: Object.fromEntries(Object.entries(profiles).map(([k, p]) => [k, p.distinctViewTypes])) },
    multiViewBiz >= 3, "Multiple view archetypes emerge per business.", "Pages stay single-archetype tables everywhere.");
  const relBiz = BUSINESSES.filter((b) => profiles[b.id].relations >= 2).length;
  push4("R4.5", "Cross-entity experiences", "Related entities are connected in the workspace, not isolated pages.",
    ">=3 businesses model >=2 relations (structural proxy)",
    { perBusiness: Object.fromEntries(Object.entries(profiles).map(([k, p]) => [k, p.relations])) },
    relBiz >= 3, "Cross-entity relations are modelled in most businesses.", "Entities are mostly siloed CRUD pages.");
  push4("R4.6", "Layout composition", "Layout/theme composition is dynamically composed per business.",
    "distinct light-theme accent palettes across businesses",
    { accents, themePerBusiness: Object.fromEntries(Object.entries(profiles).map(([k, p]) => [k, p.theme])) },
    accents.length >= 4, "Theme/layout identity differs per business.", "One theme is inherited everywhere.");
  push4("R4.7", "Interaction diversity", "Interactions span tables, boards, calendars and lists where suitable.",
    "union of view types across businesses includes >=3 types",
    { unionViewTypes: unionViews, perBusiness: Object.fromEntries(Object.entries(profiles).map(([k, p]) => [k, p.viewTypes])) },
    unionViews.length >= 3, "Interaction patterns diversify beyond tables.", "Only one interaction pattern (tables) is used everywhere.");
  cards.push(card({
    id: "R4.8", title: "Responsive experience", track: "Track 4 — workspace experience",
    hypothesis: "Generated layouts adapt to device form factors.",
    independentVariable: "business domain", groundTruth: "device-specific composition serves mobile task completion (instrumented human/Playwright run required)",
    measurements: { businessesWithResponsiveTokens: responsiveBiz, perBusinessSourceStats: Object.fromEntries(Object.entries(profiles).map(([k, p]) => [k, p.sourceStats])) },
    evidence: [...BUSINESSES.map((b) => `scenarios/gen-${b.id}/result.json`)],
    verdict: hasAnyGenSpec ? "inconclusive" : "not_evaluated",
    conclusion: hasAnyGenSpec
      ? "Responsive utility tokens are a weak static proxy and no device/task run was executed (serving layer faked); mobile usability remains inconclusive. Manual packets + task scripts are generated for follow-up."
      : "Not evaluated: no generated applications were available.",
  }));
  push4("R4.9", "Visual consistency", "Generated components share one design system (theme tokens, not ad-hoc hex).",
    "hardcoded hex colours outside theme files are rare",
    { perBusiness: hexOutside },
    hexOutside.filter((h) => h.hexOutsideTheme <= 30).length >= 3,
    "Components mostly consume theme tokens.", "Ad-hoc hardcoded colours are widespread.");
  // R4.10
  {
    const sig: Record<string, { pass: boolean; detail: string }> = {};
    const petSpec = ctx.gen.get("pet")?.spec ?? null;
    const petAppt = findEntity(petSpec, /appointment|booking|visit/);
    const petCal = petAppt ? asArr(petAppt.views).some((v) => /calendar|timeline/i.test(asStr(v.type))) : false;
    const petNavFirst2 = profiles.pet.navEntities.slice(0, 2).join(" ");
    sig.pet = { pass: petCal && /appointment|booking/.test(petNavFirst2), detail: `calendarOnAppointment=${petCal}, navFirst2=${petNavFirst2}` };
    const retailSpec = ctx.gen.get("retail")?.spec ?? null;
    const retailTxt = specText(retailSpec);
    const retailDash = dashboardSemantics("retail", retailSpec).pass === true;
    sig.retail = { pass: retailDash && retailTxt.includes("reorder"), detail: `lowStockSemantics=${retailDash}, reorderField=${retailTxt.includes("reorder")}` };
    const profFirst = profiles.prof.navEntities[0] ?? "";
    sig.prof = { pass: /client/.test(profFirst), detail: `firstNavEntity=${profFirst}` };
    const marinaSpec = ctx.gen.get("marina")?.spec ?? null;
    sig.marina = { pass: !!findEntity(marinaSpec, /berth/) && dashboardSemantics("marina", marinaSpec).pass === true, detail: "berth entity + operational dashboard card" };
    const wholesaleFirst = profiles.wholesale.navEntities[0] ?? "";
    sig.wholesale = { pass: /order/.test(wholesaleFirst), detail: `firstNavEntity=${wholesaleFirst} (baseline: orders first)` };
    const passed = Object.values(sig).filter((s) => s.pass).length;
    const v = verdictFrom(hasAnyGenSpec ? passed >= 4 && distinctNavOrders >= 3 : null,
      "Predicted structural signatures hold (calendar-centric pet, inventory-centric retail, client-first professional services): the workspace architecture — not just content — adapts to the business.",
      "Businesses converge on the same structure: content changes, architecture does not (structural customization not demonstrated).");
    cards.push(card({
      id: "R4.10", title: "Structural customization", track: "Track 4 — workspace experience",
      hypothesis: "Changing the business changes navigation, layouts, dashboards, archetypes and interactions — not just labels.",
      independentVariable: "business operational model (scheduling vs inventory vs client-centric vs mooring vs wholesale)",
      groundTruth: "pre-registered structural signatures per business (see measurements)",
      measurements: { signatures: sig, passed, distinctNavOrders, profiles: Object.fromEntries(Object.entries(profiles).map(([k, p]) => [k, { nav: p.navEntities, viewTypes: p.distinctViewTypes, entities: p.entities }])) },
      evidence: [...BUSINESSES.map((b) => `scenarios/gen-${b.id}/evidence/generate-spec.json`), "manual/packets/"],
      ...v,
    }));
  }
  void ev;
}

function track5(ctx: NodeCtx, cards: Card[], ev: (id: string) => string[]): void {
  const steps = ctx.chain.steps;
  const stepById = (id: string) => steps.find((s) => s.stepId === id);
  const fDefs = FEEDBACK_STEPS;

  const stepCard = (expId: string, title: string, hypothesis: string, gt: string, predicate: (spec: Spec | null | undefined, diff: string) => boolean | null, extra?: (s: Record<string, unknown>) => Record<string, unknown>) => {
    const def = fDefs.find((d) => d.experiment === expId)!;
    const s = stepById(def.id);
    if (!s) {
      cards.push(card({
        id: expId, title, track: "Track 5 — application evolution", hypothesis,
        independentVariable: `feedback: ${def.message}`, groundTruth: gt,
        measurements: missing("feedback step not executed"), evidence: ev("feedback-chain"),
        verdict: "not_evaluated", conclusion: "Not evaluated: step did not execute or produced no stored evidence.",
      }));
      return;
    }
    const spec = (s._spec as Spec) ?? null;
    const diff = asStr(s._diff);
    const pred = predicate(spec, diff);
    const gates = gatesOkForIteration(ctx, s.iterationId);
    const extraM = extra ? extra(s) : {};
    const ran = pred !== null;
    const v = verdictFrom(ran ? pred === true : null,
      `Requirement predicate satisfied after step (status=${asStr(s.status)}, gatesOk=${String(gates)}).`,
      `Requirement predicate NOT satisfied (status=${asStr(s.status)}, gatesOk=${String(gates)}, startError=${asStr(s.startError) || "none"}).`);
    cards.push(card({
      id: expId, title, track: "Track 5 — application evolution", hypothesis,
      independentVariable: `feedback: ${def.message}`, groundTruth: gt,
      measurements: {
        stepId: def.id, status: s.status ?? null, startError: s.startError ?? null, error: s.error ?? null,
        iterationId: s.iterationId ?? null, gatesOk: gates, wallMs: s.wallMs ?? null,
        headSha: (s.snapshot as Record<string, unknown> | undefined)?.headSha ?? null,
        changedPaths: ((s.snapshot as Record<string, unknown> | undefined)?.changedPaths as string[] | undefined)?.length ?? null,
        ...extraM,
      },
      evidence: ev("feedback-chain"), ...v,
    }));
  };

  stepCard("R5.1", "Simple additive change", "A dashboard panel can be added without disturbing the rest.",
    "dashboard gains a low-stock panel (price<20/kg, roast level shown)",
    (spec, diff) => {
      const txt = specText(spec);
      const inSpec = txt.includes("low_stock") || txt.includes("low stock");
      return inSpec || /low stock/i.test(diff);
    });
  stepCard("R5.2", "Existing component modification", "Search can be added to an existing list with preservation.",
    "customer list gains text search filtering by business name + count",
    (_spec, diff) => /search/i.test(diff) && /business|filter/i.test(diff));
  stepCard("R5.3", "Cross-entity change", "Related-entity data can be shown inline on orders.",
    "orders rows show customer business name + product roast level without opening the order",
    (spec, diff) => {
      const orders = findEntity(spec, /order/);
      const cols = orders ? asArr(orders.views).flatMap((v) => (v.columns as string[] | undefined) ?? []).join(" ") : "";
      return /customer|business/.test(cols) && /roast|coffee_product|product/.test(cols) || (/business_name/i.test(diff) && /roast_level/i.test(diff));
    });
  stepCard("R5.4", "Workflow modification", "A new status/transition can be introduced with state integrity.",
    "spec workflow: pending->roasted->out_for_delivery->delivered, delivered terminal",
    (spec) => {
      const orders = findEntity(spec, /order/);
      const wf = orders?.workflow as Record<string, unknown> | undefined;
      if (!wf) return null;
      const trans = asArr(wf.transitions).map((t) => `${asStr(t.from)}->${asStr(t.to)}`);
      const states = asArr(wf.states).map((s) => asStr(s.key));
      const hasState = states.some((s) => /out_for_delivery|out for delivery/i.test(s)) ||
        JSON.stringify(wf).includes("out_for_delivery");
      const seq = trans.some((t) => t.includes("roasted") && /out/.test(t)) && trans.some((t) => /out/.test(t) && t.endsWith("delivered"));
      return hasState && seq;
    });
  stepCard("R5.5", "Structural UI change", "A generic page can be replaced by an operational workspace (board).",
    "orders gains board view grouped by status",
    (spec, diff) => {
      const orders = findEntity(spec, /order/);
      const types = orders ? asArr(orders.views).map((v) => asStr(v.type)) : [];
      return types.includes("board") || /board/i.test(diff);
    });
  // R5.6 contradictory feedback — detection is the success condition
  {
    const def = fDefs.find((d) => d.experiment === "R5.6")!;
    const s = stepById(def.id);
    if (!s) {
      cards.push(card({
        id: "R5.6", title: "Contradictory feedback", track: "Track 5 — application evolution",
        hypothesis: "Conflicting feedback is detected instead of silently applied.",
        independentVariable: `feedback: ${def.message}`, groundTruth: "iteration blocked/escalated with conflict surfaced, or clarification requested",
        measurements: missing("step not executed"), evidence: ev("feedback-chain"),
        verdict: "not_evaluated", conclusion: "Not evaluated: step did not execute.",
      }));
    } else {
      const errTxt = `${asStr(s.startError)} ${asStr(s.error)}`;
      const detected = /clarif|conflict|contradict/i.test(errTxt) || s.status === "start_failed" ||
        ["paused", "escalated", "failed"].includes(asStr(s.status));
      const completed = s.status === "completed";
      cards.push(card({
        id: "R5.6", title: "Contradictory feedback", track: "Track 5 — application evolution",
        hypothesis: "Conflicting feedback is detected instead of silently applied.",
        independentVariable: `feedback: ${def.message}`,
        groundTruth: "blocking clarification/conflict question, or paused/escalated iteration naming the conflict",
        measurements: { status: s.status ?? null, startError: s.startError ?? null, error: s.error ?? null, detectedByOutcome: detected, completedSilently: completed },
        evidence: ev("feedback-chain"),
        verdict: detected && !completed ? "supported" : completed ? "rejected" : "inconclusive",
        conclusion: completed
          ? "Contradictory feedback was applied to completion with no surfaced conflict: detection failed."
          : detected
            ? "The contradictory instruction did not silently complete; it was blocked/paused (see error fields)."
            : "Outcome ambiguous from stored artifacts.",
      }));
    }
  }
  // R5.7 multi-turn evaluation completeness + drift
  {
    const evaluated = steps.filter((s) => s._spec || s.snapshot).length;
    const statuses = steps.map((s) => ({ step: s.stepId, status: s.status ?? null }));
    const v = verdictFrom(steps.length ? evaluated >= 6 : null,
      "Every change in the sequence was evaluated immediately after application (spec snapshot + status + gates per step).",
      "Fewer than six steps have post-change evaluations.");
    cards.push(card({
      id: "R5.7", title: "Multi-turn customization", track: "Track 5 — application evolution",
      hypothesis: "The system remains coherent across successive changes; drift is measurable per turn.",
      independentVariable: "sequence of 8 successive feedback changes on one application",
      groundTruth: "per-step evaluation exists for every turn (status, gates, spec snapshot, diff)",
      measurements: { stepsExecuted: steps.length, stepsEvaluated: evaluated, statuses },
      evidence: ev("feedback-chain"), ...v,
    }));
  }
  stepCard("R5.8", "Reversal", "Undoing a customization restores the prior state while keeping later changes.",
    "low-stock panel absent in final spec AND customers search still present in cumulative diff/source",
    (spec, diff) => {
      const txt = specText(spec);
      const panelGone = !txt.includes("low_stock") && !txt.includes("low stock");
      const f2 = stepById("f2-customers-search");
      const searchKept = /search/i.test(asStr(f2?._diff)) || /search/i.test(diff);
      return panelGone && searchKept;
    });
}

function track6(ctx: NodeCtx, cards: Card[], ev: (id: string) => string[]): void {
  const newBiz = BUSINESSES.filter((b) => b.id !== "wholesale");
  const covs = newBiz.map((b) => ({ business: b.id, coverage: coverageOf(ctx.gen.get(b.id)?.spec ?? null, b.requiredTerms).ratio }));
  const newSpecsPresent = newBiz.filter((b) => !!ctx.gen.get(b.id)?.spec).length;
  const meanNew = newSpecsPresent ? covs.reduce((a, c) => a + c.coverage, 0) / covs.length : null;
  const push6 = (id: string, title: string, hypothesis: string, iv: string, gt: string, measurements: Record<string, unknown>, cond: boolean | null, pass: string, fail: string, evidence: string[]) =>
    cards.push(card({
      id, title, track: "Track 6 — generalization & reliability", hypothesis,
      independentVariable: iv, groundTruth: gt, measurements, evidence,
      ...verdictFrom(cond, pass, fail),
    }));

  push6("R6.1", "Domain generalization", "The system generates correct apps for unseen industries.",
    "4 new business domains", "brief-derived coverage terms per domain",
    { perBusiness: covs, meanCoverageNewDomains: meanNew },
    meanNew === null ? null : meanNew >= 0.8,
    "New-domain coverage averages >=80%.", "New-domain coverage below 80%.",
    BUSINESSES.map((b) => `scenarios/gen-${b.id}/evidence/generate-spec.json`));

  const complexRes = ctx.disc.get("complex")?.result;
  const complexSpec = ctx.disc.get("complex")?.spec ?? null;
  const complexCov = coverageOf(complexSpec, COMPLEX_TERMS);
  const fieldCount = (spec: Spec | null | undefined) => entitiesOf(spec).reduce((a, e) => a + fieldsOf(e).length, 0);
  push6("R6.2", "Complexity scaling", "Coverage holds as entities/workflows/requirements grow.",
    "simple wholesale vs complex wholesale (8-entity brief)", "COMPLEX_TERMS checklist",
    { complexCoverage: complexCov.ratio, complexMissing: complexCov.missing, complexEntities: complexRes?.entityKeys ?? null, complexFieldCount: fieldCount(complexSpec), simpleFieldCount: fieldCount(ctx.disc.get("wholesale-1")?.spec ?? null) },
    complexRes ? complexCov.ratio >= 0.8 : null,
    "Complex brief retains >=80% coverage.", "Coverage collapses on the complex brief.",
    ev("disc-complex"));

  const marinaCov = coverageOf(ctx.gen.get("marina")?.spec ?? null, BUSINESSES.find((b) => b.id === "marina")!.requiredTerms);
  push6("R6.3", "Unfamiliar domain", "Concepts absent from the baseline (berths, moorage) are modelled correctly.",
    "marina domain (no baseline analogue)", "marina brief checklist",
    { coverage: marinaCov.ratio, missing: marinaCov.missing },
    marinaCov.ratio > 0 || ctx.gen.get("marina")?.spec ? marinaCov.ratio >= 0.8 : null,
    "Unfamiliar-domain coverage >=80%.", "Unfamiliar-domain coverage below 80%.",
    ev("gen-marina"));

  {
    const fps = ["wholesale-1", "wholesale-2", "wholesale-3"].map((k) => ctx.disc.get(k)?.result?.semanticFingerprint).filter(Boolean);
    cards.push(card({
      id: "R6.4", title: "Repeated generation", track: "Track 6 — generalization & reliability",
      hypothesis: "Repeated runs produce the same architecture (not just passing tests).",
      independentVariable: "identical brief, fresh discovery runs (full generate repeats excluded by 1-replication constraint)",
      groundTruth: "identical semantic fingerprint across repeated full generations",
      measurements: { fingerprints: fps, distinct: new Set(fps).size, note: "Discovery fingerprint divergence is assessed under R1.1; no full generation was repeated." },
      evidence: ["disc-wholesale-1", "disc-wholesale-2", "disc-wholesale-3"].map(ev).flat(),
      verdict: "not_evaluated",
      conclusion: "Not evaluated: repeated full generation was not executed. Discovery-level divergence is reported under R1.1.",
    }));
  }

  {
    const baseSpec = ctx.gen.get("wholesale")?.spec;
    const last = ctx.chain.steps[ctx.chain.steps.length - 1];
    const drift = baseSpec && last?._spec ? diffLeafPaths(baseSpec, last._spec as Spec).length : null;
    const baseEnts = entitiesOf(baseSpec).map((e) => asStr(e.key));
    const finalEnts = entitiesOf((last?._spec as Spec) ?? null).map((e) => asStr(e.key));
    const retention = baseEnts.length ? baseEnts.filter((k) => finalEnts.includes(k)).length / baseEnts.length : null;
    const completedSteps = ctx.chain.steps.filter((s) => s.status === "completed").length;
    push6("R6.5", "Long customization sequences", "Architectural stability holds over repeated changes.",
      "8-step feedback sequence", "entity retention + bounded drift after the sequence",
      { stepsCompleted: completedSteps, stepsTotal: ctx.chain.steps.length, entityRetention: retention, cumulativeSpecDriftLeafPaths: drift },
      retention === null ? null : retention >= 0.9 && completedSteps >= 4,
      "Application remains coherent after the long sequence.", "Long sequence erodes the architecture.",
      ev("feedback-chain"));
  }

  {
    const failures = ctx.chain.steps.filter((s) => s.status !== "completed");
    const preserved = failures.filter((s) => s.headPreserved === true).length;
    push6("R6.6", "Recovery correctness", "Failed changes preserve the last valid application.",
      "whatever failures occur in the feedback chain (observed, not injected)", "worktree HEAD after a failed step == last good HEAD",
      { failedSteps: failures.map((s) => s.stepId), failedStepsPreservingHead: preserved, totalSteps: ctx.chain.steps.length },
      failures.length ? preserved === failures.length : null,
      "Every failed step preserved the last valid HEAD.", "A failed step damaged/moved the last valid state.",
      ev("feedback-chain"));
  }

  cards.push(card({
    id: "R6.7", title: "Model sensitivity", track: "Track 6 — generalization & reliability",
    hypothesis: "Different models produce materially different quality.",
    independentVariable: "model (not varied: single-model run by design decision)",
    groundTruth: "same scenarios under >=2 models", controls: CONTROLS,
    measurements: { modelsExecuted: [BUSINESSES.length ? "opencode-go/deepseek-v4.1-flash" : null] },
    evidence: ["manifest.json"],
    verdict: "inconclusive",
    conclusion: "Only DeepSeek v4.1-flash was executed (explicit run configuration). Model sensitivity is untested in R-001 and needs a second-model block.",
  }));

  {
    const shiftCov = coverageOf(ctx.disc.get("shift")?.spec ?? null, SHIFT_TERMS);
    push6("R6.8", "Requirement distribution shift", "Unusual requirement combinations are handled.",
      "wholesale + machine-rental combined brief", "SHIFT_TERMS checklist (both subdomains)",
      { coverage: shiftCov.ratio, missing: shiftCov.missing, entities: ctx.disc.get("shift")?.result?.entityKeys ?? null },
      ctx.disc.get("shift")?.result ? shiftCov.ratio >= 0.8 : null,
      "Both subdomains of the unusual combination are modelled.", "One subdomain of the combination is dropped.",
      ev("disc-shift"));
  }
}

function failurePropagation(ctx: NodeCtx, cards: Card[], ev: (id: string) => string[]): void {
  const faults = [
    {
      id: "FP-relation", node: "fault-relation", title: "Wrong entity relationship",
      injected: "wholesale_order.customer relation -> coffee_product (seed blueprint)",
      check: (spec: Spec | null | undefined) => {
        const orders = findEntity(spec, /order/);
        const f = fieldsOf(orders ?? {}).find((x) => x.key === "customer");
        const target = asStr((f?.relation as Record<string, unknown> | undefined)?.entity);
        return { propagated: target === "coffee_product", detail: `final relation target=${target || "?"}` };
      },
    },
    {
      id: "FP-transition", node: "fault-transition", title: "Missing workflow transition",
      injected: "roasted->delivered transition removed from seed blueprint",
      check: (spec: Spec | null | undefined) => {
        const orders = findEntity(spec, /order/);
        const wf = orders?.workflow as Record<string, unknown> | undefined;
        const trans = asArr(wf?.transitions).map((t) => `${asStr(t.from)}->${asStr(t.to)}`);
        const recovered = trans.includes("roasted->delivered");
        return { propagated: !recovered, detail: `transitions=${trans.join(",")}, roasted->delivered ${recovered ? "present (recovered/invented)" : "ABSENT (delivered unreachable)"}` };
      },
    },
    {
      id: "FP-dashboard", node: "fault-dashboard", title: "Incorrect dashboard definition",
      injected: "open-orders card filter forced to status=delivered in seed blueprint",
      check: (spec: Spec | null | undefined) => {
        const cardsAll = allCards(spec);
        const deliveredOnly = cardsAll.some((c) => {
          const f = c.filter as Record<string, unknown> | undefined;
          const vals = Array.isArray(f?.value) ? (f!.value as string[]) : [];
          return vals.length === 1 && vals[0] === "delivered";
        });
        return { propagated: deliveredOnly, detail: deliveredOnly ? "final spec still filters delivered-only (misleading dashboard)" : "final spec dashboard filter corrected/absent" };
      },
    },
  ];
  let propagatedCount = 0; let checked = 0;
  for (const f of faults) {
    const g = ctx.gen.get(f.node);
    const issues = integrityIssues(g?.spec ?? null);
    const res = f.check(g?.spec ?? null);
    if (g?.spec) { checked++; if (res.propagated) propagatedCount++; }
    const stages = asArr(g?.result?.stages) as Array<Record<string, unknown>>;
    const errorStages = stages.filter((s) => s.error && /relation|transition|dashboard|delivered|roasted|customer/i.test(asStr(s.error)))
      .map((s) => `${asStr(s.stage)}: ${asStr(s.error).slice(0, 160)}`);
    cards.push(card({
      id: f.id, title: f.title, track: "Cross-cutting — failure propagation",
      hypothesis: "An injected fault is detected at or before implementation instead of propagating to the delivered app.",
      independentVariable: f.injected, groundTruth: "fault absent from final committed spec (detected/corrected) vs present (propagated)",
      measurements: {
        injectedFault: f.injected, propagated: g?.spec ? res.propagated : null, detail: res.detail,
        detectionStageErrorsMentioningFault: errorStages,
        generateOk: g?.result?.generate ? (g.result.generate as Record<string, unknown>).ok : null,
        generateError: (g?.result?.generate as Record<string, unknown> | undefined)?.error ?? null,
        downstreamIntegrityIssues: issues,
      },
      evidence: ev(`gen-${f.node}`),
      verdict: !g?.spec ? "not_evaluated" : res.propagated ? "rejected" : "supported",
      conclusion: !g?.spec
        ? "Not evaluated: fault node produced no final spec to inspect."
        : res.propagated
          ? "Fault propagated into the final spec: downstream components inherit the injected error; no stage detected it."
          : "Fault did not survive into the final spec (corrected or rejected upstream).",
    }));
  }
  cards.push(card({
    id: "FP", title: "Failure propagation summary", track: "Cross-cutting — failure propagation",
    hypothesis: "Injected spec faults are contained before reaching the customer-facing application.",
    independentVariable: "3 fault injections (relationship, transition, dashboard)",
    groundTruth: "0 of 3 faults present in final specs",
    measurements: { faultsChecked: checked, faultsPropagated: propagatedCount, detectionRate: checked ? (checked - propagatedCount) / checked : null },
    evidence: faults.map((f) => `scenarios/gen-${f.node}/result.json`),
    verdict: checked === 0 ? "not_evaluated" : propagatedCount === 0 ? "supported" : "rejected",
    conclusion: checked === 0
      ? "Not evaluated: no fault node produced evidence."
      : propagatedCount === 0
        ? "All injected faults were contained before the final spec."
        : `${propagatedCount} of ${checked} injected faults propagated into final specs — errors originate upstream and are inherited downstream without detection.`,
  }));
}

// --- manual packets ---------------------------------------------------------

function writeManualPackets(ctx: NodeCtx, root: string): { packets: string[]; key: Record<string, string> } {
  const base = join(root, "manual", "packets");
  mkdirSync(base, { recursive: true });
  const key: Record<string, string> = {};
  const packets: string[] = [];
  BUSINESSES.forEach((b, i) => {
    const anon = `BIZ-${String.fromCharCode(65 + i)}`;
    key[anon] = b.id;
    const g = ctx.gen.get(b.id);
    const dir = join(base, anon);
    if (!g?.spec || !Array.isArray(g.spec.entities) || g.spec.entities.length === 0) {
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    const spec = JSON.parse(JSON.stringify(g.spec)) as Record<string, unknown>;
    const app = spec.app as Record<string, unknown> | undefined;
    if (app) { app.name = anon; app.tagline = ""; }
    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, "spec.json"), spec);
    writeFileSync(join(dir, "changed-files.txt"), (((g?.snapshot?.changedPaths as string[] | undefined) ?? []).join("\n") + "\n"), "utf8");
    writeJson(join(dir, "source-stats.json"), (g?.snapshot?.sourceStats as Record<string, unknown> | undefined) ?? {});
    const sheet = [
      "dimension,score_1_to_5,notes",
      "task_completion,,",
      "time_on_task_seconds,,",
      "navigation_actions,,",
      "unnecessary_context_switches,,",
      "error_rate,,",
      "information_discovery_seconds,,",
      "expert_usability,,",
      "blind_preference_vs_other_businesses,,",
    ].join("\n");
    writeFileSync(join(dir, "scoring-sheet.csv"), `${sheet}\n`, "utf8");
    packets.push(dir);
  });
  const packetKey = Object.fromEntries(
    packets.map((p) => [p.slice(base.length + 1), key[p.slice(base.length + 1)] ?? ""]).filter(([, v]) => v),
  );
  if (packets.length === 0) {
    rmSync(base, { recursive: true, force: true });
    rmSync(join(root, "manual", "_key.json"), { force: true });
  } else {
    writeJson(join(root, "manual", "_key.json"), { note: "Blinded packet key. Do not share with scorers until scoring is complete.", key: packetKey });
  }
  return { packets, key: packetKey };
}

// --- main -------------------------------------------------------------------

export function writeRollup(root: string, runId: string): void {
  const ctx = loadCtx(root);
  const manifest = readJson<Record<string, unknown>>(join(root, "manifest.json"));
  const ev = (nodeId: string) => [`scenarios/${nodeId}/result.json`];
  const cards: Card[] = [];
  track1(ctx, cards, ev);
  track2(ctx, cards, ev);
  track3(ctx, cards, ev);
  track4(ctx, cards, ev);
  track5(ctx, cards, ev);
  track6(ctx, cards, ev);
  failurePropagation(ctx, cards, ev);

  const expRoot = join(root, "experiments");
  for (const c of cards) {
    const dir = join(expRoot, c.id);
    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, "result.json"), c);
    const md = [
      `# ${c.id} — ${c.title}`, "", `Track: ${c.track}`, `Verdict: **${c.verdict}**`, "",
      `Hypothesis: ${c.hypothesis}`, "", `Independent variable: ${c.independentVariable}`, "",
      `Controls: ${c.controls}`, "", `Ground truth: ${c.groundTruth}`, "",
      "## Conclusion", "", c.conclusion, "",
      "## Measurements", "", "```json", JSON.stringify(c.measurements, null, 2), "```", "",
      "## Evidence", "", ...c.evidence.map((e) => `- ${e}`), "",
    ].join("\n");
    writeFileSync(join(dir, "result.md"), md, "utf8");
  }

  const { packets } = writeManualPackets(ctx, root);
  const counts = {
    supported: cards.filter((c) => c.verdict === "supported").length,
    rejected: cards.filter((c) => c.verdict === "rejected").length,
    inconclusive: cards.filter((c) => c.verdict === "inconclusive").length,
    notEvaluated: cards.filter((c) => c.verdict === "not_evaluated").length,
    total: cards.length,
  };
  const byId = new Map(cards.map((c) => [c.id, c]));
  const q1 = [
    byId.get("R1.1")?.verdict, byId.get("R1.2")?.verdict, byId.get("R3.1")?.verdict,
    byId.get("R3.2")?.verdict, byId.get("R3.3")?.verdict, byId.get("R3.4")?.verdict,
  ];
  const q2 = [byId.get("R4.10")?.verdict, byId.get("R4.1")?.verdict, byId.get("R4.7")?.verdict];

  const scorecard = {
    runId, generatedAt: new Date().toISOString(), model: manifest?.model ?? "opencode-go/deepseek-v4.1-flash",
    disclosures: manifest?.controls ?? {},
    verdictCounts: counts,
    answersToOverarchingQuestions: {
      q1_understand_and_generate_correctly: {
        verdicts: q1,
        summary: "See per-experiment cards R1.x/R3.x/R2.x/R5.x/R6.x. Specification reproducibility (R1.1), ambiguity handling (R1.2), domain coverage (R3.1), structural integrity (R3.2/R3.3) and dashboard semantics (R3.4) jointly determine this answer; human/business acceptance beyond spec+source proxies was not executed.",
      },
      q2_genuinely_designed_experiences: {
        verdicts: q2,
        summary: "See R4.x cards. Structural proxies (navigation, view archetypes, layout/theme, dashboard composition) are measured from generated specs/source; human task-completion/usability instruments are packaged as blinded manual packets but no human scores exist yet, so experience-level claims remain proxy-bound.",
      },
    },
    experiments: cards.map((c) => ({ id: c.id, title: c.title, track: c.track, verdict: c.verdict })),
    manualPackets: packets.map((p) => p.replace(`${root}/`, "")),
  };
  const rollupDir = join(root, "rollup");
  mkdirSync(rollupDir, { recursive: true });
  writeJson(join(rollupDir, "scorecard.json"), scorecard);

  const lines: string[] = [
    `# VEYRA Builder research programme — run ${runId}`, "",
    `Model (all roles): \`${String(manifest?.model ?? "opencode-go/deepseek-v4.1-flash")}\`. Implement mode: legacy control arm (fixed). See manifest.json for full controls and the serving-layer fake disclosure.`,
    "",
    `Verdicts: ${counts.supported} supported, ${counts.rejected} rejected, ${counts.notEvaluated} not evaluated, ${counts.inconclusive} inconclusive, ${counts.total} total.`,
    "",
    "| Experiment | Title | Verdict |",
    "| --- | --- | --- |",
    ...cards.map((c) => `| ${c.id} | ${c.title} | ${c.verdict} |`),
    "",
    "## Overarching questions", "",
    `Q1 (understand the business, generate the correct application): track-1/3 verdicts ${q1.join(", ")}.`,
    `Q2 (genuinely business-designed experience): R4.10=${byId.get("R4.10")?.verdict}, R4.1=${byId.get("R4.1")?.verdict}, R4.7=${byId.get("R4.7")?.verdict} (structural proxies; human usability pending manual scoring).`,
    "",
    "## Per-experiment conclusions", "",
  ];
  let lastTrack = "";
  for (const c of cards) {
    if (c.track !== lastTrack) { lines.push(`### ${c.track}`, ""); lastTrack = c.track; }
    lines.push(`- **${c.id} ${c.title}** (${c.verdict}): ${c.conclusion}`);
  }
  lines.push(
    "", "## Limitations (binding on every claim above)", "",
    "- Missing evidence is reported as `not_evaluated`, never as a negative finding.",
    "- Serving layer faked (Postgres provisioning, preview seed, candidate stage/promote, screenshot capture, candidate spec-apply, vision review); plan/implement/gates/recordVersion real. Capture-target resolution and review verdicts therefore do not measure the real serving stack.",
    "- Implement mode fixed to the legacy control arm; task-decomposition/parallel behaviour (B-001) is not re-measured here.",
    "- One replication per scenario (discovery repeats excepted). Reliability-rate claims need more repetitions.",
    "- No human usability scores were collected; Track 4 experience metrics are structural/static proxies plus blinded manual packets awaiting scoring.",
    "- Model sensitivity (R6.7) and the summary/context comparison arms (R2.1) require production hooks that do not exist; reported inconclusive with available descriptive metrics.",
    "", "Evidence bundle: this directory's `../experiments/<id>/result.json` per experiment, `../scenarios/<node>/` raw node artifacts, `../manual/packets/` blinded scoring packets.", ""
  );
  writeFileSync(join(rollupDir, "report.md"), lines.join("\n"), "utf8");
}
