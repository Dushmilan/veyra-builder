import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDb, runMigrations } from "../lib/db";
import { dataDir } from "../lib/git";
import type { TaskContract } from "../lib/contracts";
import { validateAppSpec, type AppSpec } from "../lib/app-spec";
import {
  normalizePageSnapshot,
  type CapturePageSnapshot,
} from "../lib/acceptance-checks";
import { recordCapture } from "../lib/review-captures";
import { SEED_DEV_PASSWORD, SEED_USER_EMAIL } from "../lib/dev-seed-credential";
import { getOrganization } from "../lib/orgs";
import { buildSeedPlan, seedUuid } from "../lib/seed";
import { previewHostFor } from "./validate";

/**
 * Review capture worker (pipeline `capture` stage): screenshots the
 * staged candidate on its REAL preview host through the proxy — the
 * per-version token rides in `extraHTTPHeaders` so the proxy routes to
 * the candidate while cookies/host handling exercise the real path
 * (spec §3). One authenticated browser context (seeded dev login,
 * worker-side credential only) captures every target at both default
 * viewports into `data/reviews/<versionId>/attempt-<n>/` and records
 * `kind='candidate'` rows. Fail-closed throughout: no targets, a
 * missing token, a failed login, or an empty screenshot all throw —
 * the capture stage (Task 10) turns those into a paused iteration,
 * never into blank sheets judged as a valid review.
 */

export interface ReviewTarget {
  key: string;
  path: string;
}

export const DEFAULT_VIEWPORTS: { width: number; height: number }[] = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

/** Canonical default page keys, in capture order. */
export const DEFAULT_REVIEW_PAGE_KEYS = ["dashboard", "my-tasks", "reports", "first-list", "settings"] as const;

/**
 * Accepted `affectedPages` spellings → canonical page key. The planner
 * emits free-form page names, so common aliases map onto the seeded-id
 * derivation below; anything unmapped is skipped with a warning.
 */
const PAGE_KEY_ALIASES: Record<string, string> = {
  dashboard: "dashboard",
  "my-tasks": "my-tasks",
  my_tasks: "my-tasks",
  mytasks: "my-tasks",
  "my tasks": "my-tasks",
  reports: "reports",
  report: "reports",
  "first-list": "first-list",
  first_list: "first-list",
  "first list": "first-list",
  "first seeded list": "first-list",
  "seeded list": "first-list",
  list: "first-list",
  lists: "first-list",
  settings: "settings",
  setting: "settings",
};

/** Seeded preview org id (same derivation as lib/seed.ts `seedUuid(slug, "org")`). */
function seededOrgId(slug: string): string {
  return seedUuid(slug, "org");
}

/** Path for one canonical page key, built from the seeded ids for `slug`. */
function targetForKey(slug: string, key: string): ReviewTarget {
  const orgId = seededOrgId(slug);
  switch (key) {
    case "dashboard":
      return { key, path: `/orgs/${orgId}/dashboard` };
    case "my-tasks":
      return { key, path: `/orgs/${orgId}/my-tasks` };
    case "reports":
      return { key, path: `/orgs/${orgId}/reports` };
    case "first-list":
      // First seeded client list: seed.ts `list` "client" index 0.
      return { key, path: `/orgs/${orgId}/lists/${seedUuid(slug, "list", "client", "0")}` };
    case "settings":
      return { key, path: `/orgs/${orgId}/settings` };
    default:
      throw new Error(`unknown review page key ${JSON.stringify(key)}`);
  }
}

