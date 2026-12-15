/**
 * CLI: print the iteration performance report as markdown (or JSON).
 *
 * Usage:
 *   npx tsx scripts/perf-report.ts
 *   npx tsx scripts/perf-report.ts --iteration 12
 *   npx tsx scripts/perf-report.ts --db data/builder.db
 *   npx tsx scripts/perf-report.ts --json
 */

import { computeIterationPerf, formatPerfReport } from "../lib/perf";

interface CliArgs {
  iterationId?: number;
  dbPath?: string;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--json") {
      args.json = true;
    } else if (arg === "--iteration" || arg === "-i") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--iteration requires an id");
      i += 1;
      args.iterationId = parseIterationId(value);
    } else if (arg.startsWith("--iteration=")) {
      args.iterationId = parseIterationId(arg.slice("--iteration=".length));
    } else if (arg === "--db") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--db requires a path");
      i += 1;
      args.dbPath = value;
    } else if (arg.startsWith("--db=")) {
      args.dbPath = arg.slice("--db=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function parseIterationId(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`--iteration must be a positive integer, got ${JSON.stringify(raw)}`);
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`--iteration must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return id;
}

function usage(): string {
  return [
    "Usage: npx tsx scripts/perf-report.ts [options]",
    "",
    "Options:",
    "  -i, --iteration <id>   Report one iteration id",
    "      --db <path>        SQLite database path (default: lib/db getDb())",
    "      --json             Print the raw report JSON instead of markdown",
    "  -h, --help             Show this help",
  ].join("\n");
}

function main(): void {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`perf-report: ${(err as Error).message}`);
    console.error(usage());
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log(usage());
    return;
  }
  try {
    const report = computeIterationPerf({
      dbPath: args.dbPath,
      iterationId: args.iterationId,
    });
    if (args.iterationId !== undefined && report.iterations.length === 0) {
      console.error(`perf-report: iteration ${args.iterationId} not found`);
      process.exitCode = 1;
      return;
    }
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      process.stdout.write(formatPerfReport(report));
    }
  } catch (err) {
    console.error(`perf-report: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

main();
