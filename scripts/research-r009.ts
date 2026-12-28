/**
 * R-009 evaluator helper: extract and summarise the specified-experience
 * artefacts of a domain-driven candidate (domain model, capability mapping,
 * UI spec, traceability, compiled App Spec). Evaluator-owned; read-only with
 * respect to the candidate worktree.
 *
 * Usage:
 *   tsx scripts/research-r009.ts specified --worktree <path> --out <file>
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  evaluateDomainArchitecture,
  type DomainReference,
} from "../lib/domain-architecture/evaluation";
import {
  validateDomainArchitectureBundle,
  type DomainArchitectureBundle,
} from "../lib/domain-architecture/bundle";
import type { UiSpec } from "../lib/domain-architecture/ui-spec";
import type { DomainModel } from "../lib/domain-architecture/domain-model";
import type { CapabilityMapping } from "../lib/domain-architecture/capability-mapping";

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[arg.slice(2)] = next;
      i += 1;
    } else {
      out[arg.slice(2)] = true;
    }
  }
  return out;
}

function sha256File(path: string): { sha256: string; bytes: number } | null {
  if (!existsSync(path)) return null;
  const buf = readFileSync(path);
  return {
    sha256: createHash("sha256").update(buf).digest("hex"),
    bytes: buf.length,
  };
}

function readJson(path: string): unknown | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as unknown;
}

function specified(args: Record<string, string | true>): void {
  const worktreeArg = args.worktree;
  const outArg = args.out;
  if (typeof worktreeArg !== "string" || typeof outArg !== "string") {
    throw new Error("specified requires --worktree <path> --out <file>");
  }
  const worktree = resolve(worktreeArg);
  const appSpecDir = join(worktree, "app-spec");
  const domainRaw = readJson(join(appSpecDir, "domain.json"));
  const mappingRaw = readJson(join(appSpecDir, "capability-mapping.json"));
  const uiRaw = readJson(join(appSpecDir, "ui-spec.json"));
  const traceRaw = readJson(join(appSpecDir, "traceability.json"));
  const compiledAppSpecRaw = readJson(join(appSpecDir, "app.json"));
  const architectureRaw = readJson(join(appSpecDir, "architecture.json"));

  if (!domainRaw || !mappingRaw || !uiRaw) {
    throw new Error(
      `candidate ${worktree} is missing one or more domain artifacts under ${appSpecDir}`
    );
  }
  const bundleInput = {
    domain: domainRaw,
    capabilityMapping: mappingRaw,
    uiSpec: uiRaw,
  } as DomainArchitectureBundle;
  const validation = validateDomainArchitectureBundle(bundleInput);
  const compilation = validation.compilation;
  const domain = domainRaw as DomainModel;
  const mapping = mappingRaw as CapabilityMapping;
  const uiSpec = uiRaw as UiSpec;

  const referencePath = resolve(
    __dirname,
    "..",
    "docs",
    "experiments",
    "R-009",
    "copper-kettle-reference-domain.json"
  );
  const reference = readJson(referencePath) as DomainReference | null;
  const evaluation = evaluateDomainArchitecture({
    domain,
    capabilityMapping: mapping,
    uiSpec,
    ...(reference ? { referenceDomain: reference } : {}),
    ...(compilation ? { compilation } : {}),
  });

  const summary = {
    schema: "veyra-r009-specified-evaluation-1",
    generatedAt: new Date().toISOString(),
    worktree,
    artifacts: {
      "app-spec/domain.json": sha256File(join(appSpecDir, "domain.json")),
      "app-spec/capability-mapping.json": sha256File(join(appSpecDir, "capability-mapping.json")),
      "app-spec/ui-spec.json": sha256File(join(appSpecDir, "ui-spec.json")),
      "app-spec/traceability.json": sha256File(join(appSpecDir, "traceability.json")),
      "app-spec/app.json": sha256File(join(appSpecDir, "app.json")),
      "app-spec/architecture.json": sha256File(join(appSpecDir, "architecture.json")),
    },
    structural: {
      ok: validation.ok,
      issueCount: validation.issues.length,
      issues: validation.issues.slice(0, 40),
      compilationOk: compilation?.ok ?? false,
      compilationIssues: compilation?.issues.slice(0, 40) ?? [],
    },
    domainSummary: {
      business: domain.business,
      requirements: domain.requirements.map((r) => ({
        id: r.id,
        statement: r.statement,
        priority: r.priority,
      })),
      contexts: domain.contexts.map((c) => ({ id: c.id, name: c.name })),
      capabilities: domain.capabilities.map((c) => ({
        id: c.id,
        name: c.name,
        priority: c.priority,
        provenance: c.provenance?.source,
      })),
      entities: domain.entities.map((e) => ({
        id: e.id,
        name: e.name,
        fields: e.fields.map((f) => f.key),
        relations: e.fields
          .filter((f) => f.type === "relation")
          .map((f) => `${f.key}->${f.relationTo ?? "?"}`),
        ownerContext: e.ownership?.ownerContext,
      })),
      workflows: domain.workflows.map((w) => ({
        id: w.id,
        name: w.name,
        entity: w.entity,
        initial: w.initial,
        states: w.states.map((s) => s.key),
        transitions: w.transitions.map((t) => `${t.from}->${t.to}`),
      })),
      roles: domain.roles.map((r) => ({
        id: r.id,
        name: r.name,
        platformRole: r.platformRole,
        capabilities: r.capabilities,
      })),
      rules: domain.rules.map((r) => ({
        id: r.id,
        name: r.name,
        invariant: r.invariant,
        entity: r.entity,
        provenance: r.provenance?.source,
      })),
      unresolvedDecisions: domain.unresolvedDecisions ?? [],
    },
    mappingSummary: mapping.mappings.map((m) => ({
      id: m.id,
      capabilityId: m.capabilityId,
      disposition: m.disposition,
      baselineCapabilities: m.baselineCapabilities,
      destination: m.destination,
      rationale: m.rationale,
      reuseLimitationsAcknowledged: m.reuseLimitationsAcknowledged ?? false,
      protectedApprovalRef: m.protectedApprovalRef,
      newCapability: m.newCapability,
    })),
    uiSpecSummary: {
      application: uiSpec.application,
      navigation: uiSpec.navigation,
      pages: uiSpec.pages.map((p) => ({
        id: p.id,
        purpose: p.purpose,
        archetype: p.archetype,
        entity: p.entity,
        expressibility: p.expressibility,
        roles: p.roles,
        capabilities: p.capabilities,
        sections: p.sections.map((s) => ({
          id: s.id,
          component: s.component,
          entity: s.entity,
          fields: s.fields,
          card: s.card,
        })),
        customComponents: p.customComponents,
        view: p.view,
      })),
      dashboards: uiSpec.dashboards.map((d) => ({
        id: d.id,
        name: d.name,
        purpose: d.purpose,
        expressibility: d.expressibility,
        sections: d.sections.map((s) => ({
          id: s.id,
          title: s.title,
          component: s.component,
          entity: s.entity,
          fields: s.fields,
          card: s.card,
        })),
      })),
      roleExperiences: uiSpec.roleExperiences,
      accessibility: uiSpec.accessibility,
    },
    compilationSummary: compilation
      ? {
          appSpec: compilation.appSpec
            ? {
                app: compilation.appSpec.app,
                entities: compilation.appSpec.entities.map((e) => ({
                  key: e.key,
                  name: e.name,
                  pluralName: e.pluralName,
                  fields: e.fields.map((f) => f.key),
                  views: e.views,
                  workflow: e.workflow ?? null,
                  permissions: e.permissions ?? null,
                })),
                dashboards: compilation.appSpec.dashboards,
                navigation: compilation.appSpec.navigation,
                rules: compilation.appSpec.rules ?? [],
              }
            : null,
          customFrontend: compilation.customFrontend,
          platformExtensions: compilation.platformExtensions,
          unresolved: compilation.unresolved,
          assignments: compilation.assignments,
          unassignedRequirements: compilation.unassignedRequirements,
          workflowDecisions: compilation.workflowDecisions,
          ruleDecisions: compilation.ruleDecisions,
          compiledPageIds: compilation.compiledPageIds,
          compiledDashboardIds: compilation.compiledDashboardIds,
        }
      : null,
    compiledAppSpecFile: compiledAppSpecRaw
      ? {
          present: true,
          theme: (compiledAppSpecRaw as { theme?: unknown }).theme ?? null,
        }
      : { present: false },
    traceabilityFile: traceRaw
      ? {
          present: true,
          nodes: (traceRaw as { nodes?: unknown[] }).nodes?.length ?? null,
          edges: (traceRaw as { edges?: unknown[] }).edges?.length ?? null,
        }
      : { present: false },
    architectureDecisionsFile: architectureRaw ? { present: true } : { present: false },
    evaluation,
  };
  writeFileSync(resolve(outArg), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify(
      {
        ok: validation.ok,
        compilationOk: compilation?.ok ?? false,
        pages: uiSpec.pages.length,
        dashboards: uiSpec.dashboards.length,
        customFrontend: compilation?.customFrontend.length ?? 0,
        evaluationOk: evaluation.ok,
        domainFidelity: evaluation.domainFidelity.status,
        traceability: evaluation.domainToUiTraceability.status,
        out: resolve(outArg),
      },
      null,
      2
    )
  );
}

const args = parseArgs(process.argv.slice(2));
const command = process.argv[2];
if (command === "specified") specified(args);
else {
  console.error("usage: tsx scripts/research-r009.ts specified --worktree <path> --out <file>");
  process.exitCode = 2;
}
