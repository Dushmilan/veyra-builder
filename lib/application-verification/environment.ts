import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import type { Scenario, ScenarioActor, VerificationBinding } from "./contracts";
import type {
  CandidateEnvironment,
  CandidateEnvironmentProvider,
  OperationAttemptResult,
} from "./execution";

const execFileAsync = promisify(execFile);

export interface PreviewServeProcessState {
  sha: string;
  slug: string;
  orgId: string;
  apiUrl: string;
  webUrl: string;
  stateFile: string;
}

export type PreviewServeCommandRunner = (
  command: string,
  args: string[],
  opts: { cwd: string }
) => Promise<{ stdout: string; stderr: string }>;

export interface PreviewServeEnvironmentOptions {
  builderRoot: string;
  candidateRunRoot: string;
  candidateSha: string;
  apiBin: string;
  evidenceRunRoot: string;
  datasetIdentity: string;
  operationExecutor?: (
    actor: ScenarioActor,
    operation: string,
    input: Record<string, unknown>,
    state: PreviewServeProcessState
  ) => Promise<OperationAttemptResult>;
  pg: {
    host: string;
    port: number;
    adminUser: string;
    adminPassword: string;
    user: string;
    password: string;
  };
  redisPort: number;
  internalToken: string;
  verifyEmail?: string;
  verifyPassword?: string;
  runner?: PreviewServeCommandRunner;
  allocatePorts?: () => Promise<[number, number]>;
  tsxCommand?: string;
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port > 0 ? resolvePort(port) : reject(new Error("could not allocate port"))));
    });
  });
}

async function defaultPorts(): Promise<[number, number]> {
  return [await freePort(), await freePort()];
}

