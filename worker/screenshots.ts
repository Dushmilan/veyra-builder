import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDb, runMigrations } from "../lib/db";
import { dataDir } from "../lib/git";
import { getFeedback, type FeedbackViewport } from "../lib/feedback";
import { route } from "./proxy";

/**
 * Task 8 screenshot worker: captures the preview page behind a feedback
 * item with Playwright and files it under `data/screenshots/`.
 *
 * Fidelity rules:
 * - Authenticated preview session: the caller passes a Playwright
 *   `storageState` (captured once via the seeded dev login), so the shot
 *   sees what a signed-in reviewer saw.
 * - Matching viewport: the feedback's own `viewport_json` wins; only items
 *   without one fall back to 1280x800.
 * - The URL defaults to the feedback's page on the CURRENT live preview
 *   (port resolved from the routing table), so re-shots track publishes.
 */

export const DEFAULT_VIEWPORT: FeedbackViewport = { width: 1280, height: 800 };

/** Where screenshots land: `data/screenshots/` (BUILDER_DATA_DIR-aware). */
export function screenshotsDir(): string {
  return join(dataDir(), "screenshots");
}

export interface ScreenshotPage {
  goto(url: string): Promise<unknown>;
  screenshot(): Promise<Buffer>;
}

export interface ScreenshotContext {
  newPage(): Promise<ScreenshotPage>;
  close(): Promise<unknown>;
}

export interface ScreenshotBrowser {
  newContext(opts: { viewport: FeedbackViewport; storageState?: string }): Promise<ScreenshotContext>;
  close(): Promise<unknown>;
}

export type BrowserFactory = () => Promise<ScreenshotBrowser>;

async function defaultBrowserFactory(): Promise<ScreenshotBrowser> {
  const { chromium } = await import("playwright");
  return (await chromium.launch()) as unknown as ScreenshotBrowser;
}

export interface CaptureScreenshotOptions {
  /** Override the URL (default: the feedback page on the live preview). */
  url?: string;
  /** Override the viewport (default: the feedback's own viewport_json). */
  viewport?: FeedbackViewport;
  /** Playwright storage-state path for the authenticated preview session. */
  storageState?: string;
  /** Injectable browser (tests substitute a recording fake). */
  browserFactory?: BrowserFactory;
  /** Injectable clock for deterministic file names in tests. */
  now?: () => number;
}

function parseViewport(raw: string | null): FeedbackViewport | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { width?: unknown; height?: unknown };
    if (typeof v.width === "number" && typeof v.height === "number") {
      return { width: Math.round(v.width), height: Math.round(v.height) };
    }
  } catch {
    // Malformed viewport JSON: caller falls back to the default.
  }
  return null;
}

/**
 * Absolute preview URL for a feedback item's page: the live route's web
 * port plus the stored page path. Throws when the org has no live route —
 * callers surface this instead of shooting a stale port.
 */
export function resolvePreviewUrl(feedbackId: number): string {
  const fb = getFeedback(feedbackId);
  if (!fb) throw new Error(`unknown feedback id ${feedbackId}`);
  const db = getDb();
  const env = db
    .prepare(
      `SELECT e.host AS host FROM preview_environments e WHERE e.id =
        (SELECT environment_id FROM preview_versions WHERE id = ?)`
    )
    .get(fb.preview_version_id) as { host: string } | undefined;
  if (!env) throw new Error(`unknown preview version ${fb.preview_version_id}`);
  const target = route(env.host);
  if (!target) throw new Error(`no live preview route for host ${JSON.stringify(env.host)}`);
  const page = fb.page.startsWith("/") ? fb.page : `/${fb.page}`;
  return `http://127.0.0.1:${target.webPort}${page}`;
}

/**
 * Capture the preview behind one feedback item and file it as a
 * `feedback_attachments` screenshot row. Returns the stored file path.
 */
export async function captureScreenshot(feedbackId: number, opts: CaptureScreenshotOptions = {}): Promise<string> {
  const fb = getFeedback(feedbackId);
  if (!fb) throw new Error(`unknown feedback id ${feedbackId}`);
  const url = opts.url ?? resolvePreviewUrl(feedbackId);
  const viewport = opts.viewport ?? parseViewport(fb.viewport_json) ?? DEFAULT_VIEWPORT;

  const browser = await (opts.browserFactory ?? defaultBrowserFactory)();
  try {
    const context = await browser.newContext({ viewport, storageState: opts.storageState });
    try {
      const page = await context.newPage();
      await page.goto(url);
      const png = await page.screenshot();
      const dir = screenshotsDir();
      mkdirSync(dir, { recursive: true });
      const stamp = opts.now?.() ?? Date.now();
      const path = join(dir, `fb-${feedbackId}-${stamp}.png`);
      writeFileSync(path, png);
      runMigrations();
      getDb()
        .prepare("INSERT INTO feedback_attachments (feedback_id, path, kind) VALUES (?, ?, 'screenshot')")
        .run(feedbackId, path);
      return path;
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}
