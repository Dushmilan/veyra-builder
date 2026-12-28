import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  validateAppSpec,
  type AppConfig,
  type AppSpec,
  type AppTheme,
} from "./app-spec";
import { prepareSeedRowsForSpec } from "./app-apply";
import {
  ARCHITECTURE_DECISIONS_PATH,
  stableArchitectureJson,
  validateArchitectureDecisions,
} from "./architecture-policy";
import {
  DOMAIN_ARTIFACT_PATHS_ALL,
  buildDomainArchitectureFiles,
} from "./domain-architecture/bundle";
import type { BriefRevision } from "./customization-brief";
import type { TaskContract } from "./contracts";

/**
 * Deterministic App Spec + seed materialization at the control-plane boundary.
 *
 * On initial generation the brief already fixes the validated blueprint spec
 * and its canonical seed rows. Writing those files before the implementer
 * spawns removes a whole class of model-authored drift (wrong ids, stale or
 * hand-written seed rows, spec/seed mismatch). The model still owns frontend
 * integration and is instructed to preserve/commit the canonical files.
 *
 * Safety: only operates on a linked git worktree during `generate`; never
 * overwrites a differing existing file (returns a conflict for operator/gate
 * handling), and prepares all derived rows before writing anything so a
 * failed derivation leaves the worktree untouched.
 */

export type MaterializeFileStatus = "written" | "unchanged" | "skipped" | "conflict";

export interface MaterializeAppSpecInput {
  worktree: string;
  slug: string;
  kind: "generate" | "iteration";
  brief: BriefRevision | null;
  contract?: TaskContract | null;
  organizationId: string;
  /** Pipeline-owned source revision recorded in domain architecture sidecar seals. */
  sourceRevision?: string;
  /**
   * Domain-driven correction retries: restore pipeline-owned canonical files
   * (compiled App Spec, seed, domain sidecars, architecture decisions) when a
   * prior attempt's committed tree drifted from the contract. Non-domain
   * materialization always fails closed on differing existing files.
   */
  restoreCanonical?: boolean;
}

export interface DomainPresentationOptions {
  appConfig?: Partial<AppConfig>;
  theme?: AppTheme;
}

/**
 * Brief blueprint presentation (app config + theme) compiled into the
 * canonical App Spec for domain-driven contracts. Explicit overrides win over
 * the brief so callers can pass derived values when no brief is available.
 */
export function domainPresentationOptions(
  brief: BriefRevision | null | undefined,
  override: DomainPresentationOptions = {}
): DomainPresentationOptions {
  const app = brief?.blueprint?.spec?.app;
  const appConfig: Partial<AppConfig> | undefined =
    override.appConfig ??
    (app
      ? {
          name: app.name,
          tagline: app.tagline,
          timezone: app.timezone,
          currency: app.currency,
        }
      : undefined);
  const theme = override.theme ?? app?.theme;
  return {
    ...(appConfig ? { appConfig } : {}),
    ...(theme ? { theme } : {}),
  };
}

export interface MaterializeAppSpecResult {
  ok: boolean;
  status: "materialized" | "unchanged" | "partial" | "conflict" | "skipped" | "failed";
  reason?: string;
  error?: string;
  specStatus: MaterializeFileStatus;
  seedStatus: MaterializeFileStatus;
  architectureStatus: MaterializeFileStatus;
  domainStatus?: MaterializeFileStatus;
  files: string[];
  conflicts: string[];
  specHash?: string;
  seedRowCount?: number;
}

const SPEC_PATH = "app-spec/app.json";
const SEED_PATH = "app-spec/seed.json";

