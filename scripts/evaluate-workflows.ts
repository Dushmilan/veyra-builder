import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Client } from "pg";
import {
  runEvaluationTestPlan,
  type AppEvaluationReport,
  type EvaluatorPage,
} from "../lib/app-evaluator";
import {
  buildWorkflowRegressionReport,
  parseWorkflowEvaluationReports,
  type WorkflowRegressionReport,
} from "../lib/workflow-regression";
import {
  recordWorkflowEvaluationEvidence,
  type WorkflowEvaluationEvidenceResult,
} from "../lib/learning/workflow-evaluation";

/**
 * Independent application workflow evaluator.
 *
 * Runs frozen fixtures from docs/evaluation/workflows/ against a live
 * application started by scripts/preview-serve.ts: browser steps through
 * Playwright, API steps through fetch with an operator session cookie, and
 * dbAssertions through a read-only SQL probe against the org database.
 *
 * Evaluation-only by default; does not mutate application source or gates.
 * With --baseline it reports workflow regressions against a prior run; with
 * --record it stores app evaluation rows + deterministic experience evidence
 * in the Builder database (org id via --organization-id or --slug).
 */

function argValues(args: string[], key: string): string[] {
  const values: string[] = [];
  const prefix = `--${key}=`;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a.startsWith(prefix)) {
      values.push(a.slice(prefix.length));
      continue;
    }
    if (a === `--${key}`) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        values.push(next);
        i += 1;
      } else {
        values.push("1");
      }
    }
  }
  return values;
}

function argValue(args: string[], key: string): string | undefined {
  return argValues(args, key).at(-1);
}

function hasFlag(args: string[], key: string): boolean {
  const value = argValue(args, key);
  return value !== undefined && value !== "0" && value !== "false";
}

function numberArg(args: string[], key: string): number | null {
  const value = argValue(args, key);
  if (value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`--${key} must be a positive integer (got ${JSON.stringify(value)})`);
  }
  return parsed;
}

function substitutePlaceholders(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") {
    let out = value;
    for (const [key, replacement] of Object.entries(vars)) {
      out = out.replaceAll(`\${${key}}`, replacement);
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((entry) => substitutePlaceholders(entry, vars));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        substitutePlaceholders(entry, vars),
      ])
    );
  }
  return value;
}

async function runReadOnlyQuery(
  db: Client,
  query: string
): Promise<Array<Record<string, unknown>>> {
  await db.query("BEGIN TRANSACTION READ ONLY");
  try {
    await db.query("SET LOCAL statement_timeout = 30000");
    const result = await db.query(query);
    return result.rows as Array<Record<string, unknown>>;
  } finally {
    await db.query("ROLLBACK").catch(() => undefined);
  }
}

