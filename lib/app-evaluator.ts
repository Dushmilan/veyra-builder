import { sha256Hex, canonicalJson } from "./learning/util";

/**
 * Independent application-level evaluator.
 *
 * A deterministic test plan describes initial state, ordered workflow steps,
 * expected outputs/state transitions, assertions and cleanup. The runner
 * executes steps through the running application (browser/API abstraction) or
 * injected test doubles; it never inspects generator source files for pass.
 */

export const APP_EVALUATOR_VERSION = "app-evaluator-1";
export const APP_TEST_PLAN_VERSION = 1;

export const EVALUATION_STEP_ACTIONS = [
  "goto",
  "expectUrl",
  "expectText",
  "expectNoText",
  "expectSelector",
  "expectHidden",
  "fill",
  "click",
  "select",
  "expectValue",
  "waitForSelector",
  "api",
  "setViewport",
  "evaluate",
] as const;

export type EvaluationStepAction = (typeof EVALUATION_STEP_ACTIONS)[number];

export interface EvaluationStep {
  action: EvaluationStepAction;
  label?: string;
  path?: string;
  url?: string;
  selector?: string;
  value?: string;
  text?: string;
  method?: string;
  body?: unknown;
  expectStatus?: number;
  expectJson?: unknown;
  script?: string;
  expect?: unknown;
  timeoutMs?: number;
  width?: number;
  height?: number;
}

export interface DbStateAssertion {
  label: string;
  query: string;
  expectRows: Array<Record<string, unknown>>;
}

export interface EvaluationTestPlan {
  version: 1;
  id: string;
  name: string;
  baseUrl: string;
  seedRows?: unknown[];
  steps: EvaluationStep[];
  expectedState?: Record<string, unknown>;
  stateProbe?: { method: string; path: string };
  /** Read-only SQL assertions executed against the org database after steps. */
  dbAssertions?: DbStateAssertion[];
  cleanup?: EvaluationStep[];
}

export interface EvaluatorPage {
  goto(url: string, opts?: { waitUntil?: "domcontentloaded" | "load" | "networkidle"; timeout?: number }): Promise<unknown>;
  url(): string;
  fill(selector: string, value: string): Promise<void>;
  click(selector: string): Promise<void>;
  setViewportSize(viewport: { width: number; height: number }): Promise<void>;
  evaluate<T = unknown>(script: string): Promise<T>;
  waitForURL?(predicate: (url: URL) => boolean, opts?: { timeout?: number }): Promise<unknown>;
  waitForSelector?(selector: string, opts?: { timeout?: number }): Promise<unknown>;
  selectOption?(selector: string, value: string): Promise<void>;
  close?(): Promise<unknown>;
}

