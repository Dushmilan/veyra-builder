#!/usr/bin/env tsx
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  BASELINE_CAPABILITY_CATALOGUE,
  UI_COMPOSITION_REGISTRY,
  applyCatalogueVerification,
  diffCatalogues,
  validateBaselineCatalogue,
  validateCompositionRegistry,
  verifyCatalogueAgainstTree,
  type BaselineCapabilityCatalogue,
} from "../lib/domain-architecture/catalogue";
import {
  validateDomainModel,
  type DomainModel,
} from "../lib/domain-architecture/domain-model";
import {
  validateCapabilityMapping,
  type CapabilityMapping,
} from "../lib/domain-architecture/capability-mapping";
import {
  validateUiSpec,
  type UiSpec,
} from "../lib/domain-architecture/ui-spec";
import { compileDomainApplication } from "../lib/domain-architecture/compiler";
import {
  deriveTraceability,
  validateTraceabilityGraph,
} from "../lib/domain-architecture/traceability";
import {
  DOMAIN_ARTIFACT_PATHS,
  buildDomainArchitectureFiles,
  validateDomainArchitectureBundle,
  type DomainArchitectureBundle,
} from "../lib/domain-architecture/bundle";
import {
  evaluateDomainArchitecture,
  type DomainReference,
  type ReuseJudgment,
  type WorkflowEvidence,
} from "../lib/domain-architecture/evaluation";
import { planIncrementalRegeneration } from "../lib/domain-architecture/incremental";
import {
  DOMAIN_ARCHITECTURE_FIXTURES,
  getDomainArchitectureFixture,
} from "../lib/domain-architecture/fixtures";

function parseArgs(argv: string[]): { command: string; flags: Map<string, string | boolean> } {
  const [command = "catalogue", ...rest] = argv;
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { command, flags };
}

function stringFlag(flags: Map<string, string | boolean>, key: string): string {
  const value = flags.get(key);
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`missing required --${key}`);
  }
  return value.trim();
}