async function postLogin(webUrl: string, email: string, password: string): Promise<Response> {
  const request = () =>
    fetch(`${webUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
  let response = await request();
  for (let attempt = 0; response.status === 429 && attempt < 2; attempt += 1) {
    const retryAfter = Number(response.headers.get("retry-after"));
    const envDelay = Number(process.env.BUILDER_LOGIN_RETRY_DELAY_MS ?? "");
    const waitMs =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : Number.isFinite(envDelay) && envDelay > 0
          ? envDelay
          : 60_000;
    console.error(`evaluate-workflows: login rate limited (HTTP 429), retrying in ${waitMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    response = await request();
  }
  return response;
}

interface ServeState {
  orgId: string;
  webUrl: string;
  apiUrl: string;
  sha: string;
}

interface FixtureRun {
  fixturePath: string;
  report: AppEvaluationReport;
}

interface RecordingResult extends WorkflowEvaluationEvidenceResult {
  fixturePath: string;
  planId: string;
}

function collectFixtures(argv: string[]): string[] {
  const paths = [...argValues(argv, "fixture")];
  const dir = argValue(argv, "fixture-dir");
  if (dir) {
    const resolved = resolve(dir);
    if (!existsSync(resolved)) throw new Error(`--fixture-dir does not exist: ${resolved}`);
    for (const name of readdirSync(resolved).filter((entry) => entry.endsWith(".json")).sort()) {
      paths.push(join(resolved, name));
    }
  }
  const unique = [...new Set(paths.map((p) => resolve(p)))];
  if (unique.length === 0) throw new Error("provide --fixture <path> and/or --fixture-dir <dir>");
  for (const path of unique) {
    if (!existsSync(path)) throw new Error(`fixture does not exist: ${path}`);
  }
  return unique;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const stateFile = argValue(argv, "state-file");
  const fixturePaths = collectFixtures(argv);
  const dbUrl = argValue(argv, "db-url");
  const email = argValue(argv, "email");
  const password = argValue(argv, "password");
  const out = argValue(argv, "out");
  const baselinePath = argValue(argv, "baseline");
  const noBrowser = hasFlag(argv, "no-browser");
  const record = hasFlag(argv, "record");
  const builderDb = argValue(argv, "builder-db");
  const slug = argValue(argv, "slug");
  const organizationId = numberArg(argv, "organization-id");
  const versionId = numberArg(argv, "version-id");
  const iterationId = numberArg(argv, "iteration-id");

  const state: ServeState | null =
    stateFile && existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as ServeState) : null;
  const webUrl = (argValue(argv, "web-url") ?? state?.webUrl ?? "").replace(/\/+$/, "");
  const orgId = argValue(argv, "org-id") ?? state?.orgId ?? "";
  if (!webUrl || !orgId) throw new Error("provide --state-file or both --web-url and --org-id");
  if (!email || !password) throw new Error("--email and --password are required");
  if (!dbUrl) throw new Error("--db-url <postgres owner connection> is required for dbAssertions");
  if (record && organizationId === null && !slug) {
    throw new Error("--record requires --organization-id <id> or --slug <slug>");
  }
  if (record && builderDb) {
    process.env.BUILDER_DB_PATH = resolve(builderDb);
  }

  const login = await postLogin(webUrl, email, password);
  if (!login.ok) throw new Error(`operator login failed: HTTP ${login.status}`);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  if (!cookie) throw new Error("operator login returned no session cookie");

  const db = new Client({ connectionString: dbUrl });
  await db.connect();
  const runs: FixtureRun[] = [];
  const seenPlanIds = new Set<string>();
  let browser: import("playwright").Browser | null = null;
  try {
    if (!noBrowser) {
      // Lazy import: browser evaluation is only needed when UI steps exist.
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true });
    }
    try {
      for (const fixturePath of fixturePaths) {
        const parsedFixture = JSON.parse(readFileSync(fixturePath, "utf8")) as unknown;
        const substituted = substitutePlaceholders(parsedFixture, {
          orgId,
          email,
          password,
          baseUrl: webUrl,
        });
        const plan = (substituted ?? {}) as Record<string, unknown>;
        if (substituted !== null && typeof substituted === "object" && !Array.isArray(substituted)) {
          plan.baseUrl = webUrl;
        }
        if (typeof plan.id === "string") {
          if (seenPlanIds.has(plan.id)) {
            throw new Error(`duplicate fixture plan id ${JSON.stringify(plan.id)}: ${fixturePath}`);
          }
          seenPlanIds.add(plan.id);
        }

        let page: EvaluatorPage | null = null;
        let context: import("playwright").BrowserContext | null = null;
        if (browser) {
          context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
          const p = await context.newPage();
          page = {
            goto: (url, opts) => p.goto(url, { waitUntil: opts?.waitUntil ?? "domcontentloaded", timeout: opts?.timeout }),
            url: () => p.url(),
            fill: (selector, value) => p.fill(selector, value),
            click: (selector) => p.click(selector),
            setViewportSize: (viewport) => p.setViewportSize(viewport),
            evaluate: <T = unknown>(script: string) => p.evaluate<T>(script),
            waitForSelector: (selector, opts) => p.waitForSelector(selector, { timeout: opts?.timeout }),
            selectOption: async (selector, value) => {
              await p.selectOption(selector, value);
            },
            close: () => context!.close(),
          };
        }
        try {
          const report = await runEvaluationTestPlan(plan, page, {
            baseUrl: webUrl,
            headers: { Cookie: cookie },
            dbProbe: (query) => runReadOnlyQuery(db, query),
            versionId,
            iterationId,
            metadata: {
              fixturePath,
              orgId,
              versionSha: state?.sha ?? null,
              browser: !noBrowser,
            },
          });
          runs.push({ fixturePath, report });
        } finally {
          if (context) await context.close().catch(() => undefined);
        }
      }
    } finally {
      if (browser) await browser.close().catch(() => undefined);
    }
  } finally {
    await db.end();
  }

  const reports = runs.map((run) => run.report);
  let regression: WorkflowRegressionReport | undefined;
  if (baselinePath) {
    if (!existsSync(baselinePath)) throw new Error(`baseline report does not exist: ${baselinePath}`);
    const baselineReports = parseWorkflowEvaluationReports(JSON.parse(readFileSync(baselinePath, "utf8")) as unknown);
    regression = buildWorkflowRegressionReport({
      baseline: baselineReports,
      candidate: reports,
      baselineLabel: baselinePath,
      candidateLabel: state?.sha ?? "candidate",
    });
  }

  let recordings: RecordingResult[] | undefined;
  if (record) {
    recordings = [];
    for (const run of runs) {
      const recorded = recordWorkflowEvaluationEvidence({
        report: run.report,
        organizationId,
        slug,
        versionId,
        iterationId,
        regression: regression ?? null,
        metadata: { fixturePath: run.fixturePath, versionSha: state?.sha ?? null },
      });
      recordings.push({ ...recorded, fixturePath: run.fixturePath, planId: run.report.planId });
    }
  }

  const steps = reports.flatMap((report) => report.steps);
  const dbAssertions = reports.flatMap((report) => report.dbAssertions);
  const bundle = {
    schema: "workflow-evaluation-run-1",
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    versionSha: state?.sha ?? null,
    orgId,
    webUrl,
    reports,
    summary: {
      ok: reports.length > 0 && reports.every((report) => report.ok),
      plans: reports.length,
      passed: reports.filter((report) => report.ok).length,
      failed: reports.filter((report) => !report.ok).length,
      stepsPassed: steps.filter((step) => step.ok).length,
      stepsTotal: steps.length,
      dbAssertionsPassed: dbAssertions.filter((assertion) => assertion.ok).length,
      dbAssertionsTotal: dbAssertions.length,
      failures: reports.flatMap((report) =>
        report.failures.map((failure) => ({ planId: report.planId, failure }))
      ),
    },
    ...(regression ? { regression } : {}),
    ...(recordings ? { recordings } : {}),
  };

  if (out) {
    const target = resolve(out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  }
  console.log(
    JSON.stringify(
      {
        ...bundle.summary,
        ...(regression ? { regression: { ok: regression.ok, newFailures: regression.newFailures } } : {}),
        ...(recordings ? { recorded: recordings.length } : {}),
        ...(out ? { out } : {}),
      },
      null,
      2
    )
  );
  if (!bundle.summary.ok) process.exitCode = 1;
  if (regression?.regressionDetected) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`evaluate-workflows: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
