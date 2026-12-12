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
 * - The URL defaults to the feedback's page on the PINNED version's proc
 *   (ports persisted per version at flip time), so the shot shows what the
 *   reporter saw even after later publishes flipped the live route
 *   elsewhere. Falls back to the live route only when the pinned version's
 *   ports are unavailable (pre-migration rows, stopped procs).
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
  /** Override the URL (default: the feedback page on the pinned version's proc). */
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
 * Absolute preview URL for a feedback item's page. The inbox labels the
 * PINNED submit-time version, so the capture targets that version's
 * persisted web port — never the live route, which may already serve a
 * newer version. Falls back to the live route only when the pinned
 * version's ports are unavailable (pre-migration rows, stopped procs);
 * throws when neither resolves instead of shooting a stale port.
 */
export function resolvePreviewUrl(feedbackId: number): string {
  const fb = getFeedback(feedbackId);
  if (!fb) throw new Error(`unknown feedback id ${feedbackId}`);
  const db = getDb();
  const version = db
    .prepare("SELECT environment_id, web_port FROM preview_versions WHERE id = ?")
    .get(fb.preview_version_id) as { environment_id: number; web_port: number | null } | undefined;
  if (!version) throw new Error(`unknown preview version ${fb.preview_version_id}`);
  const page = fb.page.startsWith("/") ? fb.page : `/${fb.page}`;
  if (version.web_port !== null && version.web_port !== undefined) {
    return `http://127.0.0.1:${version.web_port}${page}`;
  }
  const env = db
    .prepare("SELECT host FROM preview_environments WHERE id = ?")
    .get(version.environment_id) as { host: string } | undefined;
  if (!env) throw new Error(`unknown preview version ${fb.preview_version_id}`);
  const target = route(env.host);
  if (!target) throw new Error(`no live preview route for host ${JSON.stringify(env.host)}`);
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
