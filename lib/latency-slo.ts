import type { PerfReport } from "./perf";

/**
 * Revised latency SLOs. Samples are per-iteration average stage durations
 * across recorded iterations; pipeline wall excludes explicit human wait by
 * using time-to-approval for completed iterations only. Hard caps remain
 * plan 5m / implement 20m / review 5m unless overridden by env.
 */
export const LATENCY_SLO_TARGETS = {
  plan: { p50Ms: 240_000, p95Ms: 300_000 },
  implement: { p50Ms: 480_000, p95Ms: 900_000 },
  review: { p50Ms: 120_000, p95Ms: 240_000 },
  activePipeline: { p50Ms: 900_000, p95Ms: 1_500_000 },
} as const;

export type LatencySloMetricName = keyof typeof LATENCY_SLO_TARGETS;

export interface LatencySloMetric {
  name: LatencySloMetricName;
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
  targetP50Ms: number;
  targetP95Ms: number;
  met: boolean | null;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[index]!);
}

function metric(
  name: LatencySloMetricName,
  values: number[]
): LatencySloMetric {
  const sorted = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const target = LATENCY_SLO_TARGETS[name];
  const p50Ms = percentile(sorted, 50);
  const p95Ms = percentile(sorted, 95);
  return {
    name,
    samples: sorted.length,
    p50Ms,
    p95Ms,
    targetP50Ms: target.p50Ms,
    targetP95Ms: target.p95Ms,
    met:
      p50Ms === null || p95Ms === null
        ? null
        : p50Ms <= target.p50Ms && p95Ms <= target.p95Ms,
  };
}

export function evaluateLatencySlo(report: PerfReport): LatencySloMetric[] {
  const stageValues = (stage: "plan" | "implement" | "review"): number[] =>
    report.iterations
      .map((it) => it.stages.find((s) => s.stage === stage)?.avgMs ?? null)
      .filter((v): v is number => v !== null);
  const completedWall = report.iterations
    .filter((it) => it.status === "completed")
    .map((it) => it.timeToApprovalMs)
    .filter((v): v is number => v !== null);
  return [
    metric("plan", stageValues("plan")),
    metric("implement", stageValues("implement")),
    metric("review", stageValues("review")),
    metric("activePipeline", completedWall),
  ];
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "null";
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s - m * 60);
  return `${m}m${String(rem).padStart(2, "0")}s`;
}

export function formatLatencySlo(metrics: LatencySloMetric[]): string {
  const lines = ["## Latency SLOs", ""];
  lines.push("| Metric | Samples | p50 | Target p50 | p95 | Target p95 | Status |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const m of metrics) {
    lines.push(
      `| ${m.name} | ${m.samples} | ${fmtMs(m.p50Ms)} | ${fmtMs(m.targetP50Ms)} | ${fmtMs(m.p95Ms)} | ${fmtMs(m.targetP95Ms)} | ${
        m.met === null ? "no-data" : m.met ? "met" : "missed"
      } |`
    );
  }
  return lines.join("\n");
}
