import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDb, runMigrations } from "../lib/db";
import { dataDir } from "../lib/git";
import type { TaskContract } from "../lib/contracts";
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

/** Browser-facing preview base URL for one org (proxy port aware, same rule as scripts/proxy.ts). */
export function reviewPreviewBaseUrl(slug: string): string {
  const port = process.env.BUILDER_PROXY_PORT ?? "4000";
  return `http://${previewHostFor(slug)}:${port}`;
}

// ---------------------------------------------------------------------------
// Browser abstraction (structural subset of Playwright; tests inject fakes
// in the worker/screenshots.test.ts pattern).

export interface ReviewPage {
  goto(url: string): Promise<unknown>;
  screenshot(): Promise<Buffer>;
  fill(selector: string, value: string): Promise<void>;
  click(selector: string): Promise<void>;
  waitForURL(predicate: (url: URL) => boolean, opts?: { timeout?: number }): Promise<unknown>;
  setViewportSize(viewport: { width: number; height: number }): Promise<void>;
  url(): string;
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
async function seededLogin(page: ReviewPage, slug: string): Promise<void> {
  try {
    await page.goto(`${reviewPreviewBaseUrl(slug)}/login`);
    await page.fill('input[type="email"]', seededLoginEmail(slug));
    await page.fill('input[type="password"]', SEED_DEV_PASSWORD);
    await page.click('button[type="submit"]');
    await page.waitForURL((url) => url.pathname !== "/login", { timeout: 15_000 });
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
  const browser = await (opts.browserFactory ?? defaultBrowserFactory)();
  const paths: string[] = [];
  try {
    const context = await browser.newContext({
      viewport: { ...DEFAULT_VIEWPORTS[0] },
      extraHTTPHeaders: { "x-veyra-candidate": opts.token },
    });
    try {
      const loginPage = await context.newPage();
      await (opts.login ?? ((page: ReviewPage) => seededLogin(page, opts.slug)))(loginPage);

      const dir = join(dataDir(), "reviews", String(opts.versionId), `attempt-${opts.attempt}`);
      mkdirSync(dir, { recursive: true });
      for (const target of opts.targets) {
        for (const viewport of DEFAULT_VIEWPORTS) {
          const page = await context.newPage();
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          const urlPath = target.path.startsWith("/") ? target.path : `/${target.path}`;
          await page.goto(`${base}${urlPath}`);
          const finalPathname = new URL(page.url()).pathname.replace(/\/+$/, "") || "/";
          if (finalPathname === "/login") {
            throw new Error(
              `capture target ${target.key} redirected to /login for ${opts.slug} (version ${opts.versionId} attempt ${opts.attempt}); refusing to record an unauthenticated screenshot`
            );
          }
          const png = await page.screenshot();
          if (!png || png.length === 0) {
            throw new Error(
              `empty screenshot for ${target.key} at ${viewport.width}x${viewport.height} (${opts.slug} version ${opts.versionId} attempt ${opts.attempt})`
            );
          }
          const path = join(dir, `${safeFileKey(target.key)}-${viewport.width}x${viewport.height}.png`);
          writeFileSync(path, png);
          recordCapture({
            versionId: opts.versionId,
            attempt: opts.attempt,
            kind: "candidate",
            pageKey: target.key,
            viewport: { width: viewport.width, height: viewport.height },
            path,
            sha256: createHash("sha256").update(png).digest("hex"),
          });
          paths.push(path);
        }
      }
      return paths;
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
