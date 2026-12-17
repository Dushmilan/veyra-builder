import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  normalizePageSnapshot,
  runAcceptanceChecks,
  type AcceptancePageInput,
  type AcceptanceReport,
  type CapturePageSnapshot,
} from "../lib/acceptance-checks";
import type { AppSpec } from "../lib/app-spec";
import type { SeedRow } from "../lib/customization-brief";

/**
 * Worker-side adapter: read `evidence.json` files written next to candidate
 * screenshots and aggregate their pages for the pure acceptance checker.
 */

export interface CaptureEvidenceLoadResult {
  present: boolean;
  pages: AcceptancePageInput[];
  errors: string[];
  files: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

interface RawEvidencePage {
  target?: unknown;
  pageKey?: unknown;
  path?: unknown;
  url?: unknown;
  finalUrl?: unknown;
  status?: unknown;
  ready?: unknown;
  httpStatus?: unknown;
  statusCode?: unknown;
  error?: unknown;
  viewport?: unknown;
  snapshot?: unknown;
  readinessFailure?: unknown;
}

function decodeViewport(raw: unknown): { width: number; height: number } | undefined {
  if (!isRecord(raw)) return undefined;
  const width = numberOrNull(raw.width);
  const height = numberOrNull(raw.height);
  if (width === null || height === null) return undefined;
  return { width, height };
}

function normalizeRawPage(raw: RawEvidencePage, fallbackKey: string): AcceptancePageInput | null {
  const key =
    cleanString(raw.target) ||
    cleanString(raw.pageKey) ||
    fallbackKey ||
    cleanString(raw.path) ||
    cleanString(raw.url);
  const path = typeof raw.path === "string" ? raw.path : undefined;
  if (!key && !path) return null;
  const httpStatus =
    numberOrNull(raw.httpStatus) ??
    numberOrNull(raw.statusCode) ??
    null;
  const status = typeof raw.status === "string" ? raw.status : undefined;
  const error =
    typeof raw.error === "string" && raw.error.trim().length > 0
      ? raw.error
      : raw.readinessFailure === true
        ? "capture readiness failed"
        : undefined;
  return {
    key: key || undefined,
    path,
    url: typeof raw.url === "string" ? raw.url : undefined,
    finalUrl: typeof raw.finalUrl === "string" ? raw.finalUrl : undefined,
    status,
    ready: typeof raw.ready === "boolean" ? raw.ready : undefined,
    httpStatus,
    error,
    viewport: decodeViewport(raw.viewport),
    snapshot: normalizePageSnapshot(raw.snapshot),
  };
}

function mergePages(pages: AcceptancePageInput[]): AcceptancePageInput[] {
  const groups = new Map<string, AcceptancePageInput[]>();
  for (const page of pages) {
    const key = page.key || page.path || page.url || "";
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(page);
    groups.set(key, group);
  }
  const out: AcceptancePageInput[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }
    const sorted = [...group].sort(
      (a, b) => (b.viewport?.width ?? 0) - (a.viewport?.width ?? 0)
    );
    const withSnapshot = sorted.find((page) => !!page.snapshot) ?? sorted[0]!;
    let httpStatus = withSnapshot.httpStatus ?? null;
    let error = withSnapshot.error;
    let status = withSnapshot.status;
    let ready = withSnapshot.ready;
    let finalUrl = withSnapshot.finalUrl;
    for (const page of sorted) {
      if (typeof page.httpStatus === "number" && Number.isFinite(page.httpStatus)) {
        if (httpStatus === null || page.httpStatus > httpStatus) httpStatus = page.httpStatus;
      }
      if (!error && page.error) error = page.error;
      if (page.status === "failed") status = "failed";
      if (page.ready === false) ready = false;
      if (!finalUrl && page.finalUrl) finalUrl = page.finalUrl;
    }
    out.push({
      ...withSnapshot,
      httpStatus,
      error,
      status,
      ready,
      finalUrl,
      snapshot: withSnapshot.snapshot ?? null,
    });
  }
  return out;
}

/**
 * Read evidence.json files referenced by candidate screenshot paths. Returns
 * `present: false` when no evidence file exists at all (legacy/injected test
 * captures that only produce PNG paths); once an evidence file exists,
 * malformed evidence is reported as an error rather than silently ignored.
 */
export function loadCaptureEvidence(candidateShots: readonly string[]): CaptureEvidenceLoadResult {
  const dirs = [...new Set((candidateShots ?? []).filter(Boolean).map((shot) => dirname(shot)))];
  const pages: AcceptancePageInput[] = [];
  const errors: string[] = [];
  const files: string[] = [];
  for (const dir of dirs) {
    const evidencePath = join(dir, "evidence.json");
    if (!existsSync(evidencePath)) continue;
    files.push(evidencePath);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(evidencePath, "utf8")) as unknown;
    } catch (err) {
      errors.push(
        `capture evidence at ${evidencePath} is unreadable: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.pages)) {
      errors.push(`capture evidence at ${evidencePath} is malformed (missing pages[])`);
      continue;
    }
    let index = 0;
    for (const rawPage of parsed.pages) {
      index += 1;
      if (!isRecord(rawPage)) {
        errors.push(`capture evidence at ${evidencePath} has a non-object page entry at index ${index - 1}`);
        continue;
      }
      const page = normalizeRawPage(rawPage as RawEvidencePage, `page-${index}`);
      if (!page) {
        errors.push(`capture evidence at ${evidencePath} has a page entry without target/path`);
        continue;
      }
      pages.push(page);
    }
  }
  return {
    present: files.length > 0,
    pages: mergePages(pages),
    errors,
    files,
  };
}

export interface CandidateAcceptanceInput {
  spec: AppSpec | null;
  requiredSpec?: AppSpec | null;
  previousSpec?: AppSpec | null;
  seedRows?: readonly SeedRow[] | null;
  candidateShots: readonly string[];
  /** Optional override for tests/injection. */
  evidence?: CaptureEvidenceLoadResult;
}

export interface CandidateAcceptanceOutcome extends AcceptanceReport {
  evidenceFiles: string[];
}

/**
 * Load candidate capture evidence and run deterministic acceptance checks.
 * If an injected/legacy capture produced no evidence.json at all, rendered
 * checks are skipped (spec coverage checks still run); once evidence exists,
 * missing snapshots/errors fail closed.
 */
export function runCandidateAcceptanceChecks(
  input: CandidateAcceptanceInput
): CandidateAcceptanceOutcome {
  const evidence = input.evidence ?? loadCaptureEvidence(input.candidateShots);
  const rendered = evidence.present;
  const report = runAcceptanceChecks({
    spec: input.spec,
    requiredSpec: input.requiredSpec ?? input.spec,
    previousSpec: input.previousSpec ?? null,
    seedRows: input.seedRows ?? [],
    pages: rendered ? evidence.pages : null,
    evidenceErrors: rendered ? evidence.errors : [],
    renderedChecks: rendered,
  });
  return { ...report, evidenceFiles: evidence.files };
}

export type { CapturePageSnapshot };
