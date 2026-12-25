import { existsSync } from "node:fs";
import {
  runEvaluationTestPlan,
  type AppEvaluationReport,
  type EvaluationTestPlan,
  type EvaluatorPage,
} from "../lib/app-evaluator";
import { recordAppEvaluation, type AppEvaluationRow } from "../lib/learning/app-evaluation-store";
import { findInstalledChromium } from "./capture-review";

/**
 * Browser/Playwright adapter for the independent application evaluator.
 * Tests inject fake EvaluatorPage objects into `runEvaluationTestPlan`
 * directly; this module provides the real running-application path.
 */

export interface BrowserEvaluationOptions {
  headless?: boolean;
  executablePath?: string;
  storageState?: string;
  extraHTTPHeaders?: Record<string, string>;
  viewport?: { width: number; height: number };
  baseUrl?: string;
  versionId?: number | null;
  iterationId?: number | null;
  experienceId?: string | null;
  organizationId?: number | null;
  /** Optional deterministic login/setup executed once before plan steps. */
  onPageReady?: (page: EvaluatorPage) => Promise<void>;
  persist?: boolean;
  metadata?: Record<string, unknown>;
}

export async function runAppEvaluationInBrowser(
  plan: EvaluationTestPlan | unknown,
  opts: BrowserEvaluationOptions = {}
): Promise<{ report: AppEvaluationReport; stored: AppEvaluationRow | null }> {
  const { chromium } = await import("playwright");
  const executablePath =
    opts.executablePath ?? (existsSync(findInstalledChromium() ?? "") ? (findInstalledChromium() as string) : undefined);
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    browser = await chromium.launch({ headless: opts.headless !== false, ...(executablePath ? { executablePath } : {}) });
    const context = await browser.newContext({
      viewport: opts.viewport ?? { width: 1280, height: 900 },
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
      extraHTTPHeaders: opts.extraHTTPHeaders,
    });
    const page = await context.newPage();
    const adapter: EvaluatorPage = {
      goto: async (url, gotoOpts) => page.goto(url, gotoOpts),
      url: () => page.url(),
      fill: async (selector, value) => page.fill(selector, value),
      click: async (selector) => page.click(selector),
      setViewportSize: async (viewport) => page.setViewportSize(viewport),
      evaluate: async <T = unknown>(script: string) => (await page.evaluate(script)) as T,
      waitForURL: async (predicate, waitOpts) => page.waitForURL(predicate, waitOpts),
      waitForSelector: async (selector, waitOpts) => page.waitForSelector(selector, waitOpts),
      selectOption: async (selector, value) => {
        await page.selectOption(selector, value);
      },
    };
    if (opts.onPageReady) await opts.onPageReady(adapter);
    const report = await runEvaluationTestPlan(plan, adapter, {
      baseUrl: opts.baseUrl,
      versionId: opts.versionId ?? null,
      iterationId: opts.iterationId ?? null,
      experienceId: opts.experienceId ?? null,
      metadata: opts.metadata,
    });
    const stored =
      opts.persist === false
        ? null
        : recordAppEvaluation(report, {
            organizationId: opts.organizationId ?? null,
            experienceId: opts.experienceId ?? null,
          });
    return { report, stored };
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
}
