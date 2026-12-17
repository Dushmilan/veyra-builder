import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDir } from "../lib/git";
import type { NormalizedUsage } from "../lib/tokens";

/**
 * Controlled A/B experiment support for context deduplication (issue #7).
 *
 * Production prompt assembly MUST stay unchanged by default. The explicit
 * experiment flag selects one of two prompt-assembly arms:
 *
 *   BUILDER_CONTEXT_DEDUP_AB=baseline  -> record baseline arm, no prompt edit
 *   BUILDER_CONTEXT_DEDUP_AB=dedup     -> deduplicate exact duplicate context
 *
 * Unset/empty/off/invalid values keep the default baseline assembly and do
 * not write experiment measurements. An explicit PipelineDeps.contextDedup
 * override exists for deterministic tests/operator scripts.
 *
 * Deduplication is intentionally narrow and lossless:
 * - only exact duplicate JSON context payloads (canonical JSON equality) or
 *   exact duplicate instruction lines in the review criteria are removed;
 * - the retained copy stays in the same prompt;
 * - section markers/instructions remain, and the omitted copy is replaced by
 *   an explicit pointer naming the retained copy and its SHA-256;
 * - the authoritative TASK CONTRACT JSON is never rewritten.
 */

export const CONTEXT_DEDUP_EXPERIMENT = "context-dedup" as const;
export const CONTEXT_DEDUP_SCHEMA_VERSION = 1 as const;
export const CONTEXT_DEDUP_AB_ENV = "BUILDER_CONTEXT_DEDUP_AB";
export const CONTEXT_DEDUP_RESULTS_PATH_ENV = "BUILDER_CONTEXT_DEDUP_RESULTS_PATH";
export const CONTEXT_DEDUP_INPUT_RATE_ENV = "BUILDER_CONTEXT_DEDUP_INPUT_USD_PER_M";
export const CONTEXT_DEDUP_OUTPUT_RATE_ENV = "BUILDER_CONTEXT_DEDUP_OUTPUT_USD_PER_M";

export type ContextDedupVariant = "baseline" | "dedup";
export type ContextDedupOverride = ContextDedupVariant | "off";

export interface ContextDedupConfig {
  /** True only when an explicit experiment arm was selected. */
  enabled: boolean;
  /** Prompt assembly variant actually applied. */
  variant: ContextDedupVariant;
  /** Recorded arm label; null when the experiment is not active. */
  arm: ContextDedupVariant | null;
  source: "default" | "env" | "deps";
  envValue: string | null;
}

function disabledConfig(source: ContextDedupConfig["source"], envValue: string | null): ContextDedupConfig {
  return { enabled: false, variant: "baseline", arm: null, source, envValue };
}

function parseVariant(raw: string | undefined): ContextDedupVariant | "off" | "invalid" {
  if (raw === undefined) return "off";
  const value = String(raw).trim().toLowerCase();
  if (value === "" || value === "0" || value === "false" || value === "off" || value === "disabled") {
    return "off";
  }
  if (value === "baseline") return "baseline";
  if (value === "dedup" || value === "deduplicated") return "dedup";
  return "invalid";
}

/**
 * Resolve the experiment configuration. An explicit deps override wins over
 * the environment. Invalid env values never enable dedup (fail-safe baseline,
 * no recording).
 */
export function resolveContextDedupConfig(
  env: Partial<NodeJS.ProcessEnv> = process.env,
  override?: ContextDedupOverride
): ContextDedupConfig {
  const rawEnv = env[CONTEXT_DEDUP_AB_ENV];
  const envValue = rawEnv === undefined ? null : String(rawEnv);
  if (override !== undefined) {
    if (override === "baseline" || override === "dedup") {
      return { enabled: true, variant: override, arm: override, source: "deps", envValue };
    }
    if (override === "off") return disabledConfig("deps", envValue);
    return disabledConfig("deps", envValue);
  }
  if (rawEnv === undefined) return disabledConfig("default", null);
  const parsed = parseVariant(rawEnv);
  if (parsed === "baseline" || parsed === "dedup") {
    return { enabled: true, variant: parsed, arm: parsed, source: "env", envValue };
  }
  if (parsed === "off") return disabledConfig("env", envValue);
  return disabledConfig("env", envValue);
}

// ---------------------------------------------------------------------------
// Prompt deduplication
// ---------------------------------------------------------------------------

export interface PromptDuplicateRemoval {
  /** Where the duplicate copy was omitted from. */
  from: string;
  /** Where the retained copy lives in the same prompt. */
  retainedIn: string;
  /** SHA-256 of the canonical JSON payload or exact line that was deduped. */
  sha256: string;
  detail: string;
}

export interface PromptDedupMetadata {
  variant: ContextDedupVariant;
  applied: boolean;
  originalChars: number;
  finalChars: number;
  charsSaved: number;
  duplicatesRemoved: PromptDuplicateRemoval[];
}

