import { describe, expect, test } from "vitest";
// @ts-expect-error react-dom ships without declarations here (no new deps allowed)
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { PipelineProgress } from "../../../lib/pipeline-progress";
import { PipelineProgressView, formatDuration } from "./pipeline-progress-view";

function progress(overrides: Partial<PipelineProgress> = {}): PipelineProgress {
  const base: PipelineProgress = {
    currentStage: "implement",
    attempt: 1,
    stageStatus: "running",
    stageStartedAt: "2026-01-01T00:00:10.000Z",
    stageFinishedAt: null,
    lastActivityAt: "2026-01-01T00:00:28.000Z",
    lastActivitySource: "agent",
    elapsedMs: 90_000,
    timeoutMs: 120_000,
    remainingMs: 30_000,
    timeoutAt: "2026-01-01T00:02:00.000Z",
    timeoutExceeded: false,
    timing: {
      source: "agent",
      startedAt: "2026-01-01T00:00:00.000Z",
      elapsedMs: 90_000,
      timeoutMs: 120_000,
      remainingMs: 30_000,
      timeoutExceeded: false,
      timeoutAt: "2026-01-01T00:02:00.000Z",
    },
    agent: {
      runId: 42,
      stage: "implement",
      model: "opencode-go/muse-ember-1.1-free",
      attempt: 1,
      status: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: null,
      lastActivityAt: "2026-01-01T00:00:28.000Z",
      durationMs: null,
      timeoutMs: 120_000,
      toolCalls: 7,
      editCalls: 2,
      error: null,
    },
    pause: {
      paused: false,
      reason: null,
      label: null,
      stage: null,
      attempt: null,
      detail: null,
      at: null,
    },
    candidate: {
      versionId: 7,
      state: "candidate",
      awaitingPromotion: true,
      isActive: false,
      commitSha: "a".repeat(40),
      createdAt: "2026-01-01T00:00:00.000Z",
      label: "Version #7 · candidate awaiting promotion",
    },
    resume: {
      available: false,
      fromStage: null,
      attempt: 1,
      action: null,
      label: "Iteration is running",
      blockedReason: "iteration is already running",
    },
  };
  return { ...base, ...overrides };
}

describe("PipelineProgressView rendering", () => {
  test("formats durations for elapsed and timeout summaries", () => {
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(500)).toBe("500ms");
    expect(formatDuration(12_000)).toBe("12s");
    expect(formatDuration(90_000)).toBe("1m 30s");
    expect(formatDuration(3_600_000)).toBe("1h 0m");
  });

  test("renders running progress: stage/attempt, activity, timing, candidate and resume state", () => {
    const html = renderToStaticMarkup(createElement(PipelineProgressView, { progress: progress() }));

    expect(html).toContain('data-testid="pipeline-progress"');
    expect(html).toContain('data-testid="progress-current-stage"');
    expect(html).toContain("implement (running) · attempt 1");
    expect(html).toContain('data-testid="progress-last-activity"');
    expect(html).toContain("2026-01-01T00:00:28.000Z (agent)");
    expect(html).toContain('data-testid="progress-timing"');
    expect(html).toContain("1m 30s elapsed / 2m timeout · 30s remaining");
    expect(html).toContain("deadline 2026-01-01T00:02:00.000Z");
    expect(html).toContain('data-testid="progress-pause"');
    expect(html).toContain("Not paused");
    expect(html).toContain('data-testid="progress-candidate"');
    expect(html).toContain("Version #7 · candidate awaiting promotion");
    expect(html).toContain('data-testid="progress-resume"');
    expect(html).toContain("Resume unavailable — iteration is already running");
    expect(html).toContain('data-testid="progress-agent"');
    expect(html).toContain("Agent run #42");
    expect(html).toContain("7 tool calls");
  });

  test("renders paused diagnostics with reason, detail, awaiting candidate and resume action", () => {
    const paused = progress({
      currentStage: "gates",
      attempt: 2,
      stageStatus: "failed",
      elapsedMs: 25_000,
      timeoutMs: 60_000,
      remainingMs: 35_000,
      lastActivitySource: "stage",
      lastActivityAt: "2026-01-01T00:00:25.000Z",
      pause: {
        paused: true,
        reason: "gates",
        label: "Paused at validation gates",
        stage: "gates",
        attempt: 2,
        detail: "validation crashed: checkout gone",
        at: "2026-01-01T00:00:25.000Z",
      },
      resume: {
        available: true,
        fromStage: "gates",
        attempt: 2,
        action: "resume",
        label: "Resume from gates (attempt 2)",
        blockedReason: null,
      },
    });

    const html = renderToStaticMarkup(createElement(PipelineProgressView, { progress: paused }));

    expect(html).toContain("gates (failed) · attempt 2");
    expect(html).toContain('data-reason="gates"');
    expect(html).toContain("Paused at validation gates at gates [gates] — validation crashed: checkout gone");
    expect(html).toContain("Version #7 · candidate awaiting promotion");
    expect(html).toContain("Resume from gates (attempt 2) — resume action available");
    expect(html).toContain('data-testid="progress-resume"');
    expect(html).not.toContain("Not paused");
  });

  test("renders over-budget timing in the timeout state", () => {
    const over = progress({
      elapsedMs: 150_000,
      remainingMs: -30_000,
      timeoutExceeded: true,
    });
    const html = renderToStaticMarkup(createElement(PipelineProgressView, { progress: over }));
    expect(html).toContain("2m 30s elapsed / 2m timeout · over budget by 30s");
  });

  test("renders apply pause reason and no candidate state", () => {
    const applyPaused = progress({
      currentStage: "stage",
      attempt: 0,
      stageStatus: "failed",
      candidate: {
        versionId: null,
        state: null,
        awaitingPromotion: false,
        isActive: false,
        commitSha: null,
        createdAt: null,
        label: "No candidate version yet",
      },
      pause: {
        paused: true,
        reason: "apply",
        label: "Paused while applying the App Spec",
        stage: "stage",
        attempt: 0,
        detail: "apply app spec failed: HTTP 500",
        at: "2026-01-01T00:00:25.000Z",
      },
      resume: {
        available: true,
        fromStage: "stage",
        attempt: 0,
        action: "resume",
        label: "Resume from stage (attempt 0)",
        blockedReason: null,
      },
    });
    const html = renderToStaticMarkup(createElement(PipelineProgressView, { progress: applyPaused }));
    expect(html).toContain('data-reason="apply"');
    expect(html).toContain("[apply] — apply app spec failed: HTTP 500");
    expect(html).toContain("No candidate version yet");
    expect(html).toContain("Resume from stage (attempt 0) — resume action available");
  });
});
