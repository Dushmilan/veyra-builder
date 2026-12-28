import type { Browser, BrowserContext, Locator, Page } from "playwright";
import type {
  BrowserAction,
  ScenarioActor,
  SemanticTarget,
  UiAssertion,
} from "./contracts";

export interface InteractionEvent {
  at: string;
  actorId: string;
  stepId: string;
  action: BrowserAction["type"] | "login" | "observe" | "screenshot" | "accessibility_audit";
  status: "ok" | "failed";
  url?: string;
  intent?: string;
  detail?: string;
}

export interface AccessibilityFinding {
  id: string;
  impact: string | null;
  help: string;
  nodeCount: number;
  targets: string[];
}

export interface AccessibilityAuditEvidence {
  tool: "axe-core";
  toolVersion: string;
  url: string;
  auditedAt: string;
  violations: AccessibilityFinding[];
  incomplete: AccessibilityFinding[];
  violationCount: number;
  incompleteCount: number;
  passCount: number;
}

export interface BrowserDiagnostics {
  consoleErrors: Array<{ at: string; text: string }>;
  failedRequests: Array<{ at: string; method: string; url: string; failure?: string; status?: number }>;
}

export interface BrowserActionOutcome {
  ok: boolean;
  error?: string;
  observation?: BrowserObservation;
}

export interface BrowserObservation {
  url: string;
  title: string;
  text: string;
  elements: Array<{ role: string; name: string; tag: string }>;
}

export interface BrowserActorSession {
  readonly actor: ScenarioActor;
  authenticate(): Promise<void>;
  perform(stepId: string, action: BrowserAction): Promise<BrowserActionOutcome>;
  checkUi(assertion: UiAssertion): Promise<{ passed: boolean; detail?: unknown }>;
  /** Optional automated accessibility evidence. Never a complete accessibility verdict. */
  auditAccessibility?(): Promise<AccessibilityAuditEvidence>;
  observe(): Promise<BrowserObservation>;
  screenshot(): Promise<Buffer>;
  events(): InteractionEvent[];
  diagnostics(): BrowserDiagnostics;
  close(): Promise<void>;
}

export interface BrowserActorSessionFactory {
  open(actor: ScenarioActor): Promise<BrowserActorSession>;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function firstVisible(candidates: Locator[], timeoutMs = 12_000): Promise<Locator> {
  let lastError: unknown = null;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const locator of candidates) {
      try {
        const count = await locator.count();
        for (let index = 0; index < Math.min(count, 5); index += 1) {
          const candidate = locator.nth(index);
          if (await candidate.isVisible().catch(() => false)) return candidate;
        }
      } catch (error) {
        lastError = error;
      }
    }
    if (Date.now() >= deadline) break;
    await sleep(100);
  }
  throw new Error(
    `no visible semantic target found${lastError instanceof Error ? `: ${lastError.message}` : ` within ${timeoutMs}ms`}`
  );
}

async function isVisibleNow(locator: Locator): Promise<boolean> {
  const count = await locator.count().catch(() => 0);
  for (let index = 0; index < Math.min(count, 5); index += 1) {
    if (await locator.nth(index).isVisible().catch(() => false)) return true;
  }
  return false;
}