export interface PromptAssemblyResult {
  prompt: string;
  metadata: PromptDedupMetadata;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

interface FencePayload {
  fenceStart: number;
  payloadStart: number;
  payloadEnd: number;
  fenceEnd: number;
  parsed: unknown;
  canonical: string;
  sha256: string;
}

interface ContextBlock {
  label: string;
  start: number;
  bodyStart: number;
  bodyEnd: number;
  end: number;
  body: string;
  fences: FencePayload[];
}

interface LineSpan {
  start: number;
  end: number; // excludes trailing newline
  next: number; // start of next line (includes newline)
  text: string;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function linesWithOffsets(text: string): LineSpan[] {
  const lines: LineSpan[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) {
      lines.push({ start, end: text.length, next: text.length, text: text.slice(start) });
      break;
    }
    const end = nl > start && text[nl - 1] === "\r" ? nl - 1 : nl;
    lines.push({ start, end, next: nl + 1, text: text.slice(start, end) });
    start = nl + 1;
  }
  return lines;
}

function parseContextBlocks(prompt: string): ContextBlock[] {
  const blocks: ContextBlock[] = [];
  const headerRe = /^=== (?!END )(.+?) ===\r?$/gm;
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(prompt)) !== null) {
    const label = match[1];
    const headerEnd = match.index + match[0].length;
    const bodyStart = headerEnd < prompt.length && prompt[headerEnd] === "\n" ? headerEnd + 1 : headerEnd;
    const baseLabel = label.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const baseFooterNeedle = `=== END ${baseLabel} ===`;
    const exactFooterNeedle = `=== END ${label} ===`;
    let footerNeedle = baseFooterNeedle;
    let footerAt = prompt.indexOf(baseFooterNeedle, bodyStart);
    if (footerAt === -1) {
      footerNeedle = exactFooterNeedle;
      footerAt = prompt.indexOf(exactFooterNeedle, bodyStart);
    }
    if (footerAt === -1) continue;
    let bodyEnd = footerAt;
    if (bodyEnd > bodyStart && prompt[bodyEnd - 1] === "\n") bodyEnd -= 1;
    if (bodyEnd > bodyStart && prompt[bodyEnd - 1] === "\r") bodyEnd -= 1;
    const body = prompt.slice(bodyStart, bodyEnd);
    const fences: FencePayload[] = [];
    const fenceRe = /```json\r?\n([\s\S]*?)\r?\n```/g;
    let fm: RegExpExecArray | null;
    while ((fm = fenceRe.exec(body)) !== null) {
      const raw = fm[1];
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.trim());
      } catch {
        continue;
      }
      const canonical = canonicalJson(parsed);
      const openLen = fm[0].startsWith("```json\r\n") ? 9 : 8;
      const absFenceStart = bodyStart + fm.index;
      fences.push({
        fenceStart: absFenceStart,
        payloadStart: absFenceStart + openLen,
        payloadEnd: absFenceStart + openLen + raw.length,
        fenceEnd: absFenceStart + fm[0].length,
        parsed,
        canonical,
        sha256: sha256(canonical),
      });
    }
    blocks.push({
      label,
      start: match.index,
      bodyStart,
      bodyEnd,
      end: footerAt + footerNeedle.length,
      body,
      fences,
    });
    headerRe.lastIndex = footerAt + footerNeedle.length;
  }
  return blocks;
}

function findContractAppSpec(prompt: string): { canonical: string; sha256: string } | null {
  const marker = /TASK CONTRACT[^\n]*:\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = marker.exec(prompt)) !== null) {
    let i = m.index + m[0].length;
    while (i < prompt.length && /\s/.test(prompt[i])) i += 1;
    if (prompt[i] !== "{") continue;
    const start = i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (; i < prompt.length; i += 1) {
      const ch = prompt[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) continue;
    try {
      const contract = JSON.parse(prompt.slice(start, end)) as unknown;
      if (isPlainObject(contract) && contract.appSpec !== undefined) {
        const canonical = canonicalJson(contract.appSpec);
        return { canonical, sha256: sha256(canonical) };
      }
    } catch {
      // Ignore malformed contract markers; never transform an unparseable contract.
    }
  }
  return null;
}

function fenceNote(retainedIn: string, hash: string, descriptor: string): string {
  return `[context deduplicated: ${descriptor} identical to ${retainedIn}; sha256: ${hash}; retained copy above/below is authoritative]`;
}

function applyEdits(prompt: string, edits: Edit[]): string {
  if (edits.length === 0) return prompt;
  const ordered = [...edits].sort((a, b) => b.start - a.start);
  let out = prompt;
  let lastStart = prompt.length + 1;
  for (const edit of ordered) {
    if (edit.end > lastStart) continue; // never apply overlapping edits
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    lastStart = edit.start;
  }
  return out;
}

const CONTEXT_LABELS = new Set([
  "BUSINESS PROFILE DATA",
  "CUSTOMIZATION BRIEF DATA",
  "CURRENT APP SPEC DATA",
  "PROJECT CONTEXT",
]);

function startsWithLabel(label: string, prefix: string): boolean {
  return label === prefix || label.startsWith(`${prefix} `);
}

/**
 * Apply prompt-level context deduplication for one arm.
 *
 * Baseline is a strict identity transform (byte-for-byte unchanged prompt).
 * Dedup removes only exact duplicate context payloads / duplicate review
 * instruction lines and records exactly what was omitted and where the
 * retained copy lives. If no duplicate is found, the prompt is unchanged.
 */
