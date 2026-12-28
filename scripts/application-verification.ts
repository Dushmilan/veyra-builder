/**
 * Evaluator-side CLI for application verification scenarios and evidence.
 *
 * This CLI is intentionally not wired into generation prompts. Scenario files
 * stay outside generated applications and are never shown to simulated users.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Client } from "pg";
import { getDomainArchitectureFixture } from "../lib/domain-architecture/fixtures";
import type { DomainModel } from "../lib/domain-architecture/domain-model";
import { canonicalJson, sha256Hex } from "../lib/learning/util";
import { computeBusinessCoverage } from "../lib/application-verification/coverage";
import { loadBusinessDossier } from "../lib/application-verification/dossier";
import { PlaywrightActorSessionFactory } from "../lib/application-verification/browser-executor";
import { AttachedPreviewEnvironmentProvider } from "../lib/application-verification/environment";
import { APPLICATION_EVALUATOR_VERSION } from "../lib/application-verification/evaluator";
import { EvidenceStore, defaultEvidenceRoot } from "../lib/application-verification/evidence";
import { runScenario } from "../lib/application-verification/execution";
import { ORACLE_VERSION } from "../lib/application-verification/oracle";
import { createHttpOperationExecutor } from "../lib/application-verification/operations";
import {
  APPLICATION_VERIFICATION_MODE_ENV,
  resolveVerificationMode,
} from "../lib/application-verification/pipeline-integration";
import { loadScenarioSuite, validatedScenarios } from "../lib/application-verification/scenario-registry";
import type { ScenarioValidationMode } from "../lib/application-verification/scenario-validation";
import { createAppRecordsStateConnector } from "../lib/application-verification/state-connector";
import type { ScenarioActor, VerificationBinding } from "../lib/application-verification/contracts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function requiredArg(name: string): string {
  const value = arg(name);
  if (!value) throw new Error(`missing required argument --${name}`);
  return value;
}

function writeOutput(value: unknown, outPath?: string): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (!outPath) {
    process.stdout.write(text);
    return;
  }
  const target = resolve(outPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, "utf8");
  process.stdout.write(`wrote ${target}\n`);
}

interface DomainSource {
  domain: DomainModel;
  domainKey: string;
  domainBundleDigest: string;
  dossierDigest: string | null;
  source: "dossier" | "fixture";
}

function resolveDomainSource(required: boolean): DomainSource | null {
  const dossierPath = arg("dossier");
  const fixtureName = arg("domain-fixture");
  if (dossierPath) {
    const loaded = loadBusinessDossier(dossierPath);
    return {
      domain: loaded.domain,
      domainKey: loaded.dossier.id,
      domainBundleDigest: loaded.domainBundleDigest,
      dossierDigest: loaded.dossierDigest,
      source: "dossier",
    };
  }
  if (fixtureName) {
    const fixture = getDomainArchitectureFixture(fixtureName);
    return {
      domain: fixture.domain,
      domainKey: fixtureName,
      domainBundleDigest: sha256Hex(canonicalJson(fixture.domain)),
      dossierDigest: null,
      source: "fixture",
    };
  }
  if (required) throw new Error("provide --dossier <path> or --domain-fixture <name>");
  return null;
}

function parseMode(value: string | undefined): ScenarioValidationMode {
  const mode = value ?? "structural";
  if (mode !== "structural" && mode !== "execution" && mode !== "gate") {
    throw new Error("--mode must be structural, execution, or gate");
  }
  return mode;
}

function validateCommand(): number {
  const directory = requiredArg("scenario-dir");
  const mode = parseMode(arg("mode"));
  const source = resolveDomainSource(false);
  const suite = loadScenarioSuite(directory, { domain: source?.domain ?? null, mode });
  const output = {
    command: "validate",
    mode,
    domainSource: source?.source ?? null,
    domainKey: source?.domainKey ?? null,
    domainBundleDigest: source?.domainBundleDigest ?? null,
    dossierDigest: source?.dossierDigest ?? null,
    valid: suite.valid,
    digest: suite.digest,
    duplicateIds: suite.duplicateIds,
    scenarios: suite.scenarios.map((entry) => ({
      path: entry.path,
      id: entry.scenario?.id ?? null,
      version: entry.scenario?.version ?? null,
      provenance: entry.scenario?.provenance ?? null,
      digest: entry.digest,
      validation: entry.validation,
    })),
  };
  writeOutput(output, arg("out"));
  return suite.valid ? 0 : 1;
}

function coverageCommand(): number {
  const directory = requiredArg("scenario-dir");
  const source = resolveDomainSource(true)!;
  const suite = loadScenarioSuite(directory, { domain: source.domain, mode: "structural" });
  if (!suite.valid) {
    writeOutput(
      {
        command: "coverage",
        error: "scenario suite has validation issues",
        validation: suite.scenarios.map((entry) => ({
          path: entry.path,
          issues: entry.validation.issues,
        })),
      },
      arg("out")
    );
    return 1;
  }
  const report = computeBusinessCoverage(source.domain, validatedScenarios(suite), {
    domainKey: source.domainKey,
  });
  writeOutput(
    {
      command: "coverage",
      domainSource: source.source,
      domainKey: source.domainKey,
      domainBundleDigest: source.domainBundleDigest,
      dossierDigest: source.dossierDigest,
      suiteDigest: suite.digest,
      report,
    },
    arg("out")
  );
  return 0;
}

function verifyCommand(): number {
  const runId = requiredArg("run-id");
  const store = new EvidenceStore(arg("evidence-root") ?? defaultEvidenceRoot());
  const manifest = store.readManifest(runId);
  const verification = store.verifyManifest(manifest);
  writeOutput(
    {
      command: "verify",
      runId,
      evidenceRoot: store.root,
      verification,
    },
    arg("out")
  );
  return verification.valid ? 0 : 1;
}

function policyCommand(): number {
  let mode: string;
  try {
    mode = resolveVerificationMode(process.env);
  } catch (error) {
    mode = `invalid: ${error instanceof Error ? error.message : String(error)}`;
  }
  writeOutput({
    command: "policy",
    env: APPLICATION_VERIFICATION_MODE_ENV,
    mode,
    rules: {
      off: "no verification stage runs and legacy promotion behavior is unchanged",
      report: "verification runs and reports are stored, but promotion is never blocked or altered",
      gate: "promotion requires every scenario report to pass with complete sealed evidence bound to the exact candidate inputs",
    },
  });
  return mode.startsWith("invalid:") ? 1 : 0;
}

interface PreviewStateFile {
  sha: string;
  slug: string;
  orgId: string;
  apiUrl: string;
  webUrl: string;
  stateFile?: string;
}

function credentialsFromEnv(actor: ScenarioActor): { email: string; password: string } {
  const ref = actor.credentialRef ?? "env:VERIFICATION_OWNER";
  const base = ref.startsWith("env:") ? ref.slice(4) : "VERIFICATION_OWNER";
  const email = process.env[`${base}_EMAIL`] ?? process.env.APPLICATION_VERIFICATION_EMAIL;
  const password = process.env[`${base}_PASSWORD`] ?? process.env.APPLICATION_VERIFICATION_PASSWORD;
  if (!email || !password) {
    throw new Error(
      `missing credentials for actor ${actor.id}: set ${base}_EMAIL and ${base}_PASSWORD (or APPLICATION_VERIFICATION_EMAIL/PASSWORD)`
    );
  }
  return { email, password };
}

function parseJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

function loadVerificationDataset(path: string): {
  id: string;
  version: string;
  rows: unknown[];
  digest: string;
} {
  const raw = parseJsonFile(path);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("verification dataset must be a JSON object");
  }
  const record = raw as Record<string, unknown>;
  if (record.schema !== "veyra-verification-dataset-1" || record.schemaVersion !== 1) {
    throw new Error("verification dataset must use schema veyra-verification-dataset-1 version 1");
  }
  if (typeof record.id !== "string" || record.id.trim() === "") throw new Error("verification dataset id is required");
  if (typeof record.version !== "string" || record.version.trim() === "") {
    throw new Error("verification dataset version is required");
  }
  if (!Array.isArray(record.rows) || record.rows.length === 0) {
    throw new Error("verification dataset rows must be a non-empty array");
  }
  return {
    id: record.id,
    version: record.version,
    rows: record.rows,
    digest: sha256Hex(canonicalJson(record.rows)),
  };
}

async function runCommand(): Promise<number> {
  const scenarioDir = requiredArg("scenario-dir");
  const runId = requiredArg("run-id");
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(runId)) throw new Error("--run-id must be a simple identifier");
  const previewStatePath = requiredArg("preview-state");
  const appSpecPath = requiredArg("app-spec");
  const validationMode = parseMode(arg("mode") ?? "execution") as "execution" | "gate";
  const source = resolveDomainSource(true)!;
  const previewState = parseJsonFile(previewStatePath) as PreviewStateFile;
  if (!previewState.sha || !previewState.orgId || !previewState.webUrl) {
    throw new Error("preview state file must contain sha, orgId, webUrl");
  }
  const candidateSha = arg("candidate-sha") ?? previewState.sha;
  if (!/^[a-f0-9]{40}$/.test(candidateSha)) throw new Error("candidate revision must be a 40-character lowercase sha");
  if (candidateSha !== previewState.sha) {
    throw new Error("--candidate-sha does not match preview state sha");
  }
  const appSpecJson = parseJsonFile(appSpecPath);
  const appSpecDigest = sha256Hex(canonicalJson(appSpecJson));
  const seedPath = arg("seed") ?? join(dirname(resolve(appSpecPath)), "seed.json");
  const seedJson = parseJsonFile(seedPath);
  const datasetPath = arg("dataset");
  let datasetIdentity: string;
  if (datasetPath) {
    const dataset = loadVerificationDataset(datasetPath);
    if (canonicalJson(dataset.rows) !== canonicalJson(seedJson)) {
      throw new Error("candidate app-spec seed does not match the frozen verification dataset rows");
    }
    datasetIdentity =
      arg("dataset-identity") ?? `dataset:${dataset.id}:${dataset.version}:${dataset.digest}`;
  } else {
    datasetIdentity = arg("dataset-identity") ?? `preview-seed:${sha256Hex(canonicalJson(seedJson))}`;
  }
  const suite = loadScenarioSuite(scenarioDir, { domain: source.domain, mode: validationMode });
  const binding: VerificationBinding = {
    candidateRevision: candidateSha,
    baseCommit: arg("base-commit") ?? null,
    domainBundleDigest: source.domainBundleDigest,
    appSpecDigest,
    scenarioSuiteDigest: suite.digest,
    datasetIdentity,
    oracleVersion: ORACLE_VERSION,
    evaluatorVersion: APPLICATION_EVALUATOR_VERSION,
  };
  const evidenceStore = new EvidenceStore(arg("evidence-root") ?? defaultEvidenceRoot());
  const pgHost = arg("pg-host") ?? process.env.APPLICATION_VERIFICATION_PG_HOST ?? "127.0.0.1";
  const pgPort = Number(arg("pg-port") ?? process.env.APPLICATION_VERIFICATION_PG_PORT ?? "5440");
  const pgUser = arg("pg-user") ?? process.env.APPLICATION_VERIFICATION_PG_USER ?? "bop_app";
  const pgPassword = arg("pg-password") ?? process.env.APPLICATION_VERIFICATION_PG_PASSWORD ?? "devpassword";
  const pgDatabase = arg("pg-database") ?? process.env.APPLICATION_VERIFICATION_PG_DATABASE;
  if (!pgDatabase) throw new Error("missing --pg-database or APPLICATION_VERIFICATION_PG_DATABASE");

  const pg = new Client({ host: pgHost, port: pgPort, user: pgUser, password: pgPassword, database: pgDatabase });
  await pg.connect();
  const connector = createAppRecordsStateConnector({
    organizationId: previewState.orgId,
    entityKeyByDomainId: Object.fromEntries(source.domain.entities.map((entity) => [entity.id, entity.id])),
    query: async (sql, params) => {
      let index = 0;
      const converted = sql.replace(/\?/g, () => `$${++index}`);
      const result = await pg.query(converted, params as unknown[]);
      return result.rows as Array<Record<string, unknown>>;
    },
  });
  const browserFactory = new PlaywrightActorSessionFactory({
    authenticate: async (page, actor) => {
      const credentials = credentialsFromEnv(actor);
      await page.goto(`${previewState.webUrl.replace(/\/+$/, "")}/login?next=/orgs/${previewState.orgId}/app`, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      await page.getByLabel("Email", { exact: false }).fill(credentials.email);
      await page.getByLabel("Password", { exact: false }).fill(credentials.password);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL((url) => url.pathname.startsWith(`/orgs/${previewState.orgId}`), { timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
    },
  });
  const provider = new AttachedPreviewEnvironmentProvider({
    candidateRevision: candidateSha,
    webUrl: previewState.webUrl,
    apiUrl: previewState.apiUrl,
    organizationId: previewState.orgId,
    datasetIdentity,
    operationExecutor: createHttpOperationExecutor({
      webUrl: previewState.webUrl,
      organizationId: previewState.orgId,
      credentialsFor: credentialsFromEnv,
    }),
  });

  const summaries: Array<Record<string, unknown>> = [];
  const files = readdirSync(resolve(scenarioDir)).filter((name) => name.endsWith(".json")).sort();
  try {
    for (const file of files) {
      const scenarioPath = join(resolve(scenarioDir), file);
      const raw = parseJsonFile(scenarioPath);
      const rawId = raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string"
        ? String((raw as { id: string }).id)
        : file.replace(/\.json$/, "");
      const scenarioRunId = `${runId}-${rawId}`.slice(0, 96);
      const result = await runScenario({
        scenario: raw,
        options: {
          runId: scenarioRunId,
          binding,
          provider,
          connector,
          browserFactory,
          evidenceStore,
          validationMode,
          domain: source.domain,
        },
      });
      if (result.report) {
        const reportDir = join(evidenceStore.root, scenarioRunId);
        mkdirSync(reportDir, { recursive: true });
        writeFileSync(join(reportDir, "report.json"), `${JSON.stringify(result.report, null, 2)}\n`, "utf8");
      }
      summaries.push({
        file,
        scenarioId: result.scenario?.id ?? rawId,
        status: result.status,
        runId: scenarioRunId,
        validationIssues: result.validationIssues,
        outcome: result.report?.outcome ?? null,
        hardFailure: result.report?.hardFailure ?? null,
        evidenceComplete: result.report?.evidenceComplete ?? null,
        sealValid: result.report?.sealValid ?? null,
        evidenceManifestDigest: result.report?.evidenceManifestDigest ?? null,
        failureClassifications: result.report?.failureClassifications ?? [],
        failedAssertions:
          result.report?.assertions.filter((assertion) => !assertion.passed).map((assertion) => assertion.assertionId) ?? [],
        passedAssertions:
          result.report?.assertions.filter((assertion) => assertion.passed).map((assertion) => assertion.assertionId) ?? [],
      });
    }
  } finally {
    await browserFactory.close().catch(() => undefined);
    await pg.end().catch(() => undefined);
  }
  const allPassed =
    summaries.length > 0 &&
    summaries.every(
      (entry) =>
        entry.status === "executed" &&
        entry.outcome === "passed" &&
        entry.hardFailure === false &&
        entry.evidenceComplete === true &&
        entry.sealValid === true
    );
  const anyFailed = summaries.some((entry) => entry.outcome === "failed");
  const overall = allPassed ? "passed" : anyFailed ? "failed" : "inconclusive";
  const output = {
    command: "run",
    runId,
    validationMode,
    domainSource: source.source,
    domainKey: source.domainKey,
    domainBundleDigest: source.domainBundleDigest,
    dossierDigest: source.dossierDigest,
    datasetPath: datasetPath ? resolve(datasetPath) : null,
    datasetIdentity,
    suiteDigest: suite.digest,
    suiteValid: suite.valid,
    binding,
    evidenceRoot: evidenceStore.root,
    overall,
    scenarios: summaries,
  };
  const outPath = arg("out");
  if (outPath) {
    writeOutput(output, outPath);
  } else {
    writeOutput(output);
  }
  if (flag("allow-failure")) return 0;
  return overall === "passed" ? 0 : 1;
}

async function main(): Promise<number> {
  const command = arg("command") ?? process.argv[2];
  switch (command) {
    case "validate":
      return validateCommand();
    case "coverage":
      return coverageCommand();
    case "verify":
      return verifyCommand();
    case "policy":
      return policyCommand();
    case "run":
      return runCommand();
    default:
      process.stderr.write(
        "usage: tsx scripts/application-verification.ts <validate|coverage|verify|policy|run> [options]\n"
      );
      return 2;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
