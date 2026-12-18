import { describe, expect, test } from "vitest";
import type { PerfReport } from "./perf";
import {
  LATENCY_SLO_TARGETS,
  evaluateLatencySlo,
  formatLatencySlo,
} from "./latency-slo";

function reportWith(samples: {
  plan?: number[];
  implement?: number[];
  review?: number[];
  completed?: Array<number | null>;
}): PerfReport {
  const count = Math.max(
    samples.plan?.length ?? 0,
    samples.implement?.length ?? 0,
    samples.review?.length ?? 0,
    samples.completed?.length ?? 0
  );
  const iterations = Array.from({ length: count }, (_, index) => ({
    status: index < (samples.completed?.length ?? 0) ? "completed" : "escalated",
    timeToApprovalMs: samples.completed?.[index] ?? null,
    stages: (["plan", "implement", "review"] as const).flatMap((stage) => {
      const value = samples[stage]?.[index];
      return value === undefined ? [] : [{ stage, avgMs: value }];
    }),
  }));
  return { iterations } as unknown as PerfReport;
}

describe("latency SLOs", () => {
  test("computes nearest-rank p50/p95 and marks targets met or missed", () => {
    const metrics = evaluateLatencySlo(
      reportWith({
        plan: [100_000, 200_000, 250_000, 310_000],
        implement: [300_000, 400_000],
        review: [60_000, 90_000],
        completed: [500_000, 900_000],
      })
    );
    expect(metrics.map((m) => m.name)).toEqual([
      "plan",
      "implement",
      "review",
      "activePipeline",
    ]);
    const plan = metrics[0]!;
    expect(plan.samples).toBe(4);
    expect(plan.p50Ms).toBe(200_000);
    expect(plan.p95Ms).toBe(310_000);
    expect(plan.met).toBe(false);
    expect(metrics[1]).toMatchObject({ p50Ms: 300_000, p95Ms: 400_000, met: true });
    expect(metrics[2]).toMatchObject({ p50Ms: 60_000, met: true });
    expect(metrics[3]).toMatchObject({ p50Ms: 500_000, p95Ms: 900_000, met: true });
  });

  test("reports no-data metrics and formats target/status rows", () => {
    const metrics = evaluateLatencySlo(reportWith({}));
    expect(metrics.every((m) => m.samples === 0 && m.p50Ms === null && m.met === null)).toBe(true);
    const markdown = formatLatencySlo(metrics);
    expect(markdown).toContain("## Latency SLOs");
    expect(markdown).toContain("| plan | 0 | null | 4m00s | null | 5m00s | no-data |");
    expect(markdown).toContain(
      `| implement | 0 | null | 8m00s | null | 15m00s | no-data |`
    );
    expect(LATENCY_SLO_TARGETS.review.p50Ms).toBe(120_000);
  });
});