export function applyContextDedup(
  prompt: string,
  variant: ContextDedupVariant = "baseline"
): PromptAssemblyResult {
  const originalChars = prompt.length;
  const baseline = (): PromptAssemblyResult => ({
    prompt,
    metadata: {
      variant,
      applied: false,
      originalChars,
      finalChars: originalChars,
      charsSaved: 0,
      duplicatesRemoved: [],
    },
  });
  if (variant !== "dedup" || prompt.length === 0) return baseline();

  const removals: PromptDuplicateRemoval[] = [];
  const edits: Edit[] = [];
  const blocks = parseContextBlocks(prompt);
  const contextBlocks = blocks.filter((block) => {
    const base = block.label.replace(/\s*\([^)]*\)\s*$/, "").trim();
    return CONTEXT_LABELS.has(base);
  });
  const editedBlocks = new Set<ContextBlock>();

  const contractSpec = findContractAppSpec(prompt);

  // Pass 1: collapse earlier copies of TASK CONTRACT appSpec without ever
  // rewriting the contract itself.
  if (contractSpec) {
    for (const block of contextBlocks) {
      const fence = block.fences[0];
      if (!fence) continue;
      if (startsWithLabel(block.label, "CURRENT APP SPEC DATA")) {
        if (fence.canonical === contractSpec.canonical) {
          edits.push({
            start: fence.fenceStart,
            end: fence.fenceEnd,
            text: fenceNote("TASK CONTRACT appSpec below", contractSpec.sha256, "current App Spec JSON payload"),
          });
          editedBlocks.add(block);
          removals.push({
            from: "CURRENT APP SPEC DATA",
            retainedIn: "TASK CONTRACT appSpec",
            sha256: contractSpec.sha256,
            detail: "Exact duplicate current App Spec payload omitted; identical spec retained in the task contract below.",
          });
        }
      } else if (startsWithLabel(block.label, "CUSTOMIZATION BRIEF DATA") && isPlainObject(fence.parsed)) {
        const blueprint = fence.parsed.blueprint;
        if (isPlainObject(blueprint) && blueprint.spec !== undefined && canonicalJson(blueprint.spec) === contractSpec.canonical) {
          const copy = JSON.parse(fence.canonical) as Record<string, unknown>;
          const bp = { ...(copy.blueprint as Record<string, unknown>) };
          delete bp.spec;
          copy.blueprint = bp;
          const existing = isPlainObject(copy._contextDedup) ? copy._contextDedup : {};
          copy._contextDedup = {
            ...existing,
            "blueprint.spec": {
              identicalTo: "TASK CONTRACT appSpec below",
              sha256: contractSpec.sha256,
            },
          };
          edits.push({
            start: fence.payloadStart,
            end: fence.payloadEnd,
            text: JSON.stringify(copy, null, 2),
          });
          editedBlocks.add(block);
          removals.push({
            from: "CUSTOMIZATION BRIEF DATA blueprint.spec",
            retainedIn: "TASK CONTRACT appSpec",
            sha256: contractSpec.sha256,
            detail: "Exact duplicate blueprint spec omitted from brief payload; identical spec retained in the task contract below.",
          });
        }
      }
    }
  }

  // Pass 2: collapse exact duplicate context payloads and repeated specs
  // between earlier context blocks (e.g. current App Spec same as brief spec).
  const seenWholePayloads = new Map<string, { label: string; sha256: string }>();
  const seenSpecs = new Map<string, { label: string; sha256: string; where: string }>();
  const seenNonJsonBlocks = new Map<string, string>();

  for (const block of blocks) {
    const baseLabel = block.label.replace(/\s*\([^)]*\)\s*$/, "").trim();
    if (!CONTEXT_LABELS.has(baseLabel)) continue;
    if (editedBlocks.has(block)) continue;
    const fence = block.fences[0];
    if (!fence) {
      const key = block.body.trim();
      if (key.length === 0) continue;
      const hash = sha256(key);
      const prior = seenNonJsonBlocks.get(key);
      if (prior) {
        edits.push({
          start: block.bodyStart,
          end: block.bodyEnd,
          text: fenceNote(`${prior} above`, hash, "context block"),
        });
        editedBlocks.add(block);
        removals.push({
          from: block.label,
          retainedIn: prior,
          sha256: hash,
          detail: "Exact duplicate context block omitted; retained copy stays above.",
        });
      } else {
        seenNonJsonBlocks.set(key, block.label);
      }
      continue;
    }

    let specCanonical: string | null = null;
    let specHash: string | null = null;
    let specWhere = "";
    if (startsWithLabel(block.label, "CURRENT APP SPEC DATA")) {
      specCanonical = fence.canonical;
      specHash = fence.sha256;
      specWhere = "current App Spec JSON payload";
    } else if (
      startsWithLabel(block.label, "CUSTOMIZATION BRIEF DATA") &&
      isPlainObject(fence.parsed) &&
      isPlainObject(fence.parsed.blueprint) &&
      fence.parsed.blueprint.spec !== undefined
    ) {
      const spec = fence.parsed.blueprint.spec;
      specCanonical = canonicalJson(spec);
      specHash = sha256(specCanonical);
      specWhere = "brief blueprint.spec";
    }

    if (specCanonical && specHash) {
      const priorSpec = seenSpecs.get(specCanonical);
      if (priorSpec) {
        if (startsWithLabel(block.label, "CURRENT APP SPEC DATA")) {
          edits.push({
            start: fence.fenceStart,
            end: fence.fenceEnd,
            text: fenceNote(`${priorSpec.label} (${priorSpec.where}) above`, specHash, "current App Spec JSON payload"),
          });
          editedBlocks.add(block);
          removals.push({
            from: "CURRENT APP SPEC DATA",
            retainedIn: `${priorSpec.label} (${priorSpec.where})`,
            sha256: specHash,
            detail: "Exact duplicate spec payload omitted; identical retained copy stays above.",
          });
        } else if (isPlainObject(fence.parsed)) {
          const copy = JSON.parse(fence.canonical) as Record<string, unknown>;
          const bp = { ...(copy.blueprint as Record<string, unknown>) };
          delete bp.spec;
          copy.blueprint = bp;
          const existing = isPlainObject(copy._contextDedup) ? copy._contextDedup : {};
          copy._contextDedup = {
            ...existing,
            "blueprint.spec": {
              identicalTo: `${priorSpec.label} (${priorSpec.where}) above`,
              sha256: specHash,
            },
          };
          edits.push({
            start: fence.payloadStart,
            end: fence.payloadEnd,
            text: JSON.stringify(copy, null, 2),
          });
          editedBlocks.add(block);
          removals.push({
            from: "CUSTOMIZATION BRIEF DATA blueprint.spec",
            retainedIn: `${priorSpec.label} (${priorSpec.where})`,
            sha256: specHash,
            detail: "Exact duplicate blueprint spec omitted from brief payload; identical retained copy stays above.",
          });
        }
        continue;
      }
      seenSpecs.set(specCanonical, { label: baseLabel, sha256: specHash, where: specWhere });
    }

    const priorWhole = seenWholePayloads.get(fence.canonical);
    if (priorWhole) {
      edits.push({
        start: fence.fenceStart,
        end: fence.fenceEnd,
        text: fenceNote(`${priorWhole.label} above`, priorWhole.sha256, "JSON context payload"),
      });
      editedBlocks.add(block);
      removals.push({
        from: baseLabel,
        retainedIn: priorWhole.label,
        sha256: priorWhole.sha256,
        detail: "Exact duplicate JSON context payload omitted; retained copy stays above.",
      });
    } else {
      seenWholePayloads.set(fence.canonical, { label: baseLabel, sha256: fence.sha256 });
    }
  }

  // Pass 3: exact duplicate instruction lines inside the static REVIEW
  // CRITERIA section (the only non-context repeated prompt block). Never
  // touches JSON/contracts or fenced data.
  const lines = linesWithOffsets(prompt);
  const reviewHeaderIdx = lines.findIndex((line) => line.text.trim() === "REVIEW CRITERIA");
  if (reviewHeaderIdx !== -1) {
    const seenLines = new Set<string>();
    for (let i = reviewHeaderIdx + 1; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.text.trim();
      if (trimmed.length === 0) break;
      if (trimmed.length < 20) continue;
      const hash = sha256(trimmed);
      if (seenLines.has(trimmed)) {
        const end = line.next > line.end && prompt[line.end] === "\n" ? line.next : line.end;
        edits.push({ start: line.start, end, text: "" });
        removals.push({
          from: "REVIEW CRITERIA duplicate line",
          retainedIn: "REVIEW CRITERIA above",
          sha256: hash,
          detail: "Exact duplicate review criterion line omitted; first occurrence retained.",
        });
      } else {
        seenLines.add(trimmed);
      }
    }
  }

  const finalPrompt = applyEdits(prompt, edits);
  return {
    prompt: finalPrompt,
    metadata: {
      variant,
      applied: removals.length > 0,
      originalChars,
      finalChars: finalPrompt.length,
      charsSaved: originalChars - finalPrompt.length,
      duplicatesRemoved: removals,
    },
  };
}