async function defaultRunner(
  command: string,
  args: string[],
  opts: { cwd: string }
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(command, args, {
    cwd: opts.cwd,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
}

async function dropDatabase(pg: PreviewServeEnvironmentOptions["pg"], dbName: string): Promise<void> {
  const admin = new Client({
    host: pg.host,
    port: pg.port,
    user: pg.adminUser,
    password: pg.adminPassword,
    database: "postgres",
  });
  await admin.connect();
  try {
    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [dbName]
    );
    await admin.query(`DROP DATABASE IF EXISTS "${dbName.replace(/"/g, '""')}"`);
  } finally {
    await admin.end();
  }
}

/**
 * Disposable candidate environment backed by scripts/preview-serve.ts. Each
 * run gets unique ports, slug, org id, database name, and state file. The
 * environment is disposed with process-identity checks plus database drop.
 */
export interface AttachedPreviewEnvironmentOptions {
  candidateRevision: string;
  webUrl: string;
  apiUrl?: string;
  organizationId: string;
  datasetIdentity: string;
  providerName?: string;
  operationExecutor?: (
    actor: ScenarioActor,
    operation: string,
    input: Record<string, unknown>
  ) => Promise<OperationAttemptResult>;
  /** Optional cleanup hook run after each scenario. External managers may supply process/DB cleanup. */
  dispose?: () => Promise<void>;
}

/**
 * Binds verification to an already running preview-serve candidate environment.
 * Candidate revision is checked against the binding before any scenario runs.
 * Lifecycle cleanup is delegated to the supplied dispose hook or external
 * orchestrator when absent.
 */
export class AttachedPreviewEnvironmentProvider implements CandidateEnvironmentProvider {
  readonly name: string;

  constructor(private readonly opts: AttachedPreviewEnvironmentOptions) {
    this.name = opts.providerName ?? "attached-preview-serve";
  }

  async provision(input: {
    runId: string;
    scenario: Scenario;
    binding: VerificationBinding;
  }): Promise<CandidateEnvironment> {
    if (input.binding.candidateRevision !== this.opts.candidateRevision) {
      throw new Error("attached preview environment candidate revision does not match verification binding");
    }
    const provider = this;
    return {
      provider: this.name,
      environmentId: `attached:${this.opts.organizationId}`,
      organizationId: this.opts.organizationId,
      datasetIdentity: this.opts.datasetIdentity,
      async attemptOperation(actor, operation, operationInput) {
        if (!provider.opts.operationExecutor) {
          throw new Error("candidate operation executor is not configured");
        }
        return provider.opts.operationExecutor(actor, operation, operationInput);
      },
      async dispose() {
        if (provider.opts.dispose) await provider.opts.dispose();
      },
    };
  }
}

export class PreviewServeEnvironmentProvider implements CandidateEnvironmentProvider {
  readonly name = "preview-serve";
  private readonly opts: PreviewServeEnvironmentOptions;

  constructor(opts: PreviewServeEnvironmentOptions) {
    this.opts = opts;
  }

  private command(): string {
    const platformDefault = process.platform === "win32" ? "npx.cmd" : "npx";
    return this.opts.tsxCommand ?? platformDefault;
  }

  async provision(input: {
    runId: string;
    scenario: Scenario;
    binding: VerificationBinding;
  }): Promise<CandidateEnvironment> {
    if (input.binding.candidateRevision !== this.opts.candidateSha) {
      throw new Error("preview environment candidate revision does not match verification binding");
    }
    const safeRun = input.runId.replace(/[^a-z0-9_]/gi, "_").toLowerCase();
    const slug = `verify_${safeRun}`.slice(0, 48);
    const dbName = `bop_org_${slug}`;
    const runRoot = resolve(this.opts.evidenceRunRoot, input.runId);
    mkdirSync(runRoot, { recursive: true });
    const stateFile = join(runRoot, "preview-serve.json");
    const [apiPort, webPort] = await (this.opts.allocatePorts ?? defaultPorts)();
    const args = [
      "tsx",
      join(this.opts.builderRoot, "scripts", "preview-serve.ts"),
      "start",
      "--run-root",
      this.opts.candidateRunRoot,
      "--sha",
      this.opts.candidateSha,
      "--api-bin",
      this.opts.apiBin,
      "--slug",
      slug,
      "--state-file",
      stateFile,
      "--api-port",
      String(apiPort),
      "--web-port",
      String(webPort),
      "--pg-host",
      this.opts.pg.host,
      "--pg-port",
      String(this.opts.pg.port),
      "--pg-admin-user",
      this.opts.pg.adminUser,
      "--pg-admin-password",
      this.opts.pg.adminPassword,
      "--pg-user",
      this.opts.pg.user,
      "--pg-password",
      this.opts.pg.password,
      "--db-name",
      dbName,
      "--redis-port",
      String(this.opts.redisPort),
      "--internal-token",
      this.opts.internalToken,
      "--reset-db",
      ...(this.opts.verifyEmail ? ["--verify-email", this.opts.verifyEmail] : []),
      ...(this.opts.verifyPassword ? ["--verify-password", this.opts.verifyPassword] : []),
    ];
    const runner = this.opts.runner ?? defaultRunner;
    await runner(this.command(), args, { cwd: this.opts.builderRoot });
    if (!existsSync(stateFile)) throw new Error("preview-serve did not write its state file");
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as PreviewServeProcessState;
    if (state.sha !== this.opts.candidateSha) throw new Error("preview-serve started an unexpected revision");

    const provider = this;
    return {
      provider: this.name,
      environmentId: `${slug}:${state.orgId}`,
      organizationId: state.orgId,
      datasetIdentity: this.opts.datasetIdentity,
      async attemptOperation(actor, operation, operationInput) {
        if (!provider.opts.operationExecutor) {
          throw new Error("candidate operation executor is not configured");
        }
        return provider.opts.operationExecutor(actor, operation, operationInput, state);
      },
      async dispose() {
        try {
          const stop = provider.opts.runner ?? defaultRunner;
          await stop(
            provider.command(),
            ["tsx", join(provider.opts.builderRoot, "scripts", "preview-serve.ts"), "stop", "--state-file", stateFile],
            { cwd: provider.opts.builderRoot }
          );
        } finally {
          await dropDatabase(provider.opts.pg, dbName);
        }
      },
    };
  }
}