export interface PlanValidationResult {
  ok: boolean;
  errors: string[];
  plan?: EvaluationTestPlan;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Strip SQL comments and quoted literals/identifiers so the read-only screen
 * checks keywords/separators only in actual SQL syntax. A value such as
 * 'update' or 'a;b' inside a string literal is data, not a write statement.
 */
function stripSqlNoise(query: string): string {
  let out = "";
  let i = 0;
  while (i < query.length) {
    const ch = query[i]!;
    const next = query[i + 1];
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < query.length && query[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < query.length && depth > 0) {
        if (query[i] === "/" && query[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (query[i] === "*" && query[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      i += 1;
      while (i < query.length) {
        if (query[i] === ch) {
          if (query[i + 1] === ch) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (ch === "'" && query[i] === "\\") i += 1;
        i += 1;
      }
      out += " '' ";
      continue;
    }
    if (ch === "$") {
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(query.slice(i));
      if (tag) {
        const delimiter = tag[0];
        const end = query.indexOf(delimiter, i + delimiter.length);
        i = end < 0 ? query.length : end + delimiter.length;
        out += " '' ";
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function validateStep(raw: unknown, label: string, errors: string[]): raw is EvaluationStep {
  if (!isRecord(raw)) {
    errors.push(`${label}: step must be an object`);
    return false;
  }
  const action = raw.action;
  if (typeof action !== "string" || !(EVALUATION_STEP_ACTIONS as readonly string[]).includes(action)) {
    errors.push(`${label}.action: unsupported action ${JSON.stringify(action)}`);
    return false;
  }
  const before = errors.length;
  switch (action as EvaluationStepAction) {
    case "goto":
    case "expectUrl":
      if (!nonEmptyString(raw.path) && !nonEmptyString(raw.url)) errors.push(`${label}: path or url is required`);
      break;
    case "expectText":
    case "expectNoText":
      if (!nonEmptyString(raw.text)) errors.push(`${label}.text: must be a non-empty string`);
      break;
    case "expectSelector":
    case "expectHidden":
    case "click":
    case "waitForSelector":
      if (!nonEmptyString(raw.selector)) errors.push(`${label}.selector: must be a non-empty string`);
      break;
    case "fill":
    case "select":
    case "expectValue":
      if (!nonEmptyString(raw.selector)) errors.push(`${label}.selector: must be a non-empty string`);
      if (typeof raw.value !== "string") errors.push(`${label}.value: must be a string`);
      break;
    case "api":
      if (!nonEmptyString(raw.method)) errors.push(`${label}.method: must be a non-empty string`);
      if (!nonEmptyString(raw.path) && !nonEmptyString(raw.url)) errors.push(`${label}: path or url is required`);
      break;
    case "setViewport":
      if (typeof raw.width !== "number" || !Number.isFinite(raw.width) || raw.width <= 0) errors.push(`${label}.width: positive number required`);
      if (typeof raw.height !== "number" || !Number.isFinite(raw.height) || raw.height <= 0) errors.push(`${label}.height: positive number required`);
      break;
    case "evaluate":
      if (!nonEmptyString(raw.script)) errors.push(`${label}.script: must be a non-empty string`);
      break;
  }
  return errors.length === before;
}

export function validateEvaluationTestPlan(raw: unknown): PlanValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) return { ok: false, errors: ["plan must be an object"] };
  if (raw.version !== APP_TEST_PLAN_VERSION) errors.push(`plan.version must equal ${APP_TEST_PLAN_VERSION}`);
  if (!nonEmptyString(raw.id)) errors.push("plan.id must be a non-empty string");
  if (!nonEmptyString(raw.name)) errors.push("plan.name must be a non-empty string");
  if (!nonEmptyString(raw.baseUrl)) errors.push("plan.baseUrl must be a non-empty string");
  else {
    try {
      const url = new URL(raw.baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") errors.push("plan.baseUrl must be http(s)");
    } catch {
      errors.push("plan.baseUrl must be a valid URL");
    }
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    errors.push("plan.steps must be a non-empty array");
  } else {
    raw.steps.forEach((step, index) => validateStep(step, `plan.steps[${index}]`, errors));
  }
  if (raw.cleanup !== undefined) {
    if (!Array.isArray(raw.cleanup)) errors.push("plan.cleanup must be an array");
    else raw.cleanup.forEach((step, index) => validateStep(step, `plan.cleanup[${index}]`, errors));
  }
  if (raw.expectedState !== undefined && !isRecord(raw.expectedState)) {
    errors.push("plan.expectedState must be an object");
  }
  if (raw.stateProbe !== undefined) {
    if (!isRecord(raw.stateProbe) || !nonEmptyString(raw.stateProbe.method) || !nonEmptyString(raw.stateProbe.path)) {
      errors.push("plan.stateProbe must have method and path strings");
    }
  }
  if (raw.dbAssertions !== undefined) {
    if (!Array.isArray(raw.dbAssertions)) {
      errors.push("plan.dbAssertions must be an array");
    } else {
      raw.dbAssertions.forEach((assertion, index) => {
        const label = `plan.dbAssertions[${index}]`;
        if (!isRecord(assertion)) {
          errors.push(`${label}: assertion must be an object`);
          return;
        }
        if (!nonEmptyString(assertion.label)) errors.push(`${label}.label: required`);
        const query =
          typeof assertion.query === "string" ? assertion.query.trim().replace(/;+\s*$/, "") : "";
        const syntax = stripSqlNoise(query).trim();
        if (
          !/^(select|with)\b/i.test(syntax) ||
          /;/.test(syntax) ||
          /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|into)\b/i.test(syntax)
        ) {
          errors.push(`${label}.query: must be a single read-only SELECT/WITH query`);
        }
        if (!Array.isArray(assertion.expectRows) || !assertion.expectRows.every(isRecord)) {
          errors.push(`${label}.expectRows: must be an array of objects`);
        }
      });
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [], plan: raw as unknown as EvaluationTestPlan };
}

export interface StepResult {
  index: number;
  label: string;
  action: EvaluationStepAction;
  ok: boolean;
  durationMs: number;
  message?: string;
}

export interface AppEvaluationReport {
  evaluatorVersion: string;
  planId: string;
  planName: string;
  planSha256: string;
  versionId?: number | null;
  iterationId?: number | null;
  experienceId?: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  ok: boolean;
  steps: StepResult[];
  dbAssertions: StepResult[];
  cleanup: StepResult[];
  failures: string[];
  metadata?: Record<string, unknown>;
}

export interface EvaluateAppOptions {
  baseUrl?: string;
  versionId?: number | null;
  iterationId?: number | null;
  experienceId?: string | null;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /**
   * Read-only SQL probe returning plain row objects; required for
   * dbAssertions. The caller should enforce read-only execution at the
   * database boundary (for example inside a READ ONLY transaction), since
   * keyword screening alone cannot stop side-effecting SELECT functions.
   */
  dbProbe?: (query: string) => Promise<Array<Record<string, unknown>>>;
  sleep?: (ms: number) => Promise<void>;
  metadata?: Record<string, unknown>;
}

function joinUrl(baseUrl: string, pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  if (!pathOrUrl.startsWith("/")) return `${baseUrl.replace(/\/$/, "")}/${pathOrUrl}`;
  return `${baseUrl.replace(/\/$/, "")}${pathOrUrl}`;
}

function assertDeepSubset(expected: unknown, actual: unknown, path = "$"): string | null {
  if (expected === null || typeof expected !== "object") {
    if (expected !== actual) return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
    return null;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${path}: expected array`;
    if (expected.length !== actual.length) return `${path}: expected array length ${expected.length}, got ${actual.length}`;
    for (let i = 0; i < expected.length; i += 1) {
      const diff = assertDeepSubset(expected[i], actual[i], `${path}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) {
    return `${path}: expected object, got ${JSON.stringify(actual)}`;
  }
  for (const [key, value] of Object.entries(expected as Record<string, unknown>)) {
    const diff = assertDeepSubset(value, (actual as Record<string, unknown>)[key], `${path}.${key}`);
    if (diff) return diff;
  }
  return null;
}

async function runStep(
  step: EvaluationStep,
  index: number,
  page: EvaluatorPage | null,
  baseUrl: string,
  opts: EvaluateAppOptions
): Promise<StepResult> {
  const started = Date.now();
  const label = step.label?.trim() || `${step.action}${step.selector ? ` ${step.selector}` : step.path ? ` ${step.path}` : ""}`;
  const done = (ok: boolean, message?: string): StepResult => ({
    index,
    label,
    action: step.action,
    ok,
    durationMs: Date.now() - started,
    ...(message ? { message } : {}),
  });
  try {
    const needPage = (): EvaluatorPage => {
      if (!page) throw new Error("page-required action has no browser page");
      return page;
    };
    switch (step.action) {
      case "goto": {
        const target = joinUrl(baseUrl, step.url ?? step.path ?? "/");
        const response = await needPage().goto(target, {
          waitUntil: "domcontentloaded",
          ...(step.timeoutMs ? { timeout: step.timeoutMs } : {}),
        });
        if (typeof step.expectStatus === "number" && response && typeof (response as { status?: unknown }).status === "function") {
          const status = (response as { status: () => number }).status();
          if (status !== step.expectStatus) return done(false, `expected HTTP ${step.expectStatus}, got ${status}`);
        }
        return done(true);
      }
      case "expectUrl": {
        const want = step.path ?? step.url ?? "";
        const actual = needPage().url();
        return actual.includes(want) ? done(true) : done(false, `expected URL containing ${JSON.stringify(want)}, got ${actual}`);
      }
      case "expectText": {
        const text = await needPage().evaluate<string>("document.body ? document.body.innerText : ''");
        return typeof text === "string" && text.includes(step.text ?? "")
          ? done(true)
          : done(false, `expected page text to contain ${JSON.stringify(step.text)}`);
      }
      case "expectNoText": {
        const text = await needPage().evaluate<string>("document.body ? document.body.innerText : ''");
        return typeof text === "string" && !text.includes(step.text ?? "")
          ? done(true)
          : done(false, `expected page text not to contain ${JSON.stringify(step.text)}`);
      }
      case "expectSelector": {
        const exists = await needPage().evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(step.selector)}))`);
        return exists ? done(true) : done(false, `expected selector ${step.selector} to exist`);
      }
      case "expectHidden": {
        const exists = await needPage().evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(step.selector)}))`);
        return !exists ? done(true) : done(false, `expected selector ${step.selector} to be absent`);
      }
      case "fill":
        await needPage().fill(step.selector!, step.value ?? "");
        return done(true);
      case "click":
        await needPage().click(step.selector!);
        return done(true);
      case "select":
        if (needPage().selectOption) await needPage().selectOption!(step.selector!, step.value ?? "");
        else {
          await needPage().evaluate(
            `(() => { const el = document.querySelector(${JSON.stringify(step.selector)}); if (!el) throw new Error('missing select'); el.value = ${JSON.stringify(step.value ?? "")}; el.dispatchEvent(new Event('change', { bubbles: true })); })()`
          );
        }
        return done(true);
      case "expectValue": {
        const value = await needPage().evaluate<string>(
          `(() => { const el = document.querySelector(${JSON.stringify(step.selector)}); return el ? String(el.value ?? '') : ''; })()`
        );
        return value === (step.value ?? "") ? done(true) : done(false, `expected value ${JSON.stringify(step.value)}, got ${JSON.stringify(value)}`);
      }
      case "waitForSelector":
        if (needPage().waitForSelector) await needPage().waitForSelector!(step.selector!, { ...(step.timeoutMs ? { timeout: step.timeoutMs } : {}) });
        else throw new Error("page does not support waitForSelector");
        return done(true);
      case "setViewport":
        await needPage().setViewportSize({ width: step.width!, height: step.height! });
        return done(true);
      case "evaluate": {
        const actual = await needPage().evaluate<unknown>(step.script!);
        if (step.expect !== undefined) {
          const diff = assertDeepSubset(step.expect, actual);
          if (diff) return done(false, diff);
        }
        return done(true);
      }
      case "api": {
        const fetchFn = opts.fetchImpl ?? fetch;
        const url = joinUrl(baseUrl, step.url ?? step.path ?? "/");
        const method = (step.method ?? "GET").toUpperCase();
        const headers: Record<string, string> = { ...(opts.headers ?? {}) };
        let body: string | undefined;
        if (step.body !== undefined) {
          headers["content-type"] = "application/json";
          body = JSON.stringify(step.body);
        }
        const response = await fetchFn(url, { method, headers, ...(body !== undefined ? { body } : {}) });
        if (typeof step.expectStatus === "number" && response.status !== step.expectStatus) {
          return done(false, `expected HTTP ${step.expectStatus}, got ${response.status}`);
        }
        if (step.expectJson !== undefined) {
          let json: unknown;
          try {
            json = await response.json();
          } catch {
            return done(false, "response was not valid JSON");
          }
          const diff = assertDeepSubset(step.expectJson, json);
          if (diff) return done(false, diff);
        }
        return done(true);
      }
    }
  } catch (error) {
    return done(false, error instanceof Error ? error.message : String(error));
  }
}

export async function runEvaluationTestPlan(
  rawPlan: EvaluationTestPlan | unknown,
  page: EvaluatorPage | null,
  opts: EvaluateAppOptions = {}
): Promise<AppEvaluationReport> {
  const validated = validateEvaluationTestPlan(rawPlan);
  const planSha256 = sha256Hex(canonicalJson(rawPlan ?? null));
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  if (!validated.ok || !validated.plan) {
    return {
      evaluatorVersion: APP_EVALUATOR_VERSION,
      planId: isRecord(rawPlan) && typeof rawPlan.id === "string" ? rawPlan.id : "invalid",
      planName: isRecord(rawPlan) && typeof rawPlan.name === "string" ? rawPlan.name : "invalid",
      planSha256,
      versionId: opts.versionId ?? null,
      iterationId: opts.iterationId ?? null,
      experienceId: opts.experienceId ?? null,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      ok: false,
      steps: [],
      dbAssertions: [],
      cleanup: [],
      failures: validated.errors,
      metadata: opts.metadata,
    };
  }
  const plan = validated.plan;
  const baseUrl = opts.baseUrl ?? plan.baseUrl;
  const steps: StepResult[] = [];
  const failures: string[] = [];
  const mainStepCount = plan.steps.length;
  let mainStepsComplete = false;
  for (let i = 0; i < plan.steps.length; i += 1) {
    const result = await runStep(plan.steps[i]!, i, page, baseUrl, opts);
    steps.push(result);
    if (!result.ok) {
      failures.push(`step ${i} (${result.label}): ${result.message ?? "failed"}`);
      break;
    }
    if (i === plan.steps.length - 1) mainStepsComplete = true;
  }
  if (failures.length === 0 && !mainStepsComplete && mainStepCount > 0) {
    failures.push("not all main steps executed");
  }
  if (failures.length === 0 && plan.stateProbe && plan.expectedState) {
    const probeStep: EvaluationStep = {
      action: "api",
      method: plan.stateProbe.method,
      path: plan.stateProbe.path,
      expectStatus: 200,
      expectJson: plan.expectedState,
      label: "expected state probe",
    };
    const probe = await runStep(probeStep, plan.steps.length, page, baseUrl, opts);
    steps.push(probe);
    if (!probe.ok) failures.push(`state probe: ${probe.message ?? "failed"}`);
  }
  const dbAssertions: StepResult[] = [];
  if (failures.length === 0 && plan.dbAssertions && plan.dbAssertions.length > 0) {
    if (!opts.dbProbe) {
      failures.push("dbAssertions require an injected read-only dbProbe");
    } else {
      for (let i = 0; i < plan.dbAssertions.length; i += 1) {
        const assertion = plan.dbAssertions[i]!;
        const started = Date.now();
        let message: string | undefined;
        let ok = true;
        try {
          const rows = await opts.dbProbe(assertion.query);
          if (rows.length !== assertion.expectRows.length) {
            ok = false;
            message = `expected ${assertion.expectRows.length} row(s), got ${rows.length}`;
          } else {
            for (let j = 0; j < assertion.expectRows.length; j += 1) {
              const diff = assertDeepSubset(assertion.expectRows[j]!, rows[j]);
              if (diff) {
                ok = false;
                message = `row ${j}: ${diff}`;
                break;
              }
            }
          }
        } catch (err) {
          ok = false;
          message = err instanceof Error ? err.message : String(err);
        }
        dbAssertions.push({
          index: i,
          label: assertion.label,
          action: "evaluate",
          ok,
          durationMs: Date.now() - started,
          ...(message ? { message } : {}),
        });
        if (!ok) failures.push(`db assertion ${i} (${assertion.label}): ${message ?? "failed"}`);
      }
    }
  }
  const cleanup: StepResult[] = [];
  for (let i = 0; i < (plan.cleanup ?? []).length; i += 1) {
    const result = await runStep(plan.cleanup![i]!, i, page, baseUrl, opts);
    cleanup.push(result);
    if (!result.ok) failures.push(`cleanup ${i} (${result.label}): ${result.message ?? "failed"}`);
  }
  const finishedMs = Date.now();
  return {
    evaluatorVersion: APP_EVALUATOR_VERSION,
    planId: plan.id,
    planName: plan.name,
    planSha256,
    versionId: opts.versionId ?? null,
    iterationId: opts.iterationId ?? null,
    experienceId: opts.experienceId ?? null,
    startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
    ok: failures.length === 0 && steps.every((step) => step.ok),
    steps,
    dbAssertions,
    cleanup,
    failures,
    metadata: opts.metadata,
  };
}