// ---------------------------------------------------------------------------
// Measurement tracker + persistence
// ---------------------------------------------------------------------------

export interface CostRates {
  inputUsdPerMillion: number | null;
  outputUsdPerMillion: number | null;
}

function parseNonNegativeNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (trimmed.length === 0) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function resolveCostRates(env: Partial<NodeJS.ProcessEnv> = process.env): CostRates {
  return {
    inputUsdPerMillion: parseNonNegativeNumber(env[CONTEXT_DEDUP_INPUT_RATE_ENV]),
    outputUsdPerMillion: parseNonNegativeNumber(env[CONTEXT_DEDUP_OUTPUT_RATE_ENV]),
  };
}

export interface PromptAssemblyMeasurement {
  stage: string;
  variant: ContextDedupVariant;
  applied: boolean;
  originalChars: number;
  finalChars: number;
  charsSaved: number;
  duplicatesRemoved: PromptDuplicateRemoval[];
}

export interface TurnMeasurement {
  stage: string;
  durationMs: number;
  usage: NormalizedUsage | null;
  costUsd: number | null;
}

export interface ContextDedupQualityMetrics {
  planSchemaOk: boolean | null;
  planAttempts: number;
  implementCommitOk: boolean | null;
  implementAttempts: number;
  gatesOk: boolean | null;
  gateFailureAttempts: number;
  gateFailureCount: number;
  validationOk: boolean | null;
  scopeOk: boolean | null;
  reviewPassed: boolean | null;
  reviewVerdict: "pass" | "correction" | null;
  reviewBlockingDefects: number | null;
  reviewDefectCount: number | null;
  reviewVerdictMismatch: boolean | null;
  reviewAttempts: number;
  reviewBlockingAttempts: number;
  corrections: number;
  completed: boolean;
  escalated: boolean;
  failed: boolean;
  paused: boolean;
  cancelled: boolean;
  finalStatus: string;
  qualityPass: boolean;
}

export interface ContextDedupPerformanceMetrics {
  wallClockMs: number;
  agentTurns: number;
  agentDurationMs: number;
  promptAssembly: {
    variant: ContextDedupVariant;
    prompts: PromptAssemblyMeasurement[];
    originalChars: number;
    finalChars: number;
    charsSaved: number;
  };
  tokens: { input: number; output: number; total: number };
  cost: {
    currency: "USD";
    inputUsd: number | null;
    outputUsd: number | null;
    totalUsd: number | null;
    pricingConfigured: boolean;
  };
  turns: TurnMeasurement[];
}

export interface ContextDedupMeasurementRecord {
  schemaVersion: typeof CONTEXT_DEDUP_SCHEMA_VERSION;
  experiment: typeof CONTEXT_DEDUP_EXPERIMENT;
  recordedAt: string;
  iterationId: number;
  slug: string;
  kind: "iteration" | "generate";
  arm: ContextDedupVariant;
  /** Correctness gates and review outcomes are recorded before performance. */
  quality: ContextDedupQualityMetrics;
  performance: ContextDedupPerformanceMetrics;
}

export interface TrackerFinalizeInput {
  iterationId: number;
  slug: string;
  kind: "iteration" | "generate";
  finalStatus: string;
  corrections: number;
  cancelled?: boolean;
  nowMs?: number;
}

export interface ContextDedupTracker {
  readonly arm: ContextDedupVariant;
  readonly startedAtMs: number;
  recordPrompt(stage: string, metadata: PromptDedupMetadata): void;
  recordTurn(stage: string, durationMs: number, usage?: NormalizedUsage | null): void;
  recordPlanResult(ok: boolean): void;
  recordImplementResult(ok: boolean): void;
  recordGatesResult(input: {
    ok: boolean;
    validationOk: boolean | null;
    scopeOk: boolean | null;
    failureCount: number;
  }): void;
  recordReviewResult(input: {
    verdict: "pass" | "correction" | null;
    blockingDefects: number;
    defectCount: number;
    verdictMismatch: boolean;
  }): void;
  finalize(input: TrackerFinalizeInput): ContextDedupMeasurementRecord;
}

function finiteUsage(usage: NormalizedUsage | null | undefined): NormalizedUsage {
  const input = Number.isFinite(usage?.input) ? Number(usage?.input) : 0;
  const output = Number.isFinite(usage?.output) ? Number(usage?.output) : 0;
  const total = Number.isFinite(usage?.total) ? Number(usage?.total) : input + output;
  return { input, output, total };
}

function costForUsage(
  tokens: { input: number; output: number },
  rates: CostRates
): { inputUsd: number | null; outputUsd: number | null; totalUsd: number | null; pricingConfigured: boolean } {
  const inputUsd =
    rates.inputUsdPerMillion === null ? null : (tokens.input / 1_000_000) * rates.inputUsdPerMillion;
  const outputUsd =
    rates.outputUsdPerMillion === null ? null : (tokens.output / 1_000_000) * rates.outputUsdPerMillion;
  const totalUsd =
    inputUsd !== null && outputUsd !== null ? inputUsd + outputUsd : null;
  return {
    inputUsd,
    outputUsd,
    totalUsd,
    pricingConfigured: rates.inputUsdPerMillion !== null || rates.outputUsdPerMillion !== null,
  };
}