async function waitForAnyVisible(locator: Locator, wantVisible: boolean, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const visible = await isVisibleNow(locator);
    if (visible === wantVisible) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

function targetCandidates(page: Page, target: SemanticTarget): Locator[] {
  const candidates: Locator[] = [];
  const name = target.name ?? target.text ?? target.label;
  if (target.role) {
    candidates.push(page.getByRole(target.role as Parameters<Page["getByRole"]>[0], name ? { name } : {}));
  }
  if (target.label) {
    // Prefer form controls labelled by the target; search/filter inputs often
    // carry aria-labels like "Search Customer options" that must not shadow a
    // relation select labelled "Customer *".
    candidates.push(page.getByRole("combobox", { name: target.label }));
    candidates.push(page.getByRole("textbox", { name: target.label }));
    candidates.push(page.getByRole("spinbutton", { name: target.label }));
    candidates.push(page.getByLabel(target.label, { exact: false }));
  }
  if (target.navigation) candidates.push(page.getByRole("link", { name: target.navigation }));
  if (target.text) candidates.push(page.getByText(target.text, { exact: false }));
  if (target.name) candidates.push(page.getByText(target.name, { exact: false }));
  if (candidates.length === 0) throw new Error("semantic target has no resolvable locator");
  return candidates;
}

async function resolve(page: Page, target: SemanticTarget): Promise<Locator> {
  return firstVisible(targetCandidates(page, target));
}

function safePageUrl(page: Page): string {
  try {
    const url = new URL(page.url());
    return `${url.origin}${url.pathname}`;
  } catch {
    return page.url();
  }
}

/**
 * Real Playwright executor. It uses accessible roles, names, labels and text
 * only; scenarios do not supply CSS selectors or implementation identifiers.
 */
export class PlaywrightActorSession implements BrowserActorSession {
  private readonly trace: InteractionEvent[] = [];
  private readonly consoleErrors: Array<{ at: string; text: string }> = [];
  private readonly failedRequests: Array<{
    at: string;
    method: string;
    url: string;
    failure?: string;
    status?: number;
  }> = [];
  private authenticated = false;

  constructor(
    private readonly page: Page,
    private readonly context: BrowserContext,
    readonly actor: ScenarioActor,
    private readonly authenticateFn?: (page: Page, actor: ScenarioActor) => Promise<void>
  ) {
    page.on("console", (message) => {
      if (message.type() === "error") {
        const text = message.text();
        // Playwright/Next can log request URLs; redact query strings and credentials.
        this.consoleErrors.push({ at: new Date().toISOString(), text: text.slice(0, 1000) });
      }
    });
    page.on("requestfailed", (request) => {
      let url = request.url();
      try {
        const parsed = new URL(url);
        url = `${parsed.origin}${parsed.pathname}`;
      } catch {
        // Keep unparseable URL as-is; it is useful failure evidence.
      }
      this.failedRequests.push({
        at: new Date().toISOString(),
        method: request.method(),
        url,
        failure: request.failure()?.errorText,
      });
    });
  }

  async authenticate(): Promise<void> {
    if (this.authenticated) return;
    if (!this.authenticateFn) {
      this.authenticated = true;
      return;
    }
    await this.authenticateFn(this.page, this.actor);
    this.authenticated = true;
    this.trace.push({
      at: new Date().toISOString(),
      actorId: this.actor.id,
      stepId: "_login",
      action: "login",
      status: "ok",
      url: safePageUrl(this.page),
    });
  }

  async perform(stepId: string, action: BrowserAction): Promise<BrowserActionOutcome> {
    const startedUrl = safePageUrl(this.page);
    try {
      if (action.type === "agent_task" || action.type === "attempt_operation") {
        return { ok: false, error: `action ${action.type} is handled by the verification runner` };
      }
      if (!this.authenticated) await this.authenticate();
      switch (action.type) {
        case "navigate": {
          if (action.target.path) {
            const target = new URL(action.target.path, startedUrl).toString();
            await this.page.goto(target, { waitUntil: "domcontentloaded", timeout: 15_000 });
          } else {
            const locator = await resolve(this.page, {
              navigation: action.target.navigation,
              ...action.target,
            });
            await Promise.all([
              this.page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => undefined),
              locator.click({ timeout: 10_000 }),
            ]);
          }
          await this.page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
          break;
        }
        case "fill": {
          const locator = await resolve(this.page, action.target);
          await locator.fill(String(action.value), { timeout: 10_000 });
          break;
        }
        case "select": {
          const locator = await resolve(this.page, action.target);
          try {
            await locator.selectOption({ label: String(action.value) }, { timeout: 15_000 });
          } catch {
            await locator.selectOption(String(action.value), { timeout: 15_000 });
          }
          break;
        }
        case "activate": {
          const locator = await resolve(this.page, action.target);
          await locator.click({ timeout: 10_000 });
          await this.page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => undefined);
          await this.page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
          break;
        }
      }
      const observation = await this.observe();
      this.trace.push({
        at: new Date().toISOString(),
        actorId: this.actor.id,
        stepId,
        action: action.type,
        status: "ok",
        url: observation.url,
      });
      return { ok: true, observation };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.trace.push({
        at: new Date().toISOString(),
        actorId: this.actor.id,
        stepId,
        action: action.type,
        status: "failed",
        url: safePageUrl(this.page),
        detail: message.slice(0, 1000),
      });
      return { ok: false, error: message.slice(0, 1000) };
    }
  }

  async checkUi(assertion: UiAssertion): Promise<{ passed: boolean; detail?: unknown }> {
    try {
      switch (assertion.kind) {
        case "visible_text": {
          const locator = this.page.getByText(assertion.text, { exact: false });
          const visible = await waitForAnyVisible(locator, true, 10_000);
          return visible
            ? { passed: true }
            : { passed: false, detail: { text: assertion.text, visible: false } };
        }
        case "hidden_text": {
          const locator = this.page.getByText(assertion.text, { exact: false });
          const hidden = await waitForAnyVisible(locator, false, 10_000);
          return hidden
            ? { passed: true }
            : { passed: false, detail: { text: assertion.text, visible: true } };
        }
        case "url_contains": {
          const deadline = Date.now() + 8_000;
          while (Date.now() < deadline && !this.page.url().includes(assertion.value)) await sleep(100);
          return { passed: this.page.url().includes(assertion.value), detail: { url: safePageUrl(this.page) } };
        }
        case "element_visible": {
          const locator = await resolve(this.page, assertion.target);
          const visible = await waitForAnyVisible(locator, true, 10_000);
          return { passed: visible, detail: { target: assertion.target } };
        }
        case "element_hidden": {
          const deadline = Date.now() + 10_000;
          let visible = true;
          for (;;) {
            const candidates = targetCandidates(this.page, assertion.target);
            visible = false;
            for (const candidate of candidates) {
              if (await isVisibleNow(candidate)) visible = true;
            }
            if (!visible || Date.now() >= deadline) break;
            await sleep(100);
          }
          return visible
            ? { passed: false, detail: { target: assertion.target, visible: true } }
            : { passed: true };
        }
      }
    } catch (error) {
      return { passed: false, detail: { error: error instanceof Error ? error.message : String(error) } };
    }
  }

  async auditAccessibility(): Promise<AccessibilityAuditEvidence> {
    const startedAt = new Date().toISOString();
    try {
      const { default: AxeBuilder } = await import("@axe-core/playwright");
      const results = await new AxeBuilder({ page: this.page }).analyze();
      const summarize = (items: typeof results.violations): AccessibilityFinding[] =>
        items.slice(0, 50).map((item) => ({
          id: item.id,
          impact: item.impact ?? null,
          help: item.help,
          nodeCount: item.nodes.length,
          targets: item.nodes.slice(0, 10).map((node) => node.target.map(String).join(" ")),
        }));
      const evidence: AccessibilityAuditEvidence = {
        tool: "axe-core",
        toolVersion: results.testEngine.version,
        url: safePageUrl(this.page),
        auditedAt: startedAt,
        violations: summarize(results.violations),
        incomplete: summarize(results.incomplete),
        violationCount: results.violations.length,
        incompleteCount: results.incomplete.length,
        passCount: results.passes.length,
      };
      this.trace.push({
        at: new Date().toISOString(),
        actorId: this.actor.id,
        stepId: "_accessibility",
        action: "accessibility_audit",
        status: "ok",
        url: evidence.url,
        detail: `violations=${evidence.violationCount} incomplete=${evidence.incompleteCount}`,
      });
      return evidence;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.trace.push({
        at: new Date().toISOString(),
        actorId: this.actor.id,
        stepId: "_accessibility",
        action: "accessibility_audit",
        status: "failed",
        url: safePageUrl(this.page),
        detail: message.slice(0, 1000),
      });
      throw error;
    }
  }

  async observe(): Promise<BrowserObservation> {
    const title = await this.page.title().catch(() => "");
    const text = await this.page
      .locator("body")
      .innerText({ timeout: 5_000 })
      .catch(() => "");
    const elements = await this.page
      .locator("a, button, input, select, textarea")
      .evaluateAll((nodes) =>
        nodes.slice(0, 80).map((node) => {
          const element = node as HTMLElement & {
            type?: string;
            getAttribute(name: string): string | null;
          };
          const tag = element.tagName.toLowerCase();
          const aria = element.getAttribute("aria-label");
          const label =
            aria ||
            (element as HTMLInputElement).labels?.[0]?.textContent ||
            element.textContent ||
            element.getAttribute("placeholder") ||
            "";
          const role =
            element.getAttribute("role") ||
            (tag === "a"
              ? "link"
              : tag === "button"
                ? "button"
                : tag === "select"
                  ? "combobox"
                  : tag === "input"
                    ? element.type === "submit"
                      ? "button"
                      : "textbox"
                    : tag);
          return { role, name: label.trim().slice(0, 120), tag };
        })
      )
      .catch(() => []);
    return {
      url: safePageUrl(this.page),
      title,
      text: text.slice(0, 4000),
      elements,
    };
  }

  async screenshot(): Promise<Buffer> {
    this.trace.push({
      at: new Date().toISOString(),
      actorId: this.actor.id,
      stepId: "_screenshot",
      action: "screenshot",
      status: "ok",
      url: safePageUrl(this.page),
    });
    return this.page.screenshot({ fullPage: false });
  }

  events(): InteractionEvent[] {
    return [...this.trace];
  }

  diagnostics(): BrowserDiagnostics {
    return {
      consoleErrors: [...this.consoleErrors],
      failedRequests: [...this.failedRequests],
    };
  }

  async close(): Promise<void> {
    await this.context.close().catch(() => undefined);
  }
}

export interface PlaywrightFactoryOptions {
  headless?: boolean;
  executablePath?: string;
  viewport?: { width: number; height: number };
  authenticate?: (page: Page, actor: ScenarioActor) => Promise<void>;
}

export class PlaywrightActorSessionFactory implements BrowserActorSessionFactory {
  private browser: Browser | null = null;
  private readonly sessions: PlaywrightActorSession[] = [];

  constructor(private readonly options: PlaywrightFactoryOptions = {}) {}

  private async getBrowser(): Promise<Browser> {
    if (this.browser) return this.browser;
    const { chromium } = await import("playwright");
    this.browser = await chromium.launch({
      headless: this.options.headless !== false,
      ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
    });
    return this.browser;
  }

  async open(actor: ScenarioActor): Promise<BrowserActorSession> {
    const browser = await this.getBrowser();
    const context = await browser.newContext({
      viewport: this.options.viewport ?? { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const session = new PlaywrightActorSession(page, context, actor, this.options.authenticate);
    this.sessions.push(session);
    return session;
  }

  async close(): Promise<void> {
    for (const session of this.sessions) await session.close();
    this.sessions.length = 0;
    if (this.browser) {
      await this.browser.close().catch(() => undefined);
      this.browser = null;
    }
  }
}
