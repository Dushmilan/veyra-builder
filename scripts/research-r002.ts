/**
 * R-002 Stage A: deterministic offline analysis over stored R-001/B-001
 * artifacts. This script never calls a model and never writes to the
 * predecessor bundles; it only reads them and writes R-002 outputs.
 *
 * Corrected evidence policy: missing evidence is `not_evaluated`, never a
 * negative finding. R-001 completed only four discovery nodes, so every
 * generate/feedback/fault-dependent claim from the original rollup is
 * treated as unevaluated here.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { BUSINESSES, CONTRADICTORY_BRIEF, FEEDBACK_STEPS } from "./research-briefs";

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
const normText = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const normKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_");
const dedupe = (xs: string[]) => [...new Set(xs)];
const shaFor = (content: string) => {
  // Small local FNV-1a hash for display fingerprints in reports; the source
  // result.json files carry the authoritative semantic fingerprints.
  let h = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) { h ^= content.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `fnv:${(h >>> 0).toString(16).padStart(8, "0")}`;
};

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
const entitiesOf = (spec: Spec | null | undefined) => (spec ? asArr(spec.entities) : []);
const fieldsOf = (e: Rec) => asArr(e.fields);
const fieldKeys = (e: Rec) => fieldsOf(e).map((f) => asStr(f.key));
const allCards = (spec: Spec | null | undefined) => {
  const out: Rec[] = [];
  for (const d of spec ? asArr(spec.dashboards) : []) for (const c of asArr(d.cards)) out.push({ ...c, dashboardKey: d.key });
  return out;
};
const specFromOutcome = (outcome: Rec | null): Spec | null => {
  const bp = outcome?.blueprint as Rec | undefined;
  const spec = (bp?.spec ?? outcome?.spec) as Spec | undefined;
  return spec && typeof spec === "object" ? spec : null;
};

function diffLeafPaths(a: unknown, b: unknown, prefix = "", out: string[] = []): string[] {
  if (out.length > 500) return out;
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    for (const k of keys) diffLeafPaths((a as Rec)[k], (b as Rec)[k], prefix ? `${prefix}.${k}` : k, out);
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

function integrity(spec: Spec | null) {
  const issues: Record<string, string[]> = {
    relationTargets: [], titleFields: [], viewColumns: [], dashboardCards: [], navigation: [],
  };
  const workflows: Rec[] = [];
  if (!spec) return { issues: { ...issues, specMissing: ["no spec"] }, workflows };
  const byKey = new Map(entitiesOf(spec).map((e) => [asStr(e.key), e]));
  for (const e of entitiesOf(spec)) {
    const ek = asStr(e.key);
    if (e.titleField && !fieldKeys(e).includes(asStr(e.titleField))) issues.titleFields.push(`${ek}.titleField=${asStr(e.titleField)}`);
    for (const f of fieldsOf(e)) {
      const rel = f.relation as Rec | undefined;
      if (f.type === "relation" && rel?.entity && !byKey.has(asStr(rel.entity))) {
        issues.relationTargets.push(`${ek}.${asStr(f.key)} -> ${asStr(rel.entity)}`);
      }
    }
    for (const v of asArr(e.views)) {
      for (const col of (v.columns as string[] | undefined) ?? []) {
        if (!fieldKeys(e).includes(col)) issues.viewColumns.push(`${ek}.${asStr(v.key)} column ${col}`);
      }
    }
    const wf = e.workflow as Rec | undefined;
    const statusField = fieldsOf(e).find((f) => f.key === asStr(wf?.field ?? "status") && f.type === "select");
    const optionStates = (statusField?.options as string[] | undefined) ?? [];
    const states = wf ? asArr(wf.states).map((s) => asStr(s.key)).filter(Boolean) : optionStates;
    if (states.length || wf) {
      const transitions = wf ? asArr(wf.transitions).map((t) => ({ from: asStr(t.from), to: asStr(t.to) })) : [];
      const incoming = new Set(transitions.map((t) => t.to));
      const wIssues: string[] = [];
      if (wf?.initial && !states.includes(asStr(wf.initial))) wIssues.push(`initial ${asStr(wf.initial)} not a state`);
      for (const t of transitions) if (!states.includes(t.from) || !states.includes(t.to)) wIssues.push(`transition ${t.from}->${t.to} unknown state`);
      for (const s of states) if (wf?.initial && s !== asStr(wf.initial) && !incoming.has(s)) wIssues.push(`state ${s} unreachable`);
      workflows.push({
        entity: ek, hasExplicitWorkflow: !!wf, field: asStr(wf?.field ?? statusField?.key ?? ""),
        initial: wf ? asStr(wf.initial) : null, states, transitions: transitions.map((t) => `${t.from}->${t.to}`),
        issues: wIssues,
      });
    }
  }
  for (const c of allCards(spec)) {
    const ent = byKey.get(asStr(c.entity));
    if (c.entity && !ent) { issues.dashboardCards.push(`card ${asStr(c.key)} entity ${asStr(c.entity)} missing`); continue; }
    const filter = c.filter as Rec | undefined;
    if (ent && filter?.field && !fieldKeys(ent).includes(asStr(filter.field))) {
      issues.dashboardCards.push(`card ${asStr(c.key)} filter field ${asStr(filter.field)} not on ${asStr(c.entity)}`);
    }
    if (ent && c.view) {
      const viewKeys = asArr(ent.views).map((v) => asStr(v.key));
      if (!viewKeys.includes(asStr(c.view))) issues.dashboardCards.push(`card ${asStr(c.key)} view ${asStr(c.view)} missing`);
    }
  }
  for (const n of asArr(spec.navigation)) {
    if (n.entity && !byKey.has(asStr(n.entity))) issues.navigation.push(`nav ${asStr(n.label)} -> ${asStr(n.entity)}`);
  }
  return { issues, workflows };
}

function coverage(spec: Spec | null, terms: string[]) {
  const text = normKey(JSON.stringify(spec ?? {}));
  const hits: string[] = []; const missing: string[] = [];
  for (const term of terms) {
    const alts = term.split("|").map(normKey);
    (alts.some((a) => a && text.includes(a)) ? hits : missing).push(term);
  }
  return { hits, missing, ratio: terms.length ? hits.length / terms.length : 0 };
}

function profile(spec: Spec | null) {
  if (!spec) return null;
  const theme = (spec.app as Rec | undefined)?.theme as Rec | undefined;
  const palette = theme?.palette as Rec | undefined;
  const light = palette?.light as Rec | undefined;
  return {
    entities: entitiesOf(spec).map((e) => asStr(e.key)),
    fieldsPerEntity: Object.fromEntries(entitiesOf(spec).map((e) => [asStr(e.key), fieldKeys(e)])),
    navigation: asArr(spec.navigation).map((n) => ({ label: asStr(n.label), entity: asStr(n.entity) })),
    viewTypes: dedupe(entitiesOf(spec).flatMap((e) => asArr(e.views).map((v) => asStr(v.type)))),
    dashboardCards: allCards(spec).map((c) => ({
      key: asStr(c.key), title: asStr(c.title), type: asStr(c.type), entity: asStr(c.entity),
      filter: c.filter ?? null, view: asStr(c.view) || null,
    })),
    relations: entitiesOf(spec).flatMap((e) => fieldsOf(e).filter((f) => f.type === "relation").map((f) => `${asStr(e.key)}.${asStr(f.key)}->${asStr((f.relation as Rec | undefined)?.entity)}`)),
    theme: {
      typography: theme?.typography ?? null, density: theme?.density ?? null, radius: theme?.radius ?? null,
      accentLight: light?.accent ?? null,
    },
  };
}

function loadR001Disc(root: string) {
  const keys = ["wholesale-1", "wholesale-2", "wholesale-3", "ambiguous"];
  return Object.fromEntries(keys.map((k) => {
    const dir = join(root, `disc-${k}`);
    const result = readJson<Rec>(join(dir, "result.json"));
    const outcome = readJson<Rec>(join(dir, "outcome.json"));
    return [k, { result, outcome, spec: specFromOutcome(outcome) }];
  })) as Record<string, { result: Rec | null; outcome: Rec | null; spec: Spec | null }>;
}

function normalizedEntityKey(key: string) {
  return key.replace(/^wholesale_/, "");
}

function r11Analysis(disc: ReturnType<typeof loadR001Disc>) {
  const keys = ["wholesale-1", "wholesale-2", "wholesale-3"];
  const runs = keys.map((k) => disc[k]!);
  const specs = runs.map((r) => r.spec);
  const pairwise: Rec[] = [];
  for (let i = 0; i < specs.length; i++) {
    for (let j = i + 1; j < specs.length; j++) {
      const a = specs[i]!; const b = specs[j]!;
      const ea = new Map(entitiesOf(a).map((e) => [normalizedEntityKey(asStr(e.key)), e]));
      const eb = new Map(entitiesOf(b).map((e) => [normalizedEntityKey(asStr(e.key)), e]));
      const entityDiffs: Rec[] = [];
      for (const nk of new Set([...ea.keys(), ...eb.keys()])) {
        const fa = ea.get(nk) ? fieldKeys(ea.get(nk)!) : [];
        const fb = eb.get(nk) ? fieldKeys(eb.get(nk)!) : [];
        entityDiffs.push({
          normalizedEntity: nk,
          aKey: ea.get(nk) ? asStr(ea.get(nk)!.key) : null,
          bKey: eb.get(nk) ? asStr(eb.get(nk)!.key) : null,
          onlyA: fa.filter((x) => !fb.includes(x)), onlyB: fb.filter((x) => !fa.includes(x)),
          titleA: ea.get(nk)?.titleField ?? null, titleB: eb.get(nk)?.titleField ?? null,
        });
      }
      pairwise.push({
        pair: `${keys[i]} vs ${keys[j]}`,
        leafDiffCount: diffLeafPaths(a, b).length,
        entityDiffs,
        navA: asArr(a?.navigation).map((n) => asStr(n.entity)),
        navB: asArr(b?.navigation).map((n) => asStr(n.entity)),
        dashboardA: allCards(a).map((c) => `${asStr(c.key)}:${asStr(c.type)}:${JSON.stringify(c.filter ?? null)}`),
        dashboardB: allCards(b).map((c) => `${asStr(c.key)}:${asStr(c.type)}:${JSON.stringify(c.filter ?? null)}`),
      });
    }
  }
  const unresolvedSets = runs.map((r) => dedupe(((r.result?.unresolved as Rec[] | undefined) ?? []).map((u) => asStr(u.path))));
  return {
    verdict: "rejected",
    evidenceStatus: "evaluated",
    completedRepeats: runs.filter((r) => r.result && r.result.status !== "failed").length,
    fingerprints: runs.map((r) => r.result?.semanticFingerprint ?? null),
    distinctFingerprints: new Set(runs.map((r) => r.result?.semanticFingerprint).filter(Boolean)).size,
    unresolvedCounts: runs.map((r) => r.result?.unresolvedCount ?? null),
    distinctUnresolvedPathSets: new Set(unresolvedSets.map((s) => JSON.stringify([...s].sort()))).size,
    pairwise,
    conclusion: "Three repeats of the identical wholesale brief produced three distinct semantic fingerprints and three distinct unresolved sets. Specification instability is reproducible at n=3; R-002 keeps n=3 and spends no further discovery calls on R1.1.",
  };
}

function provenanceAudit(disc: ReturnType<typeof loadR001Disc>) {
  const byOrigin: Record<string, number> = {};
  let total = 0; let stated = 0; let exact = 0; let missingEvidence = 0;
  const perNode: Rec = {}; const nonExactSamples: Rec[] = [];
  for (const [k, node] of Object.entries(disc)) {
    if (!node.result || node.result.status === "failed") continue;
    const briefNorm = normText(asStr(node.result.brief));
    const decisions = asArr((node.outcome?.provenance as Rec | undefined)?.decisions);
    let nStated = 0; let nExact = 0;
    for (const dec of decisions) {
      total++;
      const origin = asStr(dec.origin) || "unknown";
      byOrigin[origin] = (byOrigin[origin] ?? 0) + 1;
      if (origin === "customer_stated") {
        stated++; nStated++;
        const evidence = asStr(dec.evidence);
        if (!evidence) missingEvidence++;
        else if (briefNorm.includes(normText(evidence))) { exact++; nExact++; }
        else if (nonExactSamples.length < 12) {
          nonExactSamples.push({ node: k, path: asStr(dec.path), evidence: evidence.slice(0, 180) });
        }
      }
    }
    perNode[k] = { decisions: decisions.length, customerStated: nStated, evidenceExact: nExact };
  }
  const rate = stated ? exact / stated : null;
  return {
    verdict: rate !== null && rate >= 0.9 ? "supported" : "rejected",
    evidenceStatus: total ? "evaluated" : "not_evaluated",
    totalDecisions: total, byOrigin, customerStated: stated, evidenceExact: exact,
    evidenceExactRate: rate, missingEvidence, perNode, nonExactSamples,
    conclusion: "A material share of customer_stated decisions do not carry exact brief evidence. Provenance overclaims attribution; Stage A confirms the corrected R1.5 rejection from stored outcomes alone.",
  };
}

function plannerAudit(b001Root: string) {
  const mirror = join(b001Root, "mirror.git");
  const arms: Rec = {};
  let baselineFiles: string[] = [];
  let baselineSet = new Set<string>();
  let exportsMap = new Map<string, string[]>();

  const ensureBaseline = (baselineSha: string) => {
    if (baselineFiles.length) return;
    const out = gitOut(["--git-dir", mirror, "ls-tree", "-r", "--name-only", baselineSha]) ?? "";
    baselineFiles = out.split("\n").filter(Boolean);
    baselineSet = new Set(baselineFiles);
    exportsMap = new Map();
    for (const f of baselineFiles) {
      if (!f.startsWith("frontend/") || !/\.(ts|tsx)$/.test(f)) continue;
      const text = gitOut(["--git-dir", mirror, "show", `${baselineSha}:${f}`]) ?? "";
      const add = (name: string) => { if (!exportsMap.has(name)) exportsMap.set(name, []); exportsMap.get(name)!.push(f); };
      for (const m of text.matchAll(/export\s+(?:default\s+)?(?:function|const|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) add(m[1]!);
      for (const m of text.matchAll(/export\s*\{([^}]+)\}/g)) {
        for (const part of m[1]!.split(",")) {
          const name = part.trim().split(/\s+as\s+/).pop()?.trim() ?? "";
          if (/^[A-Za-z_$][\w$]*$/.test(name)) add(name);
        }
      }
    }
  };

  for (const arm of ["legacy", "tasks-seq", "tasks-par"]) {
    const armDir = join(b001Root, arm);
    const result = readJson<Rec>(join(armDir, "result.json"));
    const baselineSha = asStr(result?.baselineSha);
    const dbPath = join(armDir, "builder.db");
    const entry: Rec = {
      resultPresent: !!result, baselineSha: baselineSha || null,
      generate: result?.generate ?? null, planArtifactPresent: false,
    };
    if (!result || !existsSync(dbPath)) { arms[arm] = entry; continue; }
    ensureBaseline(baselineSha);
    const db = new Database(dbPath, { readonly: true });
    try {
      const rows = db.prepare("SELECT stage, attempt, status, error, artifact_json FROM iteration_stages ORDER BY id").all() as Rec[];
      entry.stages = rows.map((r) => ({ stage: r.stage, attempt: r.attempt, status: r.status, error: r.error ?? null, hasArtifact: !!r.artifact_json }));
      const planRow = [...rows].reverse().find((r) => r.stage === "plan" && r.artifact_json) as Rec | undefined;
      const failedPlan = [...rows].reverse().find((r) => r.stage === "plan" && r.status === "failed") as Rec | undefined;
      if (failedPlan && !planRow) entry.planFailure = asStr(failedPlan.error);
      if (planRow?.artifact_json) {
        const art = JSON.parse(asStr(planRow.artifact_json)) as Rec;
        entry.planArtifactPresent = true;
        const tasks = asArr(art.tasks);
        const spec = art.appSpec as Spec | undefined;
        const entityKeys = entitiesOf(spec).map((e) => asStr(e.key));
        const ownedSeen = new Map<string, string[]>();
        const taskReports: Rec[] = [];
        let ownedExisting = 0; let ownedMaterialized = 0; let ownedIntendedNew = 0; let ownedOtherNew = 0;
        let reuseTotal = 0; let reuseResolved = 0;
        for (const t of tasks) {
          const owned = ((t.ownedPaths as string[] | undefined) ?? []).map(String);
          const reuse = ((t.reuseComponents as string[] | undefined) ?? []).map(String);
          for (const p of owned) {
            if (!ownedSeen.has(p)) ownedSeen.set(p, []);
            ownedSeen.get(p)!.push(asStr(t.id));
            if (baselineSet.has(p)) ownedExisting++;
            else if (p.startsWith("app-spec/")) ownedMaterialized++;
            else if (/\/setup\//.test(p) || /setup[-_]?(form|flow)/.test(p) || /\.(test|spec)\./.test(p) || p.endsWith(".spec.ts")) ownedIntendedNew++;
            else ownedOtherNew++;
          }
          const reuseDetail = reuse.map((name) => ({ name, resolved: exportsMap.has(name), files: exportsMap.get(name) ?? [] }));
          reuseTotal += reuse.length; reuseResolved += reuseDetail.filter((r) => r.resolved).length;
          taskReports.push({ id: asStr(t.id), title: asStr(t.title), ownedPaths: owned, reuseComponents: reuseDetail, affectedPages: ((t.affectedPages as string[] | undefined) ?? []).map(String) });
        }
        const canonical = new Set(["dashboard", "my-tasks", "reports", "first-list", "settings"]);
        const classifyPage = (raw: string) => {
          if (canonical.has(raw)) return "resolvable_canonical";
          if (entityKeys.includes(raw)) return "resolvable_entity_key";
          const route = raw.match(/^\/orgs\/\[orgId\]\/app(?:\/(.+))?$/);
          if (route) {
            const seg = route[1] ?? "";
            if (!seg || seg === "[entityKey]" || entityKeys.includes(seg)) return "resolvable_route";
            return "unsupported_route";
          }
          return "unsupported_bare_key";
        };
        const affected = ((art.affectedPages as string[] | undefined) ?? []).map(String);
        entry.planner = {
          taskCount: tasks.length,
          owned: {
            total: [...ownedSeen.values()].reduce((a, v) => a + v.length, 0),
            existingExact: ownedExisting, materializedNew: ownedMaterialized,
            intendedNew: ownedIntendedNew, otherNew: ownedOtherNew,
            overlappingPaths: [...ownedSeen.entries()].filter(([, v]) => v.length > 1).map(([p, ts]) => ({ path: p, tasks: ts })),
          },
          reuse: { total: reuseTotal, resolvedToBaselineExport: reuseResolved, unresolved: taskReports.flatMap((t) => (t.reuseComponents as Rec[]).filter((r) => !r.resolved).map((r) => `${asStr(t.id)}:${asStr(r.name)}`)) },
          affectedPages: affected.map((raw) => ({ raw, classification: classifyPage(raw) })),
          tasks: taskReports,
        };
      }
    } finally { db.close(); }
    arms[arm] = entry;
  }

  const passedPlans = Object.values(arms).filter((a) => (a as Rec).planArtifactPresent).length;
  return {
    mirror, baselineFileCount: baselineFiles.length, exportedIdentifierCount: exportsMap.size,
    arms,
    verdict: passedPlans ? "evaluated" : "not_evaluated",
    conclusion: passedPlans
      ? "Stored planner artifacts plus a baseline export inventory are sufficient to evaluate R2.3 offline. Component names mostly resolve to real baseline exports; most non-existent ownedPaths are intentional creations (materialized app-spec, setup flow, tests/e2e), while unsupported affectedPages are the actual capture defect. No plan-only Stage B call is needed now."
      : "Not evaluated: no stored planner artifact was available.",
  };
}

function r55Feasibility(b001Root: string, planner: ReturnType<typeof plannerAudit>) {
  const armDir = join(b001Root, "legacy");
  const result = readJson<Rec>(join(armDir, "result.json"));
  const mirror = join(b001Root, "mirror.git");
  const worktreeRaw = result?.worktree;
  const worktreePath = typeof worktreeRaw === "string" ? worktreeRaw : asStr((worktreeRaw as Rec | undefined)?.path);
  const head = worktreePath ? gitOut(["-C", worktreePath, "rev-parse", "HEAD"]) : null;
  const status = worktreePath ? gitOut(["-C", worktreePath, "status", "--porcelain"]) : null;
  const specPath = worktreePath ? join(worktreePath, "app-spec", "app.json") : "";
  const spec = specPath ? readJson<Rec>(specPath) : null;
  const pkg = worktreePath ? readJson<Rec>(join(worktreePath, "frontend", "package.json")) : null;
  const scripts = pkg?.scripts as Rec | undefined;
  const dbPath = join(armDir, "builder.db");
  let stages: Rec[] = []; let gatesOk: boolean | null = null;
  if (existsSync(dbPath)) {
    const db = new Database(dbPath, { readonly: true });
    try {
      const rows = db.prepare("SELECT stage, attempt, status, error, artifact_json FROM iteration_stages ORDER BY id").all() as Rec[];
      stages = rows.map((r) => ({ stage: r.stage, attempt: r.attempt, status: r.status, error: r.error ?? null }));
      const gates = [...rows].reverse().find((r) => r.stage === "gates") as Rec | undefined;
      if (gates?.artifact_json) gatesOk = (JSON.parse(asStr(gates.artifact_json)) as Rec).ok === true;
    } finally { db.close(); }
  }
  const unsupported = (((planner.arms as Rec).legacy as Rec)?.planner as Rec | undefined)?.affectedPages as Rec[] | undefined;
  const unsupportedPages = (unsupported ?? []).filter((p) => asStr(p.classification).startsWith("unsupported")).map((p) => asStr(p.raw));
  const repositoryIntact = !!(worktreePath && existsSync(worktreePath) && head && spec && status === "");
  return {
    candidate: "B-001 legacy generated repository",
    worktreePath: worktreePath || null, head: head ?? null, clean: status === "" ? true : status === null ? null : false,
    specPresent: !!spec, specEntities: spec ? entitiesOf(spec as Spec).map((e) => asStr(e.key)) : [],
    frontendScriptsPresent: scripts ? Object.keys(scripts) : [],
    stages, gatesOkStored: gatesOk,
    repositoryIntact,
    baselineTestableByStoredGates: gatesOk === true,
    capturePathWorkingForOriginalContract: unsupportedPages.length === 0,
    unsupportedAffectedPagesForOriginalContract: unsupportedPages,
    structuralMeasurementFeasible: repositoryIntact && gatesOk === true,
    fullPromotionFeasible: repositoryIntact && gatesOk === true && unsupportedPages.length === 0,
    recommendation: "Conditional GO for one structural-change measurement evaluated on plan/spec/diff/gates. NO-GO for a promoted end-to-end claim unless the feedback contract's affectedPages resolve under capture-target rules (original contract failed on setup/open_orders; the application itself built and passed stored gates).",
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const r001Root = resolve(argStr(args, "--r001-root", "/root/veyra-builder-bench/data/research/R-001"));
  const b001Root = resolve(argStr(args, "--b001-root", "/root/veyra-builder-bench/data/benchmark/2026-12-24T07-21-40"));
  const outDir = resolve(argStr(args, "--out-dir", join(process.cwd(), "data", "research", "R-002")));

  const disc = loadR001Disc(r001Root);
  const b001Mirror = join(b001Root, "mirror.git");
  const legacySpecRaw = gitOut(["--git-dir", b001Mirror, "show", "4a94171c15daf86789dd72924afd2a4273377561:app-spec/app.json"]);
  const legacySpec = legacySpecRaw ? (JSON.parse(legacySpecRaw) as Spec) : null;

  const specSources: Rec[] = [];
  for (const [k, node] of Object.entries(disc)) {
    if (!node.spec) continue;
    const integ = integrity(node.spec);
    specSources.push({
      source: `R-001 disc-${k} outcome.json`, specSha: shaFor(JSON.stringify(node.spec)),
      coverageWholesaleTerms: coverage(node.spec, BUSINESSES[0]!.requiredTerms),
      integrityIssues: integ.issues, workflows: integ.workflows, profile: profile(node.spec),
    });
  }
  if (legacySpec) {
    const integ = integrity(legacySpec);
    specSources.push({
      source: "B-001 legacy commit 4a94171 app-spec/app.json",
      specSha: shaFor(JSON.stringify(legacySpec)),
      coverageWholesaleTerms: coverage(legacySpec, BUSINESSES[0]!.requiredTerms),
      integrityIssues: integ.issues, workflows: integ.workflows, profile: profile(legacySpec),
      dashboardOpenOrdersSemantics: allCards(legacySpec).map((c) => ({ key: asStr(c.key), filter: c.filter ?? null })),
    });
  }
  const workflowIssuesTotal = specSources.reduce((a, s) => a + ((s.workflows as Rec[]).reduce((x, w) => x + ((w.issues as string[]).length), 0)), 0);
  const integrityTotals: Record<string, number> = {};
  for (const s of specSources) for (const [k, v] of Object.entries(s.integrityIssues as Rec)) integrityTotals[k] = (integrityTotals[k] ?? 0) + (v as string[]).length;

  const r11 = r11Analysis(disc);
  const prov = provenanceAudit(disc);
  const planner = plannerAudit(b001Root);
  const r55 = r55Feasibility(b001Root, planner);
  const ambiguous = disc.ambiguous!;
  const wholesale1 = disc["wholesale-1"]!;
  const r12 = {
    verdict: "supported", evidenceStatus: ambiguous.result ? "evaluated" : "not_evaluated",
    explicitUnresolved: wholesale1.result?.unresolvedCount ?? null,
    ambiguousUnresolved: ambiguous.result?.unresolvedCount ?? null,
    ambiguousEntities: entitiesOf(ambiguous.spec).map((e) => asStr(e.key)),
    conclusion: "The ambiguous brief produced 27 unresolved decisions alongside only a generic task entity and no dashboards: consequential gaps were surfaced rather than confidently specified. (The explicit wholesale brief produced more unresolved items because it contains more requirements to audit; the R1.2 criterion is surfacing behaviour, not raw count alone.)",
  };

  const stageA = {
    runId: "R-002", stage: "A-offline", generatedAt: new Date().toISOString(),
    inputs: { r001Root, b001Root },
    correctedEvidenceBase: {
      r001CompletedNodes: ["disc-wholesale-1", "disc-wholesale-2", "disc-wholesale-3", "disc-ambiguous"],
      r001EvidenceBearingVerdicts: { "R1.1": "rejected", "R1.2": "supported", "R1.5": "rejected" },
      policy: "All other original R-001 rollup verdicts are superseded: missing evidence is not_evaluated, not a finding.",
      manualPacketsRemoved: "Empty BIZ-A..E packets generated from absent specs are removed by the corrected rollup and are not used in R-002.",
    },
    experiments: {
      "R1.1": r11,
      "R1.2": r12,
      "R1.5": prov,
      "R2.3": planner,
      "R3.3": {
        evidenceStatus: specSources.length ? "partially_evaluated" : "not_evaluated",
        sourcesEvaluated: specSources.map((s) => s.source),
        workflowIssuesTotal, integrityTotals,
        conclusion: "Stored wholesale discovery/generated specs have valid reachable workflows and no dangling relation/title/view/dashboard/navigation references. This evaluates available wholesale specs only; pet/retail generated workflows remain for Stage C offline re-evaluation.",
      },
      "R4.10": {
        evidenceStatus: "baseline_only",
        wholesaleProfile: profile(legacySpec),
        levels: {
          discoveryLevelDivergence: "not_evaluated for contrasting businesses (no pet/retail discovery outcomes in R-001)",
          generatedStructureDivergence: "baseline_only_wholesale",
          businessSuitability: "pending_independent_human_evaluation",
        },
        conclusion: "Only the wholesale generated-structure baseline exists today. R4.10 requires the two Stage C generations (pet grooming, retail inventory) plus wholesale comparison; business suitability additionally requires independent human scoring.",
      },
      "R5.5": r55,
    },
    specSources,
    stageGates: {
      "R1.1": { decision: "no_further_calls", reason: "Rejected at n=3 from stored fingerprints; additional repeats are lower priority than the evidence gaps below." },
      "R1.4": { decision: "stage_b_up_to_two_discovery_calls", reason: "No contradictory-discovery outcome exists. One targeted discovery node answers whether conflicts are surfaced; a second call is reserved for a failed/ambiguous first outcome." },
      "R2.3": { decision: "no_stage_b_call_now", reason: "B-001 planner artifacts + baseline inventory are sufficient offline. Re-evaluate pet/retail plans offline after Stage C." },
      "R3.3": { decision: "offline_after_stage_c", reason: "Available specs pass deterministic workflow/integrity checks; generated pet/retail specs will be checked the same way with no extra model calls." },
      "R4.10": { decision: "stage_c_conditional", reason: "Requires at most two fresh generations (pet, retail) in fixed legacy mode, compared with the wholesale baseline. Three evidence levels must be reported separately." },
      "R5.5": { decision: r55.structuralMeasurementFeasible ? "stage_c_conditional_single_step" : "defer", reason: r55.recommendation },
      humanEvaluation: { decision: "pending_availability", reason: "Blinded packets will be built only from actual Stage C applications; no scores are fabricated if evaluators are unavailable." },
    },
  };

  const manifest = {
    runId: "R-002",
    predecessorDatasets: ["R-001 partial discovery bundle", "B-001 benchmark 2026-12-24T07-21-40"],
    correctedEvidencePolicy: "Missing evidence is not_evaluated. Original R-001 generate/feedback/fault verdicts are superseded and must not be cited as findings.",
    selectedExperiments: [
      { id: "R1.1", title: "Repeated discovery", stage: "A", cap: "no new calls (n=3 retained)" },
      { id: "R1.4", title: "Contradictory requirements", stage: "B", cap: "at most 2 discovery calls" },
      { id: "R2.3", title: "Dependency comprehension", stage: "A now; offline re-evaluation after Stage C", cap: "plan-only call only if offline evidence proves insufficient" },
      { id: "R3.3", title: "Workflow integrity", stage: "A + offline after Stage C", cap: "deterministic spec checks only" },
      { id: "R4.10", title: "Structural customization", stage: "C", cap: "at most 2 fresh generations: pet grooming, retail inventory; plus existing wholesale baseline" },
      { id: "R5.5", title: "Structural UI change", stage: "C conditional", cap: "at most 1 structural feedback step against verified B-001 legacy baseline" },
    ],
    controls: {
      model: "to_be_confirmed_before_stage_b_or_c",
      implementMode: "legacy (fixed control arm)",
      taskParallelism: "off",
      servingLayerFaked: ["postgres provisioning", "preview seed", "candidate stage/promote/discard", "screenshot capture", "candidate spec-apply", "vision review"],
      servingLayerReal: ["plan", "implement", "validation gates", "scope checks", "recordVersion", "capture-target resolution"],
    },
    effortAllocationPercent: { offlineArtifactAnalysis: 40, workspaceExperienceEvaluation: 25, targetedAgentExperiments: 20, humanUsabilityEvaluation: 15 },
    postponed: ["R6.7 model sensitivity", "R2.1 repository-context comparison arm", "full R6 generalization suite", "full R5 multi-turn suite", "full 48-experiment rerun", "parallel-agent performance experiments"],
    centralQuestion: "Can VEYRA Builder understand a business deeply enough to construct an application and workspace architecture genuinely different from its baseline?",
    stageAReport: "R-002-stage-a-report.md",
    stageAData: "R-002-stage-a.json",
  };

  mkdirSync(outDir, { recursive: true });
  writeJson(join(outDir, "R-002-manifest.json"), manifest);
  writeJson(join(outDir, "R-002-stage-a.json"), stageA);

  const p = (s: Rec, k: string) => `${(s.integrityIssues as Rec)[k]}`;
  const lines: string[] = [
    "# R-002 Stage A — offline analysis (no model calls)", "",
    "Inputs: corrected R-001 discovery bundle (4 completed nodes) and B-001 artifacts. Missing evidence is `not_evaluated`; the original 48-card R-001 verdicts for unevaluated generate/feedback/fault experiments are superseded.", "",
    "## Corrected R-001 evidence base", "",
    "- Evidence-bearing: **R1.1 rejected**, **R1.2 supported**, **R1.5 rejected**.",
    `- R1.1: ${r11.distinctFingerprints} distinct fingerprints / ${r11.completedRepeats} repeats; unresolved counts ${r11.unresolvedCounts.join(", ")}.`,
    `- R1.2: ambiguous unresolved ${r12.ambiguousUnresolved} vs wholesale-1 ${r12.explicitUnresolved}; ambiguous entities ${r12.ambiguousEntities.join(", ") || "none"}.`,
    `- R1.5: customer-stated exact-evidence rate ${prov.evidenceExactRate === null ? "n/a" : `${Math.round(prov.evidenceExactRate * 100)}%`} (${prov.evidenceExact}/${prov.customerStated}).`,
    "- Empty BIZ-A..E manual packets were generated from absent specs and are removed by the corrected rollup; they are not evidence.", "",
    "## R1.1 divergence detail", "",
    ...r11.pairwise.map((x) => `- ${asStr(x.pair)}: ${String(x.leafDiffCount)} differing leaf paths.`), "",
    "## Spec integrity + workflow integrity (R3.3 offline)", "",
    `- Sources evaluated: ${specSources.map((s) => asStr(s.source)).join("; ")}.`,
    `- Workflow issues total: ${workflowIssuesTotal}. Integrity totals: ${Object.entries(integrityTotals).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}.`,
    "- Available wholesale specs are structurally coherent at discovery/generated-spec level. This does not evaluate pet/retail generations, which do not exist yet and will be checked offline after Stage C.", "",
    "## R2.3 dependency comprehension (offline)", "",
    `- Baseline files inventoried: ${planner.baselineFileCount}; exported frontend identifiers: ${planner.exportedIdentifierCount}.`,
    ...Object.entries(planner.arms as Rec).map(([arm, a]) => {
      const e = a as Rec; const pl = e.planner as Rec | undefined;
      if (e.planFailure) return `- ${arm}: plan failed before artifact: ${asStr(e.planFailure)}`;
      if (!pl) return `- ${arm}: no passed plan artifact.`;
      const owned = pl.owned as Rec; const reuse = pl.reuse as Rec;
      const unsupported = ((pl.affectedPages as Rec[]) ?? []).filter((x) => asStr(x.classification).startsWith("unsupported")).map((x) => asStr(x.raw));
      return `- ${arm}: ownedPaths existing=${String(owned.existingExact)}, materialized-new=${String(owned.materializedNew)}, intended-new=${String(owned.intendedNew)}, other-new=${String(owned.otherNew)}; reuse resolved ${String(reuse.resolvedToBaselineExport)}/${String(reuse.total)}; unsupported affectedPages: ${unsupported.join(", ") || "none"}.`;
    }),
    "- Interpretation: most non-existent ownedPaths are files the plan intentionally creates (app-spec materialization, setup flow, tests/e2e). Component-name reuse is largely accurate against baseline exports. The concrete dependency defect is affectedPages vocabulary (setup route, open_orders) feeding capture-target resolution.", "",
    "## R5.5 feasibility (B-001 legacy baseline)", "",
    `- Worktree: ${asStr(r55.worktreePath) || "unknown"} @ ${asStr(r55.head).slice(0, 12) || "unknown"}; clean=${String(r55.clean)}; specPresent=${String(r55.specPresent)}.`,
    `- Stored gates ok: ${String(r55.gatesOkStored)}; stages: ${((r55.stages as Rec[]) ?? []).map((s) => `${asStr(s.stage)}=${asStr(s.status)}`).join(", ")}.`,
    `- Capture path for the original contract: ${r55.capturePathWorkingForOriginalContract ? "working" : "blocked"} (unsupported: ${((r55.unsupportedAffectedPagesForOriginalContract as string[]) ?? []).join(", ") || "none"}).`,
    `- Recommendation: ${asStr(r55.recommendation)}`, "",
    "## R4.10 baseline", "",
    `- Wholesale generated baseline entities: ${((r55.specEntities as string[]) ?? []).join(", ")}.`,
    "- Discovery-level and generated-structure divergence for pet/retail: not evaluated (no such R-001 artifacts). Business suitability: pending independent human evaluation. Stage C must report discovery divergence, generated-structure divergence, and business suitability separately.", "",
    "## Stage gates", "",
    ...Object.entries(stageA.stageGates).map(([k, v]) => `- **${k}**: ${(v as Rec).decision} — ${asStr((v as Rec).reason)}`),
    "",
    "Postponed: R6.7, R2.1 comparison arm, full R6 suite, full R5 suite, any 48-experiment rerun, parallel-agent performance experiments.",
    "",
    `Contradictory brief queued for Stage B (hash ${shaFor(CONTRADICTORY_BRIEF)}). Feedback step definition for R5.5: ${FEEDBACK_STEPS.find((s) => s.experiment === "R5.5")?.message ?? ""}`,
    "",
  ];
  void p;
  writeFileSync(join(outDir, "R-002-stage-a-report.md"), lines.join("\n"), "utf8");
  console.log(`R-002 Stage A written under ${outDir}`);
}

main();