export function createContextDedupTracker(
  arm: ContextDedupVariant,
  opts: { env?: Partial<NodeJS.ProcessEnv>; startedAtMs?: number; now?: () => number } = {}
): ContextDedupTracker {
  const now = opts.now ?? (() => Date.now());
  const startedAtMs = opts.startedAtMs ?? now();
  const rates = resolveCostRates(opts.env ?? process.env);
  const prompts: PromptAssemblyMeasurement[] = [];
  const turns: TurnMeasurement[] = [];
  const quality: ContextDedupQualityMetrics = {
    planSchemaOk: null,
    planAttempts: 0,
    implementCommitOk: null,
    implementAttempts: 0,
    gatesOk: null,
    gateFailureAttempts: 0,
    gateFailureCount: 0,
    validationOk: null,
    scopeOk: null,
    reviewPassed: null,
    reviewVerdict: null,
    reviewBlockingDefects: null,
    reviewDefectCount: null,
    reviewVerdictMismatch: null,
    reviewAttempts: 0,
    reviewBlockingAttempts: 0,
    corrections: 0,
    completed: false,
    escalated: false,
    failed: false,
    paused: false,
    cancelled: false,
    finalStatus: "unknown",
    qualityPass: false,
  };

  return {
    arm,
    startedAtMs,
    recordPrompt(stage, metadata) {
      prompts.push({
        stage,
        variant: metadata.variant,
        applied: metadata.applied,
        originalChars: metadata.originalChars,
        finalChars: metadata.finalChars,
        charsSaved: metadata.charsSaved,
        duplicatesRemoved: metadata.duplicatesRemoved.map((d) => ({ ...d })),
      });
    },
    recordTurn(stage, durationMs, usage) {
      const normalized = usage ? finiteUsage(usage) : null;
      const cost = normalized
        ? costForUsage(normalized, rates).totalUsd
        : null;
      turns.push({
        stage,
        durationMs: Math.max(0, Math.round(durationMs)),
        usage: normalized,
        costUsd: cost,
      });
    },
    recordPlanResult(ok) {
      quality.planAttempts += 1;
      quality.planSchemaOk = ok;
    },
    recordImplementResult(ok) {
      quality.implementAttempts += 1;
      quality.implementCommitOk = ok;
    },
    recordGatesResult(input) {
      quality.gatesOk = input.ok;
      quality.validationOk = input.validationOk;
      quality.scopeOk = input.scopeOk;
      if (!input.ok) {
        quality.gateFailureAttempts += 1;
        quality.gateFailureCount += input.failureCount;
      }
    },
    recordReviewResult(input) {
      quality.reviewAttempts += 1;
      quality.reviewVerdict = input.verdict;
      quality.reviewBlockingDefects = input.blockingDefects;
      quality.reviewDefectCount = input.defectCount;
      quality.reviewVerdictMismatch = input.verdictMismatch;
      quality.reviewPassed = input.blockingDefects === 0;
      if (input.blockingDefects > 0) quality.reviewBlockingAttempts += 1;
    },
    finalize(input) {
      const nowMs = input.nowMs ?? now();
      const status = input.finalStatus;
      quality.finalStatus = status;
      quality.completed = status === "completed";
      quality.escalated = status === "escalated";
      quality.failed = status === "failed";
      quality.paused = status === "paused";
      quality.cancelled = input.cancelled === true;
      quality.corrections = Math.max(0, input.corrections);
      quality.qualityPass = quality.completed && quality.gatesOk !== false && quality.reviewPassed !== false;

      const tokens = turns.reduce(
        (sum, turn) => {
          if (!turn.usage) return sum;
          sum.input += turn.usage.input;
          sum.output += turn.usage.output;
          sum.total += turn.usage.total;
          return sum;
        },
        { input: 0, output: 0, total: 0 }
      );
      const cost = costForUsage(tokens, rates);
      const originalChars = prompts.reduce((sum, p) => sum + p.originalChars, 0);
      const finalChars = prompts.reduce((sum, p) => sum + p.finalChars, 0);
      const agentDurationMs = turns.reduce((sum, turn) => sum + turn.durationMs, 0);

      return {
        schemaVersion: CONTEXT_DEDUP_SCHEMA_VERSION,
        experiment: CONTEXT_DEDUP_EXPERIMENT,
        recordedAt: new Date(nowMs).toISOString(),
        iterationId: input.iterationId,
        slug: input.slug,
        kind: input.kind,
        arm,
        quality: { ...quality },
        performance: {
          wallClockMs: Math.max(0, Math.round(nowMs - startedAtMs)),
          agentTurns: turns.length,
          agentDurationMs,
          promptAssembly: {
            variant: arm,
            prompts: prompts.map((p) => ({ ...p, duplicatesRemoved: [...p.duplicatesRemoved] })),
            originalChars,
            finalChars,
            charsSaved: originalChars - finalChars,
          },
          tokens,
          cost: { currency: "USD", ...cost },
          turns: turns.map((t) => ({
            ...t,
            usage: t.usage ? { ...t.usage } : null,
          })),
        },
      };
    },
  };
}

export function defaultContextDedupResultsPath(): string {
  return (
    process.env[CONTEXT_DEDUP_RESULTS_PATH_ENV] ||
    join(dataDir(), "experiments", "context-dedup.jsonl")
  );
}