function optionalFlag(flags: Map<string, string | boolean>, key: string): string | null {
  const value = flags.get(key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as unknown;
}

function print(value: unknown, outPath?: string | null): void {
  if (outPath) {
    writeFileSync(outPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    process.stdout.write(`wrote ${outPath}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function loadBundle(flags: Map<string, string | boolean>): DomainArchitectureBundle {
  const fixtureId = optionalFlag(flags, "fixture");
  if (fixtureId) {
    const fixture = getDomainArchitectureFixture(fixtureId);
    return {
      domain: fixture.domain,
      capabilityMapping: fixture.capabilityMapping,
      uiSpec: fixture.uiSpec,
    };
  }
  const file = optionalFlag(flags, "bundle");
  if (!file) throw new Error("provide --bundle <file> or --fixture <id>");
  const parsed = readJson(file);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("bundle file must be a JSON object {domain, capabilityMapping, uiSpec}");
  }
  const record = parsed as Record<string, unknown>;
  return {
    domain: (record.domain ?? record) as DomainModel,
    capabilityMapping: (record.capabilityMapping ?? record) as CapabilityMapping,
    uiSpec: (record.uiSpec ?? record) as UiSpec,
  };
}

function loadDomain(flags: Map<string, string | boolean>): DomainModel {
  const fixtureId = optionalFlag(flags, "fixture");
  if (fixtureId) return getDomainArchitectureFixture(fixtureId).domain;
  const file = stringFlag(flags, "domain");
  const raw = readJson(file);
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && "domain" in raw) {
    return (raw as { domain: DomainModel }).domain;
  }
  return raw as DomainModel;
}

function readGitTree(repo: string, sha: string): string[] {
  const out = execFileSync("git", ["-C", repo, "ls-tree", "-r", "--name-only", sha], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const out = optionalFlag(flags, "out");
  const catalogue = BASELINE_CAPABILITY_CATALOGUE;
  switch (command) {
    case "fixtures": {
      print({
        fixtures: DOMAIN_ARCHITECTURE_FIXTURES.map((f) => ({
          id: f.id,
          business: f.domain.business.name,
          domain: f.domain.business.domain,
          capabilities: f.domain.capabilities.length,
          entities: f.domain.entities.length,
          workflows: f.domain.workflows.length,
          pages: f.uiSpec.pages.length,
        })),
      });
      return;
    }
    case "catalogue": {
      const validated = validateBaselineCatalogue(catalogue);
      const registry = validateCompositionRegistry(UI_COMPOSITION_REGISTRY);
      print({
        ok: validated.ok && registry.ok,
        catalogue: {
          schema: catalogue.schema,
          catalogueVersion: catalogue.catalogueVersion,
          baselineSha: catalogue.baselineSha,
          baselineRef: catalogue.baselineRef,
          capabilityCount: catalogue.capabilities.length,
          protectedCapabilities: catalogue.capabilities
            .filter((c) => c.protected)
            .map((c) => c.id),
        },
        registry: {
          schema: UI_COMPOSITION_REGISTRY.schema,
          registryVersion: UI_COMPOSITION_REGISTRY.registryVersion,
          pageArchetypes: UI_COMPOSITION_REGISTRY.pageArchetypes.map((a) => a.id),
          components: UI_COMPOSITION_REGISTRY.components.map((c) => ({
            id: c.id,
            renderer: c.renderer,
          })),
        },
        artifacts: DOMAIN_ARTIFACT_PATHS,
      });
      if (!validated.ok || !registry.ok) process.exitCode = 1;
      return;
    }
    case "verify-catalogue": {
      const repo = stringFlag(flags, "baseline-repo");
      const sha = optionalFlag(flags, "sha") ?? catalogue.baselineSha;
      const paths = readGitTree(repo, sha);
      const verification = verifyCatalogueAgainstTree(catalogue, { sha, paths });
      const verifiedCatalogue: BaselineCapabilityCatalogue = applyCatalogueVerification(
        catalogue,
        verification
      );
      const previousFile = optionalFlag(flags, "previous");
      const diff = previousFile
        ? diffCatalogues(loadCatalogueFile(previousFile), catalogue)
        : null;
      print(
        {
          verification,
          verifiedCatalogue,
          ...(diff ? { diff } : {}),
        },
        out
      );
      if (!verification.ok) process.exitCode = 1;
      return;
    }
    case "validate-domain": {
      const domain = validateDomainModel(loadDomain(flags));
      print(domain, out);
      if (!domain.ok) process.exitCode = 1;
      return;
    }
    case "validate-mapping": {
      const domain = loadDomain(flags);
      const domainCheck = validateDomainModel(domain);
      const mappingFile = stringFlag(flags, "mapping");
      const raw = readJson(mappingFile);
      const mapping = raw !== null && typeof raw === "object" && !Array.isArray(raw) && "capabilityMapping" in raw
        ? (raw as { capabilityMapping: unknown }).capabilityMapping
        : raw;
      const result = domainCheck.domain
        ? validateCapabilityMapping(mapping, { domain: domainCheck.domain, catalogue })
        : { ok: false, issues: domainCheck.issues, mapping: null };
      print(result, out);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "validate-ui": {
      const domain = loadDomain(flags);
      const domainCheck = validateDomainModel(domain);
      const uiFile = stringFlag(flags, "ui");
      const raw = readJson(uiFile);
      const ui = raw !== null && typeof raw === "object" && !Array.isArray(raw) && "uiSpec" in raw
        ? (raw as { uiSpec: unknown }).uiSpec
        : raw;
      const result = domainCheck.domain
        ? validateUiSpec(ui, {
            domain: domainCheck.domain,
            registry: UI_COMPOSITION_REGISTRY,
            catalogue,
          })
        : { ok: false, issues: domainCheck.issues, uiSpec: null };
      print(result, out);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "validate-bundle": {
      const bundle = loadBundle(flags);
      const result = validateDomainArchitectureBundle(bundle, {
        catalogue,
        registry: UI_COMPOSITION_REGISTRY,
      });
      print(
        {
          ok: result.ok,
          issues: result.issues,
          compilation: result.compilation
            ? {
                ok: result.compilation.ok,
                issues: result.compilation.issues,
                assignments: result.compilation.assignments,
                unassignedRequirements: result.compilation.unassignedRequirements,
                customFrontendCount: result.compilation.customFrontend.length,
                platformExtensionCount: result.compilation.platformExtensions.length,
                unresolvedCount: result.compilation.unresolved.length,
              }
            : null,
        },
        out
      );
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "compile": {
      const bundle = loadBundle(flags);
      const result = compileDomainApplication({
        domain: bundle.domain,
        capabilityMapping: bundle.capabilityMapping,
        uiSpec: bundle.uiSpec,
        catalogue,
        registry: UI_COMPOSITION_REGISTRY,
      });
      print(result, out);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "trace": {
      const bundle = loadBundle(flags);
      const validation = validateDomainArchitectureBundle(bundle, {
        catalogue,
        registry: UI_COMPOSITION_REGISTRY,
      });
      if (!validation.ok || !validation.bundle || !validation.compilation) {
        print({ ok: false, issues: validation.issues }, out);
        process.exitCode = 1;
        return;
      }
      const graph = deriveTraceability({
        domain: validation.bundle.domain,
        capabilityMapping: validation.bundle.capabilityMapping,
        uiSpec: validation.bundle.uiSpec,
        compilation: validation.compilation,
        catalogue,
      });
      const graphCheck = validateTraceabilityGraph(graph);
      print(
        {
          ok: graphCheck.ok,
          issues: graphCheck.issues,
          nodes: graph.nodes.length,
          edges: graph.edges.length,
          graph,
        },
        out
      );
      if (!graphCheck.ok) process.exitCode = 1;
      return;
    }
    case "materialize": {
      const bundle = loadBundle(flags);
      const built = buildDomainArchitectureFiles(bundle, {
        catalogue,
        registry: UI_COMPOSITION_REGISTRY,
        sourceRevision: optionalFlag(flags, "revision") ?? undefined,
      });
      print(
        {
          ok: built.ok,
          issues: built.issues,
          files: built.files,
          compilation: built.compilation
            ? {
                ok: built.compilation.ok,
                appSpec: built.compilation.appSpec,
                customFrontend: built.compilation.customFrontend,
                platformExtensions: built.compilation.platformExtensions,
                unresolved: built.compilation.unresolved,
                assignments: built.compilation.assignments,
              }
            : null,
          traceability: built.traceability
            ? { nodes: built.traceability.nodes.length, edges: built.traceability.edges.length }
            : null,
        },
        out
      );
      if (!built.ok) process.exitCode = 1;
      return;
    }
    case "evaluate": {
      const bundle = loadBundle(flags);
      const referenceFile = optionalFlag(flags, "reference");
      const evidenceFile = optionalFlag(flags, "evidence");
      const reuseFile = optionalFlag(flags, "reuse");
      const evidence = evidenceFile
        ? (readJson(evidenceFile) as {
            workflowEvidence?: WorkflowEvidence[];
            reuseJudgments?: ReuseJudgment[];
            uiBehaviorEvidence?: Record<string, { passed: boolean; evidence: string[] }>;
            backlogEvidence?: { passed: boolean; evidence: string[] };
            referenceDomain?: DomainReference;
          })
        : {};
      const reference =
        (referenceFile ? (readJson(referenceFile) as DomainReference) : null) ??
        evidence.referenceDomain;
      const report = evaluateDomainArchitecture({
        domain: bundle.domain,
        capabilityMapping: bundle.capabilityMapping,
        uiSpec: bundle.uiSpec,
        catalogue,
        registry: UI_COMPOSITION_REGISTRY,
        ...(reference ? { referenceDomain: reference } : {}),
        ...(evidence.workflowEvidence ? { workflowEvidence: evidence.workflowEvidence } : {}),
        ...(evidence.uiBehaviorEvidence
          ? {
              uiBehaviorEvidence:
                evidence.uiBehaviorEvidence as Parameters<
                  typeof evaluateDomainArchitecture
                >[0]["uiBehaviorEvidence"],
            }
          : {}),
        ...(evidence.backlogEvidence ? { backlogEvidence: evidence.backlogEvidence } : {}),
        ...(evidence.reuseJudgments || reuseFile
          ? {
              reuseJudgments: reuseFile
                ? (readJson(reuseFile) as ReuseJudgment[])
                : evidence.reuseJudgments,
            }
          : {}),
      });
      print(report, out);
      if (!report.ok) process.exitCode = 1;
      return;
    }
    case "impact": {
      const beforeFile = stringFlag(flags, "before");
      const afterFile = stringFlag(flags, "after");
      const beforeRaw = readJson(beforeFile) as DomainArchitectureBundle;
      const afterRaw = readJson(afterFile) as DomainArchitectureBundle;
      const result = planIncrementalRegeneration({
        previous: beforeRaw,
        next: afterRaw,
        catalogue,
        registry: UI_COMPOSITION_REGISTRY,
      });
      print(result, out);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    default:
      throw new Error(
        "unknown command " +
          JSON.stringify(command) +
          "; expected fixtures|catalogue|verify-catalogue|validate-domain|validate-mapping|validate-ui|validate-bundle|compile|trace|materialize|evaluate|impact"
      );
  }
}

function loadCatalogueFile(path: string): BaselineCapabilityCatalogue {
  return readJson(path) as BaselineCapabilityCatalogue;
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
