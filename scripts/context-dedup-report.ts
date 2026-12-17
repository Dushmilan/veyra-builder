/**
 * CLI: summarize the context-dedup A/B experiment results (quality first,
 * then performance) as markdown or JSON.
 *
 * Usage:
 *   npx tsx scripts/context-dedup-report.ts
 *   npx tsx scripts/context-dedup-report.ts --file data/experiments/context-dedup.jsonl
 *   npx tsx scripts/context-dedup-report.ts --min-samples 5
 *   npx tsx scripts/context-dedup-report.ts --json
 */

import {
  buildContextDedupReport,
  defaultContextDedupResultsPath,
  formatContextDedupReport,
  readContextDedupRecords,
} from "../worker/context-dedup";

interface CliArgs {
  filePath?: string;
  minSamplesPerArm?: number;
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
    } else if (arg === "--file" || arg === "-f") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--file requires a path");
      i += 1;
      args.filePath = value;
    } else if (arg.startsWith("--file=")) {
      args.filePath = arg.slice("--file=".length);
    } else if (arg === "--min-samples") {
      const value = argv[i + 1];
      if (value === undefined) throw new Error("--min-samples requires a positive integer");
      i += 1;
      args.minSamplesPerArm = parsePositiveInt("--min-samples", value);
    } else if (arg.startsWith("--min-samples=")) {
      args.minSamplesPerArm = parsePositiveInt("--min-samples", arg.slice("--min-samples=".length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function parsePositiveInt(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be a positive integer, got ${JSON.stringify(raw)}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${flag} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function usage(): string {
  return [
    "Usage: npx tsx scripts/context-dedup-report.ts [options]",
    "",
    "Options:",
    "  -f, --file <path>        JSONL results file (default: data/experiments/context-dedup.jsonl)",
    "      --min-samples <n>    Minimum runs per arm required for a quality verdict (default: 1)",
    "      --json               Print the raw report JSON instead of markdown",
    "  -h, --help               Show this help",
  ].join("\n");
}

function main(): void {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`context-dedup-report: ${(err as Error).message}`);
    console.error(usage());
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log(usage());
    return;
  }
  try {
    const filePath = args.filePath ?? defaultContextDedupResultsPath();
    const records = readContextDedupRecords(filePath);
    if (records.length === 0) {
      console.error(`context-dedup-report: no experiment records found at ${filePath}`);
      process.exitCode = 1;
      return;
    }
    const report = buildContextDedupReport(records, {
      minSamplesPerArm: args.minSamplesPerArm,
    });
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      process.stdout.write(formatContextDedupReport(report));
    }
  } catch (err) {
    console.error(`context-dedup-report: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

main();