/** Append one JSONL measurement record (experiment-enabled runs only). */
export function recordContextDedupRecord(
  record: ContextDedupMeasurementRecord,
  opts: { filePath?: string } = {}
): void {
  const filePath = opts.filePath ?? defaultContextDedupResultsPath();
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

/** Read JSONL measurement records from a results file. */
export function readContextDedupRecords(filePath = defaultContextDedupResultsPath()): ContextDedupMeasurementRecord[] {
  if (!existsSync(filePath)) return [];
  const text = readFileSync(filePath, "utf8");
  const records: ContextDedupMeasurementRecord[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(`context-dedup results line ${i + 1} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isPlainObject(parsed) || parsed.experiment !== CONTEXT_DEDUP_EXPERIMENT) {
      throw new Error(`context-dedup results line ${i + 1} is not a context-dedup experiment record`);
    }
    records.push(parsed as unknown as ContextDedupMeasurementRecord);
  }
  return records;
}

// ---------------------------------------------------------------------------
// Report building (quality first, performance second)
// ---------------------------------------------------------------------------

export interface ArmQualitySummary {
  n: number;
  qualityPassRate: number | null;
  completedRate: number | null;
  escalatedRate: number | null;
  failedRate: number | null;
  pausedRate: number | null;
  planSchemaOkRate: number | null;
  implementCommitOkRate: number | null;
  gatesOkRate: number | null;
  validationOkRate: number | null;
  scopeOkRate: number | null;
  reviewPassRate: number | null;
  meanReviewBlockingDefects: number | null;
  meanReviewDefects: number | null;
  reviewVerdictMismatchRate: number | null;
  meanCorrections: number | null;
}

export interface MetricDistribution {
  sum: number;
  mean: number | null;
  median: number | null;
}

export interface ArmPerformanceSummary {
  n: number;
  wallClockMs: MetricDistribution;
  agentDurationMs: MetricDistribution;
  agentTurns: MetricDistribution;
  tokens: { input: number; output: number; total: number; meanTotal: number | null };
  cost: {
    currency: "USD";
    inputUsd: number | null;
    outputUsd: number | null;
    totalUsd: number | null;
    meanTotalUsd: number | null;
    pricingConfigured: boolean;
  };
  promptChars: {
    original: number;
    final: number;
    saved: number;
    savedPct: number | null;
    meanSavedPerRun: number | null;
  };
}

export interface QualityNonInferiorityCheck {
  metric: string;
  direction: "higher-is-better" | "lower-is-better";
  baseline: number | null;
  dedup: number | null;
  nonInferior: boolean | null;
}

export interface ContextDedupExperimentReport {
  schemaVersion: typeof CONTEXT_DEDUP_SCHEMA_VERSION;
  experiment: typeof CONTEXT_DEDUP_EXPERIMENT;
  generatedAt: string;
  /** Primary outcome: correctness gates and review outcomes. */
  quality: {
    primaryOutcome: "correctness gates and review outcomes";
    byArm: { baseline: ArmQualitySummary; dedup: ArmQualitySummary };
    nonInferiority: {
      status: "insufficient_data" | "non_inferior" | "inferior";
      minSamplesPerArm: number;
      checks: QualityNonInferiorityCheck[];
      recommendedVariant: "dedup" | "baseline";
      note: string;
    };
  };
  /** Secondary outcome: wall-clock time, tokens, and cost. */
  performance: {
    byArm: { baseline: ArmPerformanceSummary; dedup: ArmPerformanceSummary };
    comparison: {
      wallClockMeanDeltaMs: number | null;
      tokenMeanDelta: number | null;
      totalCostDeltaUsd: number | null;
      promptCharsSavedByDedup: number | null;
    };
    note: string;
  };
  limitations: string[];
}

function rate(values: boolean[]): number | null {
  if (values.length === 0) return null;
  return values.filter(Boolean).length / values.length;
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function distribution(values: number[]): MetricDistribution {
  const sum = values.reduce((a, b) => a + b, 0);
  return { sum, mean: mean(values), median: median(values) };
}

function recordsForArm(records: ContextDedupMeasurementRecord[], arm: ContextDedupVariant): ContextDedupMeasurementRecord[] {
  return records.filter((r) => r.arm === arm);
}

function summarizeQuality(records: ContextDedupMeasurementRecord[]): ArmQualitySummary {
  const bool = (pick: (r: ContextDedupMeasurementRecord) => boolean | null | undefined): number | null => {
    const values: boolean[] = [];
    for (const r of records) {
      const v = pick(r);
      if (typeof v === "boolean") values.push(v);
    }
    return rate(values);
  };
  const nums = (pick: (r: ContextDedupMeasurementRecord) => number | null | undefined): number | null => {
    const values: number[] = [];
    for (const r of records) {
      const v = pick(r);
      if (typeof v === "number" && Number.isFinite(v)) values.push(v);
    }
    return mean(values);
  };
  return {
    n: records.length,
    qualityPassRate: bool((r) => r.quality.qualityPass),
    completedRate: bool((r) => r.quality.completed),
    escalatedRate: bool((r) => r.quality.escalated),
    failedRate: bool((r) => r.quality.failed),
    pausedRate: bool((r) => r.quality.paused),
    planSchemaOkRate: bool((r) => r.quality.planSchemaOk),
    implementCommitOkRate: bool((r) => r.quality.implementCommitOk),
    gatesOkRate: bool((r) => r.quality.gatesOk),
    validationOkRate: bool((r) => r.quality.validationOk),
    scopeOkRate: bool((r) => r.quality.scopeOk),
    reviewPassRate: bool((r) => r.quality.reviewPassed),
    meanReviewBlockingDefects: nums((r) => r.quality.reviewBlockingDefects),
    meanReviewDefects: nums((r) => r.quality.reviewDefectCount),
    reviewVerdictMismatchRate: bool((r) => r.quality.reviewVerdictMismatch),
    meanCorrections: nums((r) => r.quality.corrections),
  };
}

function summarizePerformance(records: ContextDedupMeasurementRecord[]): ArmPerformanceSummary {
  const wallClockMs = distribution(records.map((r) => r.performance.wallClockMs));
  const agentDurationMs = distribution(records.map((r) => r.performance.agentDurationMs));
  const agentTurns = distribution(records.map((r) => r.performance.agentTurns));
  const tokens = records.reduce(
    (sum, r) => {
      sum.input += r.performance.tokens.input;
      sum.output += r.performance.tokens.output;
      sum.total += r.performance.tokens.total;
      return sum;
    },
    { input: 0, output: 0, total: 0 }
  );
  const costRecords = records.map((r) => r.performance.cost);
  const allInput = costRecords.length > 0 && costRecords.every((c) => typeof c.inputUsd === "number");
  const allOutput = costRecords.length > 0 && costRecords.every((c) => typeof c.outputUsd === "number");
  const allTotal = costRecords.length > 0 && costRecords.every((c) => typeof c.totalUsd === "number");
  const inputUsd = allInput ? costRecords.reduce((sum, c) => sum + (c.inputUsd ?? 0), 0) : null;
  const outputUsd = allOutput ? costRecords.reduce((sum, c) => sum + (c.outputUsd ?? 0), 0) : null;
  const totalUsd = allTotal ? costRecords.reduce((sum, c) => sum + (c.totalUsd ?? 0), 0) : null;
  const original = records.reduce((sum, r) => sum + r.performance.promptAssembly.originalChars, 0);
  const final = records.reduce((sum, r) => sum + r.performance.promptAssembly.finalChars, 0);
  const saved = original - final;
  return {
    n: records.length,
    wallClockMs,
    agentDurationMs,
    agentTurns,
    tokens: {
      ...tokens,
      meanTotal: records.length > 0 ? tokens.total / records.length : null,
    },
    cost: {
      currency: "USD",
      inputUsd,
      outputUsd,
      totalUsd,
      meanTotalUsd: totalUsd !== null && records.length > 0 ? totalUsd / records.length : null,
      pricingConfigured: costRecords.some((c) => c.pricingConfigured),
    },
    promptChars: {
      original,
      final,
      saved,
      savedPct: original > 0 ? (saved / original) * 100 : null,
      meanSavedPerRun: records.length > 0 ? saved / records.length : null,
    },
  };
}

/**
 * Build the A/B report. Quality gates/review outcomes are evaluated and
 * serialized before performance metrics; dedup is only recommended when the
 * quality comparison is non-inferior. The report never edits production
 * config or flips the default arm.
 */
export function buildContextDedupReport(
  records: ContextDedupMeasurementRecord[],
  opts: { now?: string | number | Date; minSamplesPerArm?: number } = {}
): ContextDedupExperimentReport {
  const now = opts.now ?? new Date();
  const generatedAt =
    now instanceof Date
      ? now.toISOString()
      : typeof now === "number"
        ? new Date(now).toISOString()
        : new Date(now).toISOString();
  const minSamples = Math.max(1, opts.minSamplesPerArm ?? 1);
  const baselineRecords = recordsForArm(records, "baseline");
  const dedupRecords = recordsForArm(records, "dedup");
  const baselineQuality = summarizeQuality(baselineRecords);
  const dedupQuality = summarizeQuality(dedupRecords);
  const baselinePerf = summarizePerformance(baselineRecords);
  const dedupPerf = summarizePerformance(dedupRecords);

  const checks: QualityNonInferiorityCheck[] = [
    {
      metric: "qualityPassRate",
      direction: "higher-is-better",
      baseline: baselineQuality.qualityPassRate,
      dedup: dedupQuality.qualityPassRate,
      nonInferior: null,
    },
    {
      metric: "completedRate",
      direction: "higher-is-better",
      baseline: baselineQuality.completedRate,
      dedup: dedupQuality.completedRate,
      nonInferior: null,
    },
    {
      metric: "gatesOkRate",
      direction: "higher-is-better",
      baseline: baselineQuality.gatesOkRate,
      dedup: dedupQuality.gatesOkRate,
      nonInferior: null,
    },
    {
      metric: "reviewPassRate",
      direction: "higher-is-better",
      baseline: baselineQuality.reviewPassRate,
      dedup: dedupQuality.reviewPassRate,
      nonInferior: null,
    },
    {
      metric: "escalatedRate",
      direction: "lower-is-better",
      baseline: baselineQuality.escalatedRate,
      dedup: dedupQuality.escalatedRate,
      nonInferior: null,
    },
    {
      metric: "meanReviewBlockingDefects",
      direction: "lower-is-better",
      baseline: baselineQuality.meanReviewBlockingDefects,
      dedup: dedupQuality.meanReviewBlockingDefects,
      nonInferior: null,
    },
  ];
  for (const check of checks) {
    if (check.baseline === null || check.dedup === null) continue;
    check.nonInferior =
      check.direction === "higher-is-better"
        ? check.dedup >= check.baseline
        : check.dedup <= check.baseline;
  }
  const insufficientSamples =
    baselineRecords.length < minSamples || dedupRecords.length < minSamples;
  const anyFailed = checks.some((c) => c.nonInferior === false);
  const allEvaluated = checks.every((c) => c.nonInferior !== null);
  const status: "insufficient_data" | "non_inferior" | "inferior" = anyFailed
    ? "inferior"
    : insufficientSamples || !allEvaluated
      ? "insufficient_data"
      : "non_inferior";
  const recommendedVariant: "dedup" | "baseline" = status === "non_inferior" ? "dedup" : "baseline";

  const delta = (a: number | null, b: number | null): number | null =>
    a === null || b === null ? null : b - a;
  const costDelta =
    baselinePerf.cost.totalUsd === null || dedupPerf.cost.totalUsd === null
      ? null
      : dedupPerf.cost.totalUsd - baselinePerf.cost.totalUsd;

  return {
    schemaVersion: CONTEXT_DEDUP_SCHEMA_VERSION,
    experiment: CONTEXT_DEDUP_EXPERIMENT,
    generatedAt,
    quality: {
      primaryOutcome: "correctness gates and review outcomes",
      byArm: { baseline: baselineQuality, dedup: dedupQuality },
      nonInferiority: {
        status,
        minSamplesPerArm: minSamples,
        checks,
        recommendedVariant,
        note:
          "Quality is evaluated before cost/time. 'dedup' is recommended only when every quality check is non-inferior; production defaults remain baseline and require an explicit operator decision.",
      },
    },
    performance: {
      byArm: { baseline: baselinePerf, dedup: dedupPerf },
      comparison: {
        wallClockMeanDeltaMs: delta(baselinePerf.wallClockMs.mean, dedupPerf.wallClockMs.mean),
        tokenMeanDelta: delta(baselinePerf.tokens.meanTotal, dedupPerf.tokens.meanTotal),
        totalCostDeltaUsd: costDelta,
        promptCharsSavedByDedup: dedupPerf.promptChars.saved - baselinePerf.promptChars.saved,
      },
      note:
        "Performance is secondary for the decision: wall-clock time, token usage, and optional USD cost are reported after the quality gates/review comparison.",
    },
    limitations: [
      "Deduplication operates within a single prompt turn; each agent stage is an independent standalone process, so cross-turn context sharing is not attempted.",
      "Only exact duplicate context payloads and exact duplicate review criteria lines are removed; semantic repetition/paraphrase is intentionally left intact.",
      "The retained copy stays in the same prompt and omitted copies are replaced with an explicit pointer + SHA-256; the task contract JSON is never rewritten.",
      "Token counts come from the agent runner's normalized usage; USD cost is null unless BUILDER_CONTEXT_DEDUP_INPUT_USD_PER_M and BUILDER_CONTEXT_DEDUP_OUTPUT_USD_PER_M are configured.",
      "Small or unbalanced samples can yield insufficient_data; use paired/alternating runs on equivalent tasks and enough replicates before acting on the recommendation.",
    ],
  };
}

export function formatContextDedupReport(report: ContextDedupExperimentReport): string {
  const fmt = (n: number | null, digits = 3): string => (n === null ? "n/a" : n.toFixed(digits));
  const pct = (n: number | null): string => (n === null ? "n/a" : `${(n * 100).toFixed(1)}%`);
  const qb = report.quality.byArm.baseline;
  const qd = report.quality.byArm.dedup;
  const pb = report.performance.byArm.baseline;
  const pd = report.performance.byArm.dedup;
  const lines: string[] = [];
  lines.push("# Context Deduplication A/B Report");
  lines.push("");
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Experiment: ${report.experiment} (schema v${report.schemaVersion})`);
  lines.push("");
  lines.push("## Decision Summary");
  lines.push(
    `- Quality non-inferiority: **${report.quality.nonInferiority.status}** ` +
      `(baseline n=${qb.n}, dedup n=${qd.n}, min per arm=${report.quality.nonInferiority.minSamplesPerArm})`
  );
  lines.push(`- Recommended variant (informational): **${report.quality.nonInferiority.recommendedVariant}**`);
  lines.push(`- ${report.quality.nonInferiority.note}`);
  lines.push("");
  lines.push("## 1. Quality Gates and Review Outcomes (primary)");
  lines.push("");
  lines.push("| Metric | Baseline | Dedup |");
  lines.push("| --- | ---: | ---: |");
  lines.push(`| Runs (n) | ${qb.n} | ${qd.n} |`);
  lines.push(`| Quality pass rate | ${pct(qb.qualityPassRate)} | ${pct(qd.qualityPassRate)} |`);
  lines.push(`| Completed rate | ${pct(qb.completedRate)} | ${pct(qd.completedRate)} |`);
  lines.push(`| Plan schema ok rate | ${pct(qb.planSchemaOkRate)} | ${pct(qd.planSchemaOkRate)} |`);
  lines.push(`| Implement commit ok rate | ${pct(qb.implementCommitOkRate)} | ${pct(qd.implementCommitOkRate)} |`);
  lines.push(`| Gates ok rate | ${pct(qb.gatesOkRate)} | ${pct(qd.gatesOkRate)} |`);
  lines.push(`| Validation ok rate | ${pct(qb.validationOkRate)} | ${pct(qd.validationOkRate)} |`);
  lines.push(`| Scope ok rate | ${pct(qb.scopeOkRate)} | ${pct(qd.scopeOkRate)} |`);
  lines.push(`| Review pass rate | ${pct(qb.reviewPassRate)} | ${pct(qd.reviewPassRate)} |`);
  lines.push(`| Escalated rate | ${pct(qb.escalatedRate)} | ${pct(qd.escalatedRate)} |`);
  lines.push(`| Failed rate | ${pct(qb.failedRate)} | ${pct(qd.failedRate)} |`);
  lines.push(`| Mean review blocking defects | ${fmt(qb.meanReviewBlockingDefects)} | ${fmt(qd.meanReviewBlockingDefects)} |`);
  lines.push(`| Mean review defects | ${fmt(qb.meanReviewDefects)} | ${fmt(qd.meanReviewDefects)} |`);
  lines.push(`| Mean corrections | ${fmt(qb.meanCorrections)} | ${fmt(qd.meanCorrections)} |`);
  lines.push("");
  lines.push("### Non-inferiority checks");
  for (const check of report.quality.nonInferiority.checks) {
    lines.push(
      `- ${check.metric} (${check.direction}): baseline=${fmt(check.baseline)} dedup=${fmt(check.dedup)} -> ${
        check.nonInferior === null ? "insufficient_data" : check.nonInferior ? "non_inferior" : "inferior"
      }`
    );
  }
  lines.push("");
  lines.push("## 2. Performance (secondary: wall-clock, tokens, cost)");
  lines.push("");
  lines.push("| Metric | Baseline | Dedup |");
  lines.push("| --- | ---: | ---: |");
  lines.push(`| Wall-clock mean ms | ${fmt(pb.wallClockMs.mean, 1)} | ${fmt(pd.wallClockMs.mean, 1)} |`);
  lines.push(`| Wall-clock median ms | ${fmt(pb.wallClockMs.median, 1)} | ${fmt(pd.wallClockMs.median, 1)} |`);
  lines.push(`| Agent duration mean ms | ${fmt(pb.agentDurationMs.mean, 1)} | ${fmt(pd.agentDurationMs.mean, 1)} |`);
  lines.push(`| Agent turns mean | ${fmt(pb.agentTurns.mean, 2)} | ${fmt(pd.agentTurns.mean, 2)} |`);
  lines.push(`| Tokens total (input/output/total) | ${pb.tokens.input}/${pb.tokens.output}/${pb.tokens.total} | ${pd.tokens.input}/${pd.tokens.output}/${pd.tokens.total} |`);
  lines.push(`| Mean tokens/run | ${fmt(pb.tokens.meanTotal, 1)} | ${fmt(pd.tokens.meanTotal, 1)} |`);
  lines.push(`| Cost total USD | ${fmt(pb.cost.totalUsd, 4)} | ${fmt(pd.cost.totalUsd, 4)} |`);
  lines.push(`| Prompt chars saved | ${pb.promptChars.saved} | ${pd.promptChars.saved} |`);
  lines.push(`| Prompt chars saved % | ${fmt(pb.promptChars.savedPct, 2)}% | ${fmt(pd.promptChars.savedPct, 2)}% |`);
  lines.push("");
  lines.push(`- ${report.performance.note}`);
  lines.push(
    `- Deltas (dedup - baseline): wallClockMeanMs=${fmt(report.performance.comparison.wallClockMeanDeltaMs, 1)}, ` +
      `tokenMean=${fmt(report.performance.comparison.tokenMeanDelta, 1)}, ` +
      `totalCostUsd=${fmt(report.performance.comparison.totalCostDeltaUsd, 4)}, ` +
      `promptCharsSaved=${fmt(report.performance.comparison.promptCharsSavedByDedup, 0)}`
  );
  lines.push("");
  lines.push("## Limitations");
  for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  lines.push("");
  return lines.join("\n");
}