function targetsForKeys(slug: string, keys: string[]): ReviewTarget[] {
  const out: ReviewTarget[] = [];
  const seen = new Set<string>();
  for (const raw of keys) {
    const canonical = PAGE_KEY_ALIASES[raw.trim().toLowerCase()];
    if (!canonical) {
      console.warn(`[capture-review] unknown review page key ${JSON.stringify(raw)} for ${slug}; skipped`);
      continue;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(targetForKey(slug, canonical));
  }
  return out;
}

/** True when the org's preview data environment is marked seeded in the Builder DB. */
function isSeeded(slug: string): boolean {
  runMigrations();
  const org = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as { id: number } | undefined;
  if (!org) return false;
  const row = getDb()
    .prepare("SELECT id FROM preview_data_environments WHERE organization_id = ? AND status = 'seeded' LIMIT 1")
    .get(org.id) as { id: number } | undefined;
  return !!row;
}

/**
 * The default review set (dashboard, my-tasks, reports, first seeded
 * list, settings) with paths built from the seeded ids. A slug with no
 * seeded preview data yields [] plus a logged warning — the capture
 * stage then fails with a clear error instead of shooting blank pages.
 */
export function defaultReviewTargets(slug: string): ReviewTarget[] {
  if (!isSeeded(slug)) {
    console.warn(`[capture-review] no seeded preview data for ${slug}; default review targets unavailable`);
    return [];
  }
  return targetsForKeys(slug, [...DEFAULT_REVIEW_PAGE_KEYS]);
}

/**
 * Resolve the capture set for one iteration: a non-empty contract
 * `affectedPages` REPLACES the defaults (unknown keys skipped with a
 * warning — the warning is logged here; the pipeline stage artifact
 * records the resolution outcome in Task 10). Null/empty falls back
 * to {@link defaultReviewTargets}.
 */
export function resolveReviewTargets(contract: TaskContract | null, slug: string): ReviewTarget[] {
  const pages = (contract?.affectedPages ?? []).filter((p) => typeof p === "string" && p.trim().length > 0);
  if (pages.length === 0) return defaultReviewTargets(slug);
  return targetsForKeys(slug, pages);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function pushUnique(out: string[], seen: Set<string>, value: unknown): void {
  const raw = asString(value);
  if (!raw) return;
  const key = raw.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  out.push(raw);
}

function collectNavEntries(value: unknown, out: string[], seen: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectNavEntries(item, out, seen);
    return;
  }
  if (typeof value === "string") {
    pushUnique(out, seen, value);
    return;
  }
  if (!isRecord(value)) return;
  const entity = value.entityKey ?? value.entity_key ?? value.entity ?? value.entityId ?? value.entity_id;
  if (entity !== undefined) {
    if (isRecord(entity)) {
      collectEntityRef(entity, out, seen);
    } else {
      pushUnique(out, seen, entity);
    }
  } else if (value.type === "entity" || value.kind === "entity" || value.route === "list") {
    pushUnique(out, seen, value.key ?? value.slug ?? value.id ?? value.name);
  }
  if (Array.isArray(value.items)) collectNavEntries(value.items, out, seen);
  if (Array.isArray(value.children)) collectNavEntries(value.children, out, seen);
}

function collectEntityRef(item: unknown, out: string[], seen: Set<string>): void {
  if (typeof item === "string") {
    pushUnique(out, seen, item);
    return;
  }
  if (!isRecord(item)) return;
  const key = item.key ?? item.entityKey ?? item.entity_key ?? item.slug ?? item.id;
  if (key !== undefined) {
    pushUnique(out, seen, key);
    return;
  }
  pushUnique(out, seen, item.name);
}

function collectEntityKeys(value: unknown, out: string[], seen: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectEntityRef(item, out, seen);
    return;
  }
  if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      // A record keyed by entity key: value is the entity definition.
      if (isRecord(item)) pushUnique(out, seen, key);
    }
  }
}

function navContainerCandidates(spec: Record<string, unknown>): unknown[] {
  const app = isRecord(spec.app) ? spec.app : null;
  const ui = isRecord(spec.ui) ? spec.ui : null;
  const layout = isRecord(spec.layout) ? spec.layout : null;
  const navigation = spec.navigation ?? spec.nav ?? app?.navigation ?? app?.nav ?? ui?.navigation ?? ui?.nav ?? layout?.navigation ?? layout?.nav;
  const dashboard = isRecord(spec.dashboard) ? spec.dashboard : null;
  const appDashboard = app && isRecord(app.dashboard) ? app.dashboard : null;
  if (isRecord(navigation)) {
    return [navigation.items ?? navigation.entries ?? navigation.links ?? navigation];
  }
  if (navigation !== undefined) return [navigation];
  return [dashboard?.entities ?? dashboard?.items ?? appDashboard?.entities ?? appDashboard?.items];
}

function entityContainerCandidates(spec: Record<string, unknown>): unknown[] {
  const app = isRecord(spec.app) ? spec.app : null;
  const dataModel = spec.dataModel ?? spec.data_model ?? app?.dataModel ?? app?.data_model;
  const schema = spec.schema ?? app?.schema;
  const list: unknown[] = [];
  if (spec.entities !== undefined) list.push(spec.entities);
  if (isRecord(dataModel) && dataModel.entities !== undefined) list.push(dataModel.entities);
  if (isRecord(schema) && schema.entities !== undefined) list.push(schema.entities);
  return list;
}

function entityKeysFromSpec(spec: unknown): string[] {
  if (!isRecord(spec)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of navContainerCandidates(spec)) {
    collectNavEntries(candidate, out, seen);
  }
  for (const candidate of entityContainerCandidates(spec)) {
    collectEntityKeys(candidate, out, seen);
  }
  return out;
}