function sameArchitectureFile(existingRaw: string, expected: unknown): boolean {
  try {
    return stableArchitectureJson(JSON.parse(existingRaw)) === stableArchitectureJson(expected);
  } catch {
    return false;
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

function sameParsedSpec(existingRaw: string, expected: AppSpec): boolean {
  try {
    const validated = validateAppSpec(JSON.parse(existingRaw));
    return validated.ok && stableJson(validated.spec) === stableJson(expected);
  } catch {
    return false;
  }
}

function sameSeedFile(
  existingRaw: string,
  expected: Array<{ entity: string; id: string; data: Record<string, unknown> }>
): boolean {
  try {
    const parsed = JSON.parse(existingRaw) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== expected.length) return false;
    const actualMap = new Map<string, Record<string, unknown>>();
    for (const row of parsed) {
      if (!row || typeof row !== "object" || Array.isArray(row)) return false;
      const r = row as { entity?: unknown; id?: unknown; data?: unknown };
      if (typeof r.entity !== "string" || typeof r.id !== "string") return false;
      if (!r.data || typeof r.data !== "object" || Array.isArray(r.data)) return false;
      const key = `${r.entity}\u0000${r.id}`;
      if (actualMap.has(key)) return false;
      actualMap.set(key, r.data as Record<string, unknown>);
    }
    for (const row of expected) {
      const actual = actualMap.get(`${row.entity}\u0000${row.id}`);
      if (!actual) return false;
      if (stableJson(actual) !== stableJson(row.data)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const emptyResult = (
  status: MaterializeAppSpecResult["status"],
  reason?: string,
  extra: Partial<MaterializeAppSpecResult> = {}
): MaterializeAppSpecResult => ({
  ok: status !== "failed" && status !== "conflict",
  status,
  ...(reason ? { reason } : {}),
  specStatus: "skipped",
  seedStatus: "skipped",
  architectureStatus: "skipped",
  files: [],
  conflicts: [],
  ...extra,
});

export function materializeAppSpecInWorktree(
  input: MaterializeAppSpecInput
): MaterializeAppSpecResult {
  if (input.kind !== "generate") {
    return emptyResult(
      "skipped",
      "iteration spec reconciliation remains model-owned; canonical generation materialization applies to generate runs"
    );
  }
  const brief = input.brief;
  if (!brief || !brief.blueprint || !brief.blueprint.spec) {
    return emptyResult("skipped", "no brief blueprint spec available to materialize");
  }
  if (!existsSync(input.worktree) || !existsSync(join(input.worktree, ".git"))) {
    return emptyResult("skipped", "worktree absent or not a linked git checkout");
  }

  let domainFiles: Record<string, string> = {};
  let domainParsed: Record<string, unknown> = {};
  let compiledDomainSpec: AppSpec | null = null;
  const restoreCanonical =
    input.restoreCanonical === true && input.contract?.domainArchitecture !== undefined;
  if (input.contract?.domainArchitecture !== undefined) {
    const built = buildDomainArchitectureFiles(input.contract.domainArchitecture, {
      sourceRevision: input.sourceRevision,
      ...domainPresentationOptions(brief),
    });
    if (!built.ok || !built.compilation?.appSpec) {
      return emptyResult("failed", "invalid domain architecture for materialization", {
        error: built.issues.map((issue) => issue.message).join("; ") ||
          "compiled domain App Spec unavailable",
      });
    }
    domainFiles = built.files;
    domainParsed = built.parsedFiles;
    compiledDomainSpec = built.compilation.appSpec;
  }
  const specInput = compiledDomainSpec ?? input.contract?.appSpec ?? brief.blueprint.spec;
  const validated = validateAppSpec(specInput);
  if (!validated.ok) {
    return emptyResult("failed", "invalid App Spec for materialization", {
      error: validated.errors
        .slice(0, 10)
        .map((e) => `${e.path || "$"}: ${e.message}`)
        .join("; "),
    });
  }
  const spec = validated.spec;

  let prepared: Array<{ entity: string; key: string; id: string; data: Record<string, unknown> }>;
  try {
    prepared = prepareSeedRowsForSpec({
      spec,
      seedRows: Array.isArray(brief.seedRows) ? brief.seedRows : [],
      namespace: input.slug,
      organizationId: input.organizationId,
      project: true,
      errorPrefix: `app-spec materialization failed for ${input.slug}`,
    });
  } catch (err) {
    return emptyResult("failed", "canonical seed derivation failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const canonicalSeed = prepared.map((row) => ({
    entity: row.entity,
    id: row.id,
    data: row.data,
  }));
  let architectureJson: string | null = null;
  let architectureArtifact: unknown = null;
  if (input.contract?.architectureDecisions !== undefined) {
    const inspected = validateArchitectureDecisions(input.contract.architectureDecisions);
    if (!inspected.ok || !inspected.artifact) {
      return emptyResult("failed", "invalid architecture decisions for materialization", {
        error: inspected.issues.map((issue) => issue.message).join("; "),
      });
    }
    architectureArtifact = inspected.artifact;
    architectureJson = `${JSON.stringify(inspected.artifact, null, 2)}\n`;
  }
  const specJson = `${JSON.stringify(spec, null, 2)}\n`;
  const seedJson = `${JSON.stringify(canonicalSeed, null, 2)}\n`;

  const specPath = join(input.worktree, SPEC_PATH);
  const seedPath = join(input.worktree, SEED_PATH);
  const architecturePath = join(input.worktree, ARCHITECTURE_DECISIONS_PATH);
  const files: string[] = [];
  const conflicts: string[] = [];
  let specStatus: MaterializeFileStatus = "skipped";
  let seedStatus: MaterializeFileStatus = "skipped";
  let architectureStatus: MaterializeFileStatus = "skipped";
  let domainStatus: MaterializeFileStatus = "skipped";

  try {
    mkdirSync(join(input.worktree, "app-spec"), { recursive: true });
    if (existsSync(specPath)) {
      const existing = readFileSync(specPath, "utf8");
      if (sameParsedSpec(existing, spec)) {
        specStatus = "unchanged";
      } else if (restoreCanonical) {
        writeFileSync(specPath, specJson, "utf8");
        specStatus = "written";
        files.push(SPEC_PATH);
      } else {
        specStatus = "conflict";
        conflicts.push(SPEC_PATH);
      }
    } else {
      writeFileSync(specPath, specJson, "utf8");
      specStatus = "written";
      files.push(SPEC_PATH);
    }

    if (existsSync(seedPath)) {
      const existing = readFileSync(seedPath, "utf8");
      if (sameSeedFile(existing, canonicalSeed)) {
        seedStatus = "unchanged";
      } else if (restoreCanonical) {
        writeFileSync(seedPath, seedJson, "utf8");
        seedStatus = "written";
        files.push(SEED_PATH);
      } else {
        seedStatus = "conflict";
        conflicts.push(SEED_PATH);
      }
    } else {
      writeFileSync(seedPath, seedJson, "utf8");
      seedStatus = "written";
      files.push(SEED_PATH);
    }

    if (architectureJson !== null) {
      if (existsSync(architecturePath)) {
        const existing = readFileSync(architecturePath, "utf8");
        if (sameArchitectureFile(existing, architectureArtifact)) {
          architectureStatus = "unchanged";
        } else if (restoreCanonical) {
          writeFileSync(architecturePath, architectureJson, "utf8");
          architectureStatus = "written";
          files.push(ARCHITECTURE_DECISIONS_PATH);
        } else {
          architectureStatus = "conflict";
          conflicts.push(ARCHITECTURE_DECISIONS_PATH);
        }
      } else {
        writeFileSync(architecturePath, architectureJson, "utf8");
        architectureStatus = "written";
        files.push(ARCHITECTURE_DECISIONS_PATH);
      }
    }

    if (Object.keys(domainFiles).length > 0) {
      let anyWritten = false;
      let anyUnchanged = false;
      let anyConflict = false;
      for (const path of DOMAIN_ARTIFACT_PATHS_ALL) {
        const expectedJson = domainFiles[path];
        if (expectedJson === undefined) continue;
        const abs = join(input.worktree, path);
        const expectedParsed = domainParsed[path];
        if (existsSync(abs)) {
          const existing = readFileSync(abs, "utf8");
          let same = false;
          try {
            same = stableJson(JSON.parse(existing)) === stableJson(expectedParsed);
          } catch {
            same = false;
          }
          if (same) {
            anyUnchanged = true;
          } else if (restoreCanonical) {
            writeFileSync(abs, expectedJson, "utf8");
            anyWritten = true;
            files.push(path);
          } else {
            anyConflict = true;
            conflicts.push(path);
          }
        } else {
          writeFileSync(abs, expectedJson, "utf8");
          anyWritten = true;
          files.push(path);
        }
      }
      domainStatus = anyConflict ? "conflict" : anyWritten ? "written" : anyUnchanged ? "unchanged" : "skipped";
    }
  } catch (err) {
    return {
      ok: false,
      status: "failed",
      reason: "failed to write canonical app-spec files",
      error: err instanceof Error ? err.message : String(err),
      specStatus,
      seedStatus,
      architectureStatus,
      ...(domainStatus !== "skipped" ? { domainStatus } : {}),
      files,
      conflicts,
    };
  }

  const result: MaterializeAppSpecResult = {
    ok: conflicts.length === 0,
    status:
      conflicts.length > 0
        ? "conflict"
        : files.length > 0
          ? "materialized"
          : "unchanged",
    ...(conflicts.length > 0
      ? { reason: `existing file(s) differ from canonical: ${conflicts.join(", ")}` }
      : {}),
    specStatus,
    seedStatus,
    architectureStatus,
    ...(domainStatus !== "skipped" ? { domainStatus } : {}),
    files,
    conflicts,
    specHash: `sha256:${createHash("sha256").update(specJson).digest("hex")}`,
    seedRowCount: canonicalSeed.length,
  };
  return result;
}

/**
 * Iteration ownership of the canonical architecture sidecar. App Spec and
 * seed files remain model-owned during feedback iterations, but the
 * architecture decision artifact is derived from the approved feedback
 * contract and written by the pipeline before the implementer starts.
 * Replaces the previous version's sidecar; an implementer edit is caught by
 * the gates-stage integrity check against the same contract.
 */
export function materializeArchitectureDecisionsInWorktree(input: {
  worktree: string;
  contract?: TaskContract | null;
}): MaterializeAppSpecResult {
  const decisions = input.contract?.architectureDecisions;
  if (decisions === undefined) {
    return emptyResult("skipped", "no architectureDecisions in iteration contract");
  }
  const inspected = validateArchitectureDecisions(decisions);
  if (!inspected.ok || !inspected.artifact) {
    return emptyResult("failed", "invalid architecture decisions for materialization", {
      error: inspected.issues.map((issue) => issue.message).join("; "),
    });
  }
  if (!existsSync(input.worktree) || !existsSync(join(input.worktree, ".git"))) {
    return emptyResult("skipped", "worktree absent or not a linked git checkout");
  }
  const json = `${JSON.stringify(inspected.artifact, null, 2)}\n`;
  const path = join(input.worktree, ARCHITECTURE_DECISIONS_PATH);
  try {
    if (existsSync(path) && readFileSync(path, "utf8") === json) {
      return {
        ...emptyResult("unchanged"),
        architectureStatus: "unchanged",
      };
    }
    mkdirSync(join(input.worktree, "app-spec"), { recursive: true });
    writeFileSync(path, json, "utf8");
    return {
      ...emptyResult("materialized"),
      architectureStatus: "written",
      files: [ARCHITECTURE_DECISIONS_PATH],
    };
  } catch (err) {
    return emptyResult("failed", "failed to write canonical architecture decisions", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Iteration ownership of the pipeline-materialized domain architecture
 * sidecars (`app-spec/domain.json`, `capability-mapping.json`, `ui-spec.json`,
 * derived `traceability.json`). The pipeline replaces stale previous-version
 * sidecars from the approved feedback contract; gates verify the committed
 * files against the same contract.
 */
export function materializeDomainArchitectureInWorktree(input: {
  worktree: string;
  contract?: TaskContract | null;
  sourceRevision?: string;
  brief?: BriefRevision | null;
  appConfig?: Partial<AppConfig>;
  theme?: AppTheme;
}): MaterializeAppSpecResult {
  const bundle = input.contract?.domainArchitecture;
  if (bundle === undefined) {
    return emptyResult("skipped", "no domainArchitecture in iteration contract");
  }
  const built = buildDomainArchitectureFiles(bundle, {
    sourceRevision: input.sourceRevision,
    ...domainPresentationOptions(input.brief, {
      ...(input.appConfig ? { appConfig: input.appConfig } : {}),
      ...(input.theme ? { theme: input.theme } : {}),
    }),
  });
  if (!built.ok || !built.compilation?.appSpec) {
    return emptyResult("failed", "invalid domain architecture for materialization", {
      error: built.issues.map((issue) => issue.message).join("; ") ||
        "compiled domain App Spec unavailable",
    });
  }
  if (!existsSync(input.worktree) || !existsSync(join(input.worktree, ".git"))) {
    return emptyResult("skipped", "worktree absent or not a linked git checkout");
  }
  const compiledSpec = built.compilation.appSpec;
  const files: string[] = [];
  let specStatus: MaterializeFileStatus = "unchanged";
  try {
    mkdirSync(join(input.worktree, "app-spec"), { recursive: true });
    const specPath = join(input.worktree, SPEC_PATH);
    let specSame = false;
    if (existsSync(specPath)) {
      try {
        specSame =
          stableJson(JSON.parse(readFileSync(specPath, "utf8"))) ===
          stableJson(compiledSpec);
      } catch {
        specSame = false;
      }
    }
    if (!specSame) {
      writeFileSync(specPath, `${JSON.stringify(compiledSpec, null, 2)}\n`, "utf8");
      files.push(SPEC_PATH);
      specStatus = "written";
    }
    for (const path of DOMAIN_ARTIFACT_PATHS_ALL) {
      const json = built.files[path];
      if (json === undefined) continue;
      const abs = join(input.worktree, path);
      if (existsSync(abs)) {
        const existing = readFileSync(abs, "utf8");
        let same = false;
        try {
          same = stableJson(JSON.parse(existing)) === stableJson(built.parsedFiles[path]);
        } catch {
          same = false;
        }
        if (same) continue;
      }
      writeFileSync(abs, json, "utf8");
      files.push(path);
    }
    if (files.length === 0) {
      return {
        ...emptyResult("unchanged"),
        specStatus: "unchanged",
        domainStatus: "unchanged",
      };
    }
    return {
      ...emptyResult("materialized"),
      specStatus,
      domainStatus: "written",
      files,
    };
  } catch (err) {
    return emptyResult("failed", "failed to write canonical domain architecture sidecars", {
      error: err instanceof Error ? err.message : String(err),
      specStatus,
    });
  }
}