function readWorktreeSpec(worktree: string): AppSpec | null {
  try {
    const raw = readFileSync(join(worktree, "app-spec", "app.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const validated = validateAppSpec(parsed);
    return validated.ok ? validated.spec : null;
  } catch {
    return null;
  }
}

/**
 * Derive review targets from an App Spec v1 document: the app
 * dashboard/landing (`/orgs/<orgId>/app`) plus one list page per
 * navigation entity (`/orgs/<orgId>/app/<entityKey>`) using the seeded
 * preview org UUID. Viewports are handled by captureReviewSet (every
 * target at desktop + mobile). Returns [] for an absent/invalid spec so
 * callers fall back to the contract/default target resolution.
 */
export function resolveAppSpecReviewTargets(
  worktree: string | null | undefined,
  slug: string,
  spec: AppSpec | unknown
): ReviewTarget[] {
  let effective: unknown = spec;
  if (effective === null || effective === undefined) {
    if (!worktree || !existsSync(worktree)) return [];
    effective = readWorktreeSpec(worktree);
    if (!effective) return [];
  }
  if (!isRecord(effective)) return [];
  const orgId = seededOrgId(slug);
  const targets: ReviewTarget[] = [{ key: "dashboard", path: `/orgs/${orgId}/app` }];
  const keys = entityKeysFromSpec(effective);
  for (const entityKey of keys) {
    const safeKey = entityKey.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "entity";
    targets.push({
      key: `entity-${safeKey}`,
      path: `/orgs/${orgId}/app/${encodeURIComponent(entityKey)}`,
    });
  }
  return targets;
}

/** Browser-facing preview base URL for one org (proxy port aware, same rule as scripts/proxy.ts). */
export function reviewPreviewBaseUrl(slug: string): string {
  const port = process.env.BUILDER_PROXY_PORT ?? "4000";
  return `http://${previewHostFor(slug)}:${port}`;
}

// ---------------------------------------------------------------------------
// Browser abstraction (structural subset of Playwright; tests inject fakes
// in the worker/screenshots.test.ts pattern).

export interface ReviewPage {
  goto(
    url: string,
    opts?: { waitUntil?: "domcontentloaded" | "load" | "networkidle" | "commit"; timeout?: number }
  ): Promise<unknown>;
  screenshot(opts?: { timeout?: number }): Promise<Buffer>;
  fill(selector: string, value: string): Promise<void>;
  click(selector: string): Promise<void>;
  waitForURL(predicate: (url: URL) => boolean, opts?: { timeout?: number }): Promise<unknown>;
  setViewportSize(viewport: { width: number; height: number }): Promise<void>;
  url(): string;
  /** Optional so minimal test fakes stay compatible; required for truthful capture in practice. */
  waitForFunction?(
    fn: string | ((arg: unknown) => unknown),
    arg?: unknown,
    opts?: { timeout?: number; polling?: number }
  ): Promise<unknown>;
  /** Optional readiness/load-state hook (real Playwright pages provide it). */
  waitForLoadState?(state?: "load" | "domcontentloaded" | "networkidle", opts?: { timeout?: number }): Promise<unknown>;
  /** Optional event subscription hooks used to collect console/pageerror/requestfailed evidence. */
  on?(event: string, handler: (...args: unknown[]) => void): unknown;
  off?(event: string, handler: (...args: unknown[]) => void): unknown;
  /** Optional page-level evaluation hook. */
  evaluate?<T = unknown>(fn: string | ((arg: unknown) => T), arg?: unknown): Promise<T>;
  /** Optional page cleanup hook. */
  close?(): Promise<unknown>;
}

export interface ReviewContext {
  newPage(): Promise<ReviewPage>;
  close(): Promise<unknown>;
}

export interface ReviewBrowser {
  newContext(opts: {
    viewport?: { width: number; height: number };
    extraHTTPHeaders?: Record<string, string>;
  }): Promise<ReviewContext>;
  close(): Promise<unknown>;
}

export type ReviewBrowserFactory = () => Promise<ReviewBrowser>;

// ---------------------------------------------------------------------------
// Capture tuning (env-configurable, read per call so tests can adjust).

export interface CaptureTuning {
  gotoTimeoutMs: number;
  readinessTimeoutMs: number;
  loginTimeoutMs: number;
  settleMs: number;
  retries: number;
  retryBackoffMs: number;
  concurrency: number;
  screenshotTimeoutMs: number;
}

function envInt(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

/** Resolve capture timeouts/retries/concurrency from the environment with safe defaults. */
export function captureTuning(): CaptureTuning {
  return {
    gotoTimeoutMs: envInt("REVIEW_CAPTURE_GOTO_TIMEOUT_MS", 45_000, 1),
    readinessTimeoutMs: envInt("REVIEW_CAPTURE_READINESS_TIMEOUT_MS", 20_000, 1),
    loginTimeoutMs: envInt("REVIEW_CAPTURE_LOGIN_TIMEOUT_MS", 20_000, 1),
    settleMs: envInt("REVIEW_CAPTURE_SETTLE_MS", 300),
    retries: envInt("REVIEW_CAPTURE_RETRIES", 2),
    retryBackoffMs: envInt("REVIEW_CAPTURE_RETRY_BACKOFF_MS", 500),
    concurrency: envInt("REVIEW_CAPTURE_CONCURRENCY", 3, 1),
    screenshotTimeoutMs: envInt("REVIEW_CAPTURE_SCREENSHOT_TIMEOUT_MS", 30_000, 1),
  };
}

// ---------------------------------------------------------------------------
// Capture evidence (written next to the attempt's screenshots).

export interface CaptureConsoleEntry {
  type: string;
  text: string;
}

export interface CaptureFailedRequest {
  url: string;
  method?: string;
  resourceType?: string;
  failure?: string;
}

export interface CapturePageTiming {
  startedAt: string;
  navigationMs: number;
  readinessMs: number;
  settleMs: number;
  screenshotMs: number;
  totalMs: number;
}

export interface CapturePageEvidence {
  target: string;
  path: string;
  url: string;
  finalUrl?: string;
  /** HTTP status of the navigation response when the browser exposes it. */
  httpStatus?: number;
  viewport: { width: number; height: number };
  status: "ok" | "failed";
  ready: boolean;
  attempts: number;
  timing: CapturePageTiming;
  console: CaptureConsoleEntry[];
  pageErrors: string[];
  failedRequests: CaptureFailedRequest[];
  /** Structured rendered-page snapshot used by deterministic acceptance checks. */
  snapshot?: CapturePageSnapshot;
  /** Non-fatal snapshot extraction failure (acceptance checks fail closed on missing snapshots). */
  snapshotError?: string;
  screenshot?: string;
  error?: string;
  /** True when the page failed readiness/loading-state confirmation. */
  readinessFailure?: boolean;
}

export interface CaptureEvidenceFile {
  slug: string;
  versionId: number;
  attempt: number;
  capturedAt: string;
  baseUrl: string;
  pages: CapturePageEvidence[];
}

const MAX_EVIDENCE_EVENTS = 200;
const EVIDENCE_FILENAME = "evidence.json";

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function attachEvidence(page: ReviewPage, ev: CapturePageEvidence): void {
  if (typeof page.on !== "function") return;
  page.on("console", (raw) => {
    if (ev.console.length >= MAX_EVIDENCE_EVENTS) return;
    try {
      const msg = raw as { type?: () => string; text?: () => string } | null;
      const type = typeof msg?.type === "function" ? msg.type() : "log";
      const text = typeof msg?.text === "function" ? msg.text() : String(raw);
      ev.console.push({ type: String(type), text: String(text).slice(0, 1000) });
    } catch {
      ev.console.push({ type: "log", text: String(raw).slice(0, 1000) });
    }
  });
  page.on("pageerror", (raw) => {
    if (ev.pageErrors.length >= MAX_EVIDENCE_EVENTS) return;
    let message: string;
    if (raw instanceof Error) message = raw.message;
    else if (raw && typeof raw === "object" && typeof (raw as { message?: unknown }).message === "string") {
      message = (raw as { message: string }).message;
    } else {
      message = String(raw);
    }
    ev.pageErrors.push(message.slice(0, 1000));
  });
  page.on("requestfailed", (raw) => {
    if (ev.failedRequests.length >= MAX_EVIDENCE_EVENTS) return;
    try {
      const req = raw as {
        url?: () => string;
        method?: () => string;
        resourceType?: () => string;
        failure?: () => { errorText?: string } | null;
      } | null;
      const entry: CaptureFailedRequest = {
        url: typeof req?.url === "function" ? String(req.url()) : String(raw),
      };
      if (typeof req?.method === "function") entry.method = String(req.method());
      if (typeof req?.resourceType === "function") entry.resourceType = String(req.resourceType());
      if (typeof req?.failure === "function") entry.failure = req.failure()?.errorText ?? "request failed";
      ev.failedRequests.push(entry);
    } catch {
      ev.failedRequests.push({ url: String(raw) });
    }
  });
}

/**
 * Expression polled by Playwright (or the fake page) to confirm a route is
 * truthfully ready to screenshot: document parsed, the org-shell/global
 * loading indicators are gone, and no busy/loading markers remain. Does NOT
 * depend on networkidle (SSE/long-lived requests would hang it).
 */
export const CAPTURE_READINESS_EXPRESSION = `(() => {
  if (typeof document === "undefined") return false;
  if (document.readyState === "loading") return false;
  const body = document.body;
  const text = body ? (body.innerText || body.textContent || "") : "";
  if (/loading\\s+organization/i.test(text)) return false;
  if (document.querySelector('[aria-busy="true"]')) return false;
  if (document.querySelector('[data-loading]')) return false;
  return true;
})()`;

/**
 * Browser expression that extracts a structured, serializable snapshot of the
 * rendered page (body text, tables, selects/options, links, headings, tabs,
 * labels, record nodes). Deterministic acceptance checks consume this instead
 * of relying on the LLM to notice stale rows/options/status UI in screenshots.
 */
export const CAPTURE_SNAPSHOT_EXPRESSION = `(() => {
  if (typeof document === "undefined") return null;
  const norm = (value) => String(value == null ? "" : value).replace(/\\s+/g, " ").trim();
  const limit = (value, max) => value.length > max ? value.slice(0, max) : value;
  const body = document.body;
  const text = limit(body ? (body.innerText || body.textContent || "") : "", 200000);
  const labelFor = (el) => {
    try {
      if (el.labels && el.labels.length) {
        return Array.from(el.labels).map((label) => norm(label.innerText || label.textContent)).filter(Boolean).join(" ");
      }
    } catch (err) {}
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria) return norm(aria);
    const name = el.getAttribute && el.getAttribute("name");
    return norm(name || "");
  };
  const tables = [];
  for (const table of Array.from(document.querySelectorAll("table")).slice(0, 20)) {
    const headers = Array.from(table.querySelectorAll("thead th")).map((th) => norm(th.innerText || th.textContent));
    let rows = Array.from(table.querySelectorAll("tbody tr"));
    if (rows.length === 0) {
      rows = Array.from(table.querySelectorAll("tr")).filter((row) => !row.closest("thead"));
    }
    const cells = rows.slice(0, 500).map((row) =>
      Array.from(row.querySelectorAll("td")).map((cell) => norm(cell.innerText || cell.textContent))
    );
    tables.push({ label: norm(table.getAttribute("aria-label") || ""), headers, rows: cells });
  }
  const selects = Array.from(document.querySelectorAll("select")).slice(0, 80).map((select) => ({
    label: labelFor(select),
    name: norm(select.getAttribute("name") || ""),
    value: String(select.value == null ? "" : select.value),
    options: Array.from(select.options || []).slice(0, 200).map((option) => ({
      value: String(option.value == null ? "" : option.value),
      text: norm(option.textContent || option.innerText || ""),
    })),
  }));
  const links = Array.from(document.querySelectorAll("a[href]")).slice(0, 300).map((link) => ({
    text: norm(link.innerText || link.textContent || ""),
    href: link.getAttribute("href") || "",
  })).filter((link) => link.text || link.href);
  const headings = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6")).slice(0, 100)
    .map((heading) => norm(heading.innerText || heading.textContent)).filter(Boolean);
  const tabs = Array.from(document.querySelectorAll('[role="tab"]')).slice(0, 50).map((tab) => ({
    text: norm(tab.innerText || tab.textContent),
    selected: tab.getAttribute("aria-selected") === "true",
  })).filter((tab) => tab.text);
  const labels = Array.from(document.querySelectorAll("label")).slice(0, 200)
    .map((label) => norm(label.innerText || label.textContent)).filter(Boolean);
  const recordNodes = Array.from(document.querySelectorAll('[data-testid="app-record-row"]')).slice(0, 500).map((node) => ({
    tag: node.tagName ? node.tagName.toLowerCase() : "",
    text: limit(norm(node.innerText || node.textContent || ""), 4000),
  })).filter((node) => node.text);
  return { text, headings, tables, selects, links, tabs, labels, recordNodes };
})()`;

function navigationResponseStatus(response: unknown): number | null {
  if (response === null || response === undefined) return null;
  if (typeof response === "number" && Number.isFinite(response)) return response;
  if (typeof response !== "object") return null;
  const candidate = response as { status?: unknown };
  if (typeof candidate.status === "number" && Number.isFinite(candidate.status)) return candidate.status;
  if (typeof candidate.status === "function") {
    try {
      const value = (candidate.status as () => unknown)();
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }
  return null;
}

async function waitForReadiness(
  page: ReviewPage,
  timeoutMs: number,
  settleMs: number
): Promise<{ readinessMs: number; settleMs: number }> {
  if (typeof page.waitForFunction !== "function") {
    throw new Error("cannot confirm page readiness: page.waitForFunction is unavailable (fail-closed)");
  }
  const started = Date.now();
  await page.waitForFunction(CAPTURE_READINESS_EXPRESSION, undefined, { timeout: timeoutMs, polling: 100 });
  const readyAt = Date.now();
  const effectiveSettle = settleMs;
  if (effectiveSettle > 0) await sleep(effectiveSettle);
  // Re-check after the settle window so a late hydration re-mount that puts a
  // loading shell back on screen is caught before the screenshot.
  await page.waitForFunction(CAPTURE_READINESS_EXPRESSION, undefined, { timeout: timeoutMs, polling: 100 });
  return { readinessMs: readyAt - started, settleMs: Date.now() - readyAt };
}

class FatalCaptureError extends Error {}

/** Playwright's browser cache root (mirrors PLAYWRIGHT_BROWSERS_PATH handling). */
export function playwrightCacheDir(): string {
  return process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), ".cache", "ms-playwright");
}

/**
 * Newest installed chromium executable under a Playwright cache dir
 * (headless shell preferred at equal version), or null when the cache
 * holds none. Exists because the pinned Playwright driver can expect a
 * chromium revision newer than the cache on this host (Task 1 spike):
 * the real factory falls back to the newest installed build instead of
 * silently skipping capture.
 */
export function findInstalledChromium(cacheDir: string = playwrightCacheDir()): string | null {
  let entries: string[];
  try {
    entries = readdirSync(cacheDir);
  } catch {
    return null;
  }
  const candidates: { version: number; shell: boolean; path: string }[] = [];
  for (const entry of entries) {
    const shell = /^chromium_headless_shell-(\d+)$/.exec(entry);
    if (shell) {
      candidates.push({
        version: Number(shell[1]),
        shell: true,
        path: join(cacheDir, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
      });
      continue;
    }
    const full = /^chromium-(\d+)$/.exec(entry);
    if (full) {
      candidates.push({
        version: Number(full[1]),
        shell: false,
        path: join(cacheDir, entry, "chrome-linux64", "chrome"),
      });
    }
  }
  const usable = candidates
    .filter((c) => existsSync(c.path))
    .sort((a, b) => b.version - a.version || (a.shell === b.shell ? 0 : a.shell ? -1 : 1));
  return usable[0]?.path ?? null;
}

async function defaultBrowserFactory(): Promise<ReviewBrowser> {
  const { chromium } = await import("playwright");
  const expected = chromium.executablePath();
  const attempts: string[] = [];
  const tryLaunch = async (opts?: { executablePath: string }): Promise<ReviewBrowser | null> => {
    try {
      return (await chromium.launch(opts)) as unknown as ReviewBrowser;
    } catch (err) {
      attempts.push(`${opts?.executablePath ?? expected}: ${(err as Error).message}`);
      return null;
    }
  };
  if (existsSync(expected)) {
    const browser = await tryLaunch();
    if (browser) return browser;
  }
  const installed = findInstalledChromium();
  if (installed && installed !== expected) {
    const browser = await tryLaunch({ executablePath: installed });
    if (browser) return browser;
  }
  throw new Error(
    `playwright chromium unavailable for review capture (expected ${expected}, cache ${playwrightCacheDir()}); ` +
      `install it (npx playwright install chromium) or fix PLAYWRIGHT_BROWSERS_PATH. Attempts: ${attempts.join("; ") || "none"}`
  );
}

/**
 * First seeded user's email for `slug` (the unit login uses). Derived
 * from the org's stored business profile via the same seed plan that
 * seeded the preview DB; falls back to the canonical SEED_USER_EMAIL
 * when the org/profile is unknown.
 */
function seededLoginEmail(slug: string): string {
  try {
    const profile = getOrganization(slug)?.project?.profile;
    if (profile && typeof profile.businessName === "string" && profile.businessName.trim().length > 0 && profile.businessType) {
      const email = buildSeedPlan(slug, profile).users[0]?.email;
      if (email) return email;
    }
  } catch {
    // Fall through to the canonical seeded user below.
  }
  return SEED_USER_EMAIL;
}

/**
 * Seeded dev login on the preview host: goto /login, fill the first
 * seeded user's email + the dev password, submit, and wait until the
 * app navigates away from /login. Any failure throws
 * `capture login failed for <slug>` — the caller must not proceed to
 * screenshots unauthenticated.
 */
async function seededLogin(page: ReviewPage, slug: string, tuning: CaptureTuning = captureTuning()): Promise<void> {
  try {
    await page.goto(`${reviewPreviewBaseUrl(slug)}/login`, {
      waitUntil: "domcontentloaded",
      timeout: tuning.gotoTimeoutMs,
    });
    await page.fill('input[type="email"]', seededLoginEmail(slug));
    await page.fill('input[type="password"]', SEED_DEV_PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForURL((url) => url.pathname !== "/login", { timeout: tuning.loginTimeoutMs });
  } catch (err) {
    throw new Error(`capture login failed for ${slug}: ${(err as Error).message ?? String(err)}`);
  }
}

export interface CaptureReviewSetOptions {
  slug: string;
  versionId: number;
  attempt: number;
  targets: ReviewTarget[];
  /** Per-version candidate token (sent as `x-veyra-candidate`). */
  token: string;
  /** Injectable browser (tests substitute a recording fake). */
  browserFactory?: ReviewBrowserFactory;
  /** Injectable login (default: seeded dev login on the preview host). */
  login?: (page: ReviewPage) => Promise<void>;
}

function safeFileKey(key: string): string {
  const cleaned = key.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^\.+/, "");
  return cleaned.length > 0 ? cleaned : "page";
}

/**
 * Capture the full review set for one staged candidate version:
 * authenticated seeded login in ONE browser context carrying
 * `x-veyra-candidate: <token>`, every target at both DEFAULT_VIEWPORTS
 * on the real preview host, written to
 * `data/reviews/<versionId>/attempt-<n>/<key>-<w>x<h>.png` and recorded
 * as `kind='candidate'` rows. Returns the written paths (target-major:
 * per target, desktop then mobile). Re-running the same
 * version+attempt first clears that attempt's candidate rows, so a
 * resumed capture stage never duplicates rows.
 */
export async function captureReviewSet(opts: CaptureReviewSetOptions): Promise<string[]> {
  if (!opts.slug || opts.slug.trim().length === 0) {
    throw new Error("captureReviewSet: slug must not be empty");
  }
  if (!opts.token || opts.token.trim().length === 0) {
    throw new Error(
      `captureReviewSet: missing candidate token for ${opts.slug} (version ${opts.versionId}); refusing to capture without candidate routing`
    );
  }
  if (!opts.targets || opts.targets.length === 0) {
    throw new Error(
      `no review targets for ${opts.slug} (version ${opts.versionId}): capture stage cannot run without pages (missing seed or unresolved affectedPages)`
    );
  }
  runMigrations();
  const version = getDb().prepare("SELECT id FROM preview_versions WHERE id = ?").get(opts.versionId) as
    | { id: number }
    | undefined;
  if (!version) {
    throw new Error(
      `unknown preview version ${opts.versionId} for ${opts.slug}: cannot record review captures against a version that does not exist`
    );
  }
  // Resume idempotency: a rerun of this attempt replaces its prior rows
  // (the PNG files below are overwritten at the same paths).
  getDb()
    .prepare("DELETE FROM review_captures WHERE version_id = ? AND attempt = ? AND kind = 'candidate'")
    .run(opts.versionId, opts.attempt);

  const base = reviewPreviewBaseUrl(opts.slug);
  const tuning = captureTuning();
  const browser = await (opts.browserFactory ?? defaultBrowserFactory)();
  const dir = join(dataDir(), "reviews", String(opts.versionId), `attempt-${opts.attempt}`);
  mkdirSync(dir, { recursive: true });
  const jobs: { target: ReviewTarget; viewport: { width: number; height: number } }[] = [];
  for (const target of opts.targets) {
    for (const viewport of DEFAULT_VIEWPORTS) {
      jobs.push({ target, viewport: { width: viewport.width, height: viewport.height } });
    }
  }
  const evidenceByJob: (CapturePageEvidence | undefined)[] = new Array(jobs.length);

  interface CapturedShot {
    target: ReviewTarget;
    viewport: { width: number; height: number };
    png: Buffer;
  }

  async function captureOne(
    context: ReviewContext,
    job: { target: ReviewTarget; viewport: { width: number; height: number } },
    jobIndex: number
  ): Promise<CapturedShot> {
    const { target, viewport } = job;
    const urlPath = target.path.startsWith("/") ? target.path : `/${target.path}`;
    const url = `${base}${urlPath}`;
    const startedAt = Date.now();
    const ev: CapturePageEvidence = {
      target: target.key,
      path: target.path,
      url,
      viewport: { ...viewport },
      status: "failed",
      ready: false,
      attempts: 0,
      timing: {
        startedAt: new Date(startedAt).toISOString(),
        navigationMs: 0,
        readinessMs: 0,
        settleMs: 0,
        screenshotMs: 0,
        totalMs: 0,
      },
      console: [],
      pageErrors: [],
      failedRequests: [],
    };
    evidenceByJob[jobIndex] = ev;
    let page: ReviewPage | undefined;
    try {
      page = await context.newPage();
      attachEvidence(page, ev);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });

      let lastError: Error | null = null;
      for (let attempt = 0; attempt <= tuning.retries; attempt++) {
        ev.attempts = attempt + 1;
        ev.ready = false;
        ev.readinessFailure = false;
        ev.snapshot = undefined;
        ev.snapshotError = undefined;
        try {
          const navStart = Date.now();
          const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: tuning.gotoTimeoutMs });
          const httpStatus = navigationResponseStatus(response);
          if (httpStatus !== null) ev.httpStatus = httpStatus;
          ev.timing.navigationMs += Date.now() - navStart;
          const finalUrl = page.url();
          ev.finalUrl = finalUrl;
          const finalPathname = new URL(finalUrl).pathname.replace(/\/+$/, "") || "/";
          if (finalPathname === "/login") {
            throw new FatalCaptureError(
              `capture target ${target.key} redirected to /login for ${opts.slug} (version ${opts.versionId} attempt ${opts.attempt}); refusing to record an unauthenticated screenshot`
            );
          }
          if (typeof page.waitForLoadState === "function") {
            // DOM readiness already gated by goto; this is a no-op safety net
            // for pages whose goto ignored waitUntil.
            await page.waitForLoadState("domcontentloaded", { timeout: tuning.gotoTimeoutMs });
          }
          let readyInfo: { readinessMs: number; settleMs: number };
          try {
            readyInfo = await waitForReadiness(page, tuning.readinessTimeoutMs, tuning.settleMs);
          } catch (err) {
            ev.readinessFailure = true;
            throw new Error(
              `capture readiness timeout for ${target.key} at ${viewport.width}x${viewport.height} ` +
                `(${opts.slug} version ${opts.versionId} attempt ${opts.attempt}): page did not settle out of its loading state ` +
                `within ${tuning.readinessTimeoutMs}ms: ${(err as Error).message ?? String(err)}`
            );
          }
          ev.timing.readinessMs += readyInfo.readinessMs;
          ev.timing.settleMs += readyInfo.settleMs;
          if (typeof page.evaluate === "function") {
            try {
              const raw = await page.evaluate(CAPTURE_SNAPSHOT_EXPRESSION);
              const snapshot = normalizePageSnapshot(raw);
              if (snapshot) ev.snapshot = snapshot;
              else ev.snapshotError = "page snapshot evaluation returned no content";
            } catch (err) {
              ev.snapshotError = `page snapshot evaluation failed: ${(err as Error).message ?? String(err)}`;
            }
          }
          const shotStart = Date.now();
          const png = await page.screenshot({ timeout: tuning.screenshotTimeoutMs });
          ev.timing.screenshotMs += Date.now() - shotStart;
          if (!png || png.length === 0) {
            throw new Error(
              `empty screenshot for ${target.key} at ${viewport.width}x${viewport.height} (${opts.slug} version ${opts.versionId} attempt ${opts.attempt})`
            );
          }
          ev.ready = true;
          ev.status = "ok";
          ev.error = undefined;
          ev.timing.totalMs = Date.now() - startedAt;
          return { target, viewport, png };
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err));
          ev.ready = false;
          if (err instanceof FatalCaptureError) break;
          if (attempt < tuning.retries) {
            await sleep(tuning.retryBackoffMs * (attempt + 1));
          }
        }
      }
      ev.status = "failed";
      ev.error = lastError?.message ?? "capture failed";
      ev.timing.totalMs = Date.now() - startedAt;
      throw lastError ?? new Error(`capture failed for ${target.key}`);
    } catch (err) {
      ev.status = "failed";
      ev.error = ev.error ?? (err instanceof Error ? err.message : String(err));
      ev.timing.totalMs = Date.now() - startedAt;
      throw err;
    } finally {
      ev.timing.totalMs = Date.now() - startedAt;
      if (page && typeof page.close === "function") {
        try {
          await page.close();
        } catch {
          // Page close is best-effort during cleanup; evidence is already recorded.
        }
      }
    }
  }

  const writeEvidence = (): string => {
    const evidence: CaptureEvidenceFile = {
      slug: opts.slug,
      versionId: opts.versionId,
      attempt: opts.attempt,
      capturedAt: new Date().toISOString(),
      baseUrl: base,
      pages: evidenceByJob.filter((e): e is CapturePageEvidence => !!e),
    };
    const evidencePath = join(dir, EVIDENCE_FILENAME);
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    return evidencePath;
  };

  try {
    const context = await browser.newContext({
      viewport: { ...DEFAULT_VIEWPORTS[0] },
      extraHTTPHeaders: { "x-veyra-candidate": opts.token },
    });
    try {
      const loginPage = await context.newPage();
      await (opts.login ?? ((page: ReviewPage) => seededLogin(page, opts.slug, tuning)))(loginPage);

      const captured: (CapturedShot | undefined)[] = new Array(jobs.length);
      const failures: (Error | undefined)[] = new Array(jobs.length);
      let failed = false;
      let nextJob = 0;
      const runners = Array.from({ length: Math.min(tuning.concurrency, jobs.length) }, async () => {
        while (!failed) {
          const index = nextJob++;
          if (index >= jobs.length) return;
          try {
            captured[index] = await captureOne(context, jobs[index], index);
          } catch (err) {
            failures[index] = err instanceof Error ? err : new Error(String(err));
            failed = true;
          }
        }
      });
      await Promise.all(runners);

      const firstFailureIndex = failures.findIndex((f) => !!f);
      if (firstFailureIndex >= 0) {
        writeEvidence();
        throw failures[firstFailureIndex];
      }

      const paths: string[] = [];
      for (let i = 0; i < jobs.length; i++) {
        const shot = captured[i];
        if (!shot) {
          writeEvidence();
          throw new Error(
            `capture produced no screenshot for ${jobs[i].target.key} at ${jobs[i].viewport.width}x${jobs[i].viewport.height}`
          );
        }
        const path = join(
          dir,
          `${safeFileKey(shot.target.key)}-${shot.viewport.width}x${shot.viewport.height}.png`
        );
        writeFileSync(path, shot.png);
        evidenceByJob[i]!.screenshot = path;
        recordCapture({
          versionId: opts.versionId,
          attempt: opts.attempt,
          kind: "candidate",
          pageKey: shot.target.key,
          viewport: { width: shot.viewport.width, height: shot.viewport.height },
          path,
          sha256: createHash("sha256").update(shot.png).digest("hex"),
        });
        paths.push(path);
      }
      writeEvidence();
      return paths;
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
