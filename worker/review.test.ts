import { describe, expect, test, beforeAll } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { TaskContract } from "../lib/contracts";
import { APP_THEME_PRESETS } from "../lib/app-theme";
import type { AgentResult, RunAgentArgs } from "./agent";
import {
  blockingDefects,
  runReview,
  validateReviewReport,
  type ReviewDefect,
  type RunReviewArgs,
} from "./review";

// Hermetic data root (same pattern as worker/capture-review.test.ts):
// runReview copies screenshots into data/reviews/<iterationId>/attempt-<n>/
// review-inputs/ before calling the agent, so tests point BUILDER_DATA_DIR
// at a temp dir and the filesystem prep runs against it for real.
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-review-${process.pid}`);
const DATA_DIR = process.env.BUILDER_DATA_DIR;

beforeAll(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function contractFixture(): TaskContract {
  return {
    objective: "Add a project summary card to the dashboard",
    requirements: ["Card shows project name and progress"],
    affectedPages: ["dashboard"],
    reuseComponents: ["Card", "Badge"],
    allowedPaths: ["frontend/src/app/dashboard/page.tsx"],
    protectedPaths: [],
    exclusions: ["No new API endpoints"],
    acceptanceCriteria: ["Summary card is visible above the fold"],
    testRequirements: ["Component test renders the card"],
  };
}

function defect(id: string, severity: ReviewDefect["severity"], extra: Record<string, unknown> = {}) {
  return {
    id,
    screenshot: "dashboard-1440x900.png",
    component: "SummaryCard",
    severity,
    description: "card overlaps the header",
    expected: "card sits below the header without overlap",
    recommendation: "add top margin to the card container",
    verification: "re-capture dashboard at 1440x900 and confirm no overlap",
    ...extra,
  } as ReviewDefect;
}

function validReport(defects: ReviewDefect[], verdict?: "pass" | "correction") {
  const blocking = defects.some((d) => d.severity === "critical" || d.severity === "high");
  return { verdict: verdict ?? (blocking ? "correction" : "pass"), defects };
}

interface FakeAgent {
  fn: (args: RunAgentArgs) => Promise<AgentResult>;
  calls: RunAgentArgs[];
}

/** Scripted runAgent fake: returns finalText per call index (last repeats). */
function fakeAgent(texts: string[]): FakeAgent {
  const calls: RunAgentArgs[] = [];
  const fn = async (args: RunAgentArgs): Promise<AgentResult> => {
    const text = texts[Math.min(calls.length, texts.length - 1)] ?? "";
    calls.push({ ...args, files: args.files ? [...args.files] : args.files });
    return {
      commitSha: "0".repeat(40),
      sessionId: "ses_fake_review",
      usage: { input: 1, output: 1, total: 2 },
      finalText: text,
      role: "review",
    };
  };
  return { fn, calls };
}

/** Write a fake screenshot OUTSIDE any review bind (as Task 8 capture paths are). */
function writeShot(name: string, bytes: string, subdir = "source-shots"): string {
  const dir = join(DATA_DIR, subdir);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

function reviewArgs(overrides: Partial<RunReviewArgs> = {}): RunReviewArgs {
  return {
    slug: "acme",
    iterationId: 9101,
    attempt: 0,
    contract: contractFixture(),
    candidateShots: [],
    referenceShots: [],
    ...overrides,
  };
}

describe("blockingDefects", () => {
  test("filters medium/low, keeps critical/high in order", () => {
    const report = {
      verdict: "correction" as const,
      defects: [defect("D1", "medium"), defect("D2", "high"), defect("D3", "low"), defect("D4", "critical")],
    };
    expect(blockingDefects(report).map((x) => x.id)).toEqual(["D2", "D4"]);
  });

  test("medium-only report has no blocking defects", () => {
    expect(blockingDefects({ verdict: "pass", defects: [defect("D1", "medium")] })).toEqual([]);
  });
});

describe("validateReviewReport", () => {
  test("accepts a pass report with only medium/low defects and strips unknown fields", () => {
    const input = { ...validReport([defect("D1", "medium")]), extraTopLevel: "drop me" };
    const out = validateReviewReport(input);
    expect(out.verdict).toBe("pass");
    expect(out.defects).toHaveLength(1);
    expect((out as unknown as Record<string, unknown>).extraTopLevel).toBeUndefined();
    expect(out.defects[0]).toEqual(defect("D1", "medium"));
  });

  test("correction without critical/high is a schema error", () => {
    expect(() => validateReviewReport({ verdict: "correction", defects: [defect("D1", "medium")] })).toThrow();
    expect(() => validateReviewReport({ verdict: "correction", defects: [] })).toThrow();
  });

  test("correction with a high defect is valid", () => {
    const out = validateReviewReport(validReport([defect("D1", "high")]));
    expect(out.verdict).toBe("correction");
  });

  test("pass carrying critical/high defects is a schema error (critical/high block)", () => {
    expect(() => validateReviewReport(validReport([defect("D1", "high")], "pass"))).toThrow(/critical\/high|blocking/);
    expect(() => validateReviewReport(validReport([defect("D1", "critical")], "pass"))).toThrow();
    expect(() =>
      validateReviewReport(validReport([defect("D1", "medium"), defect("D2", "high")], "pass"))
    ).toThrow();
  });

  test("pass with only medium/low defects remains valid", () => {
    const out = validateReviewReport(
      validReport([defect("D1", "medium"), defect("D2", "low")], "pass")
    );
    expect(out.verdict).toBe("pass");
    expect(out.defects.map((d) => d.id)).toEqual(["D1", "D2"]);
  });

  test("malformed inputs throw", () => {
    expect(() => validateReviewReport(null)).toThrow();
    expect(() => validateReviewReport([validReport([])])).toThrow();
    expect(() => validateReviewReport({ verdict: "fail", defects: [] })).toThrow();
    expect(() => validateReviewReport({ verdict: "pass" })).toThrow();
    expect(() => validateReviewReport({ verdict: "pass", defects: "nope" })).toThrow();
    expect(() => validateReviewReport({ verdict: "pass", defects: [null] })).toThrow();
    // Unknown severity.
    expect(() => validateReviewReport(validReport([defect("D1", "blocker" as never)]))).toThrow();
    // Missing required field (recommendation).
    const missing = defect("D1", "low") as unknown as Record<string, unknown>;
    delete missing.recommendation;
    expect(() => validateReviewReport({ verdict: "pass", defects: [missing] })).toThrow();
    // Empty / blank defect id.
    expect(() => validateReviewReport(validReport([defect("", "low")]))).toThrow();
    expect(() => validateReviewReport(validReport([defect("  ", "low")]))).toThrow();
    // Non-string field.
    expect(() => validateReviewReport(validReport([defect("D1", "low", { description: 42 })]))).toThrow();
  });
});

describe("runReview", () => {
  test("invalid JSON retries once then throws /review schema/ with 2 calls", async () => {
    const run = fakeAgent(["not json at all", "{broken json"]);
    await expect(
      runReview(reviewArgs({ runAgentFn: run.fn, candidateShots: [writeShot("c1.png", "cand")] }))
    ).rejects.toThrow(/review schema/);
    expect(run.calls).toHaveLength(2);
  });

  test("empty finalText is a schema failure: retries once then throws", async () => {
    const run = fakeAgent(["", "   "]);
    await expect(
      runReview(reviewArgs({ runAgentFn: run.fn, candidateShots: [writeShot("c2.png", "cand")] }))
    ).rejects.toThrow(/review schema/);
    expect(run.calls).toHaveLength(2);
  });

  test("schema-invalid then valid (fenced JSON) succeeds on the retry, naming the error", async () => {
    const bad = JSON.stringify({ verdict: "correction", defects: [defect("D1", "medium")] });
    const good = JSON.stringify(validReport([defect("D1", "high")]));
    const run = fakeAgent([bad, "```json\n" + good + "\n```"]);
    const out = await runReview(
      reviewArgs({ runAgentFn: run.fn, candidateShots: [writeShot("c3.png", "cand")], budget: 777 })
    );
    expect(out.verdict).toBe("correction");
    expect(out.defects.map((d) => d.id)).toEqual(["D1"]);
    expect(run.calls).toHaveLength(2);
    // Corrective prompt names the schema error and the budget passes through on both calls.
    expect(run.calls[1].prompt).toMatch(/schema/i);
    expect(run.calls[1].prompt).toContain("critical/high");
    expect(run.calls.map((c) => c.budget)).toEqual([777, 777]);
    expect(run.calls[0].role).toBe("review");
    expect(run.calls[0].iterationId).toBe(9101);
    expect(run.calls[0].attempt).toBe(0);
  });

  test("propagates the stage timeoutMs to every review runAgent turn (including schema retry)", async () => {
    const bad = JSON.stringify({ verdict: "correction", defects: [defect("D1", "medium")] });
    const good = JSON.stringify(validReport([]));
    const run = fakeAgent([bad, good]);
    await runReview(
      reviewArgs({
        runAgentFn: run.fn,
        candidateShots: [writeShot("c-timeout.png", "cand")],
        timeoutMs: 1_800_000,
      })
    );
    expect(run.calls).toHaveLength(2);
    expect(run.calls.map((c) => c.timeoutMs)).toEqual([1_800_000, 1_800_000]);
  });

  test("prose-wrapped JSON is extracted on the first call", async () => {
    const good = JSON.stringify(validReport([]));
    const run = fakeAgent([`Here is my review:\n${good}\nHope that helps!`]);
    const out = await runReview(
      reviewArgs({ runAgentFn: run.fn, candidateShots: [writeShot("c4.png", "cand")] })
    );
    expect(out).toEqual({ verdict: "pass", defects: [] });
    expect(run.calls).toHaveLength(1);
  });

  test("pass-with-blocking first reply triggers the schema retry, coherent second reply wins", async () => {
    const bad = JSON.stringify(validReport([defect("D1", "high")], "pass"));
    const good = JSON.stringify(validReport([]));
    const run = fakeAgent([bad, good]);
    const out = await runReview(
      reviewArgs({ runAgentFn: run.fn, candidateShots: [writeShot("c4b.png", "cand")] })
    );
    expect(out).toEqual({ verdict: "pass", defects: [] });
    expect(run.calls).toHaveLength(2);
  });

  test("copies shots into the bound review dir, references ahead of candidates, labeled in prompt", async () => {
    // Same basename in different version dirs, as Task 8 writes them.
    const ref = writeShot("dashboard-1440x900.png", "REFBYTES", "reviews/41/attempt-0");
    const cand1 = writeShot("dashboard-1440x900.png", "CANDBYTES1", "reviews/42/attempt-0");
    const cand2 = writeShot("dashboard-390x844.png", "CANDBYTES2");
    const run = fakeAgent([JSON.stringify(validReport([]))]);

    await runReview(
      reviewArgs({
        iterationId: 9102,
        runAgentFn: run.fn,
        referenceShots: [ref],
        candidateShots: [cand1, cand2],
      })
    );

    expect(run.calls).toHaveLength(1);
    const call = run.calls[0];
    expect(call.role).toBe("review");
    expect(call.budget).toBeGreaterThan(0); // default budget when none supplied

    const inputsDir = join(DATA_DIR, "reviews", "9102", "attempt-0", "review-inputs");
    const files = call.files ?? [];
    // Reference ahead of candidates, all under the bound review-inputs dir.
    expect(files).toHaveLength(3);
    for (const f of files) {
      expect(f.startsWith(inputsDir)).toBe(true);
      expect(existsSync(f)).toBe(true);
    }
    expect(files[0]).toContain("reference-1-dashboard-1440x900.png");
    expect(files[1]).toContain("candidate-1-dashboard-1440x900.png");
    expect(files[2]).toContain("candidate-2-dashboard-390x844.png");
    // Copies carry the source bytes (same basename in source dir did not collide).
    expect(readFileSync(files[0], "utf8")).toBe("REFBYTES");
    expect(readFileSync(files[1], "utf8")).toBe("CANDBYTES1");
    expect(readFileSync(files[2], "utf8")).toBe("CANDBYTES2");

    const prompt = call.prompt;
    // Prompt-injection guard + vision-only boundary + contract + schema + sequential ids.
    expect(prompt).toMatch(/untrusted/i);
    expect(prompt).toMatch(/VISION-ONLY REVIEW MODE/i);
    expect(prompt).toMatch(/Do not run shell commands, search or read the repository, or call tools/i);
    expect(prompt).toContain("Add a project summary card to the dashboard");
    expect(prompt).toContain("Summary card is visible above the fold");
    expect(prompt).toContain("verdict");
    expect(prompt).toContain("D1");
    // Labeling + pairing: ref/candidate 1 paired; candidate 2 has no reference.
    expect(prompt).toMatch(/reference/i);
    expect(prompt).toContain("candidate-2-dashboard-390x844.png");
    expect(prompt).toContain("no reference — judge against the contract");
  });

  test("review prompt requires judging whether the candidate visibly applies contract app.theme", async () => {
    const run = fakeAgent([JSON.stringify(validReport([]))]);
    const contract: TaskContract = {
      ...contractFixture(),
      appSpec: {
        specVersion: 1,
        app: {
          name: "Orbit Ops",
          tagline: "",
          timezone: "UTC",
          currency: "USD",
          theme: APP_THEME_PRESETS[0],
        },
        entities: [],
        rules: [],
        dashboards: [],
        navigation: [],
      },
    };
    await runReview(
      reviewArgs({
        contract,
        runAgentFn: run.fn,
        candidateShots: [writeShot("theme.png", "CAND")],
      })
    );
    const prompt = run.calls[0].prompt;
    expect(prompt).toMatch(/visibly applies.*theme/i);
    expect(prompt).toMatch(/missing, unapplied, or mismatched app\.theme/i);
    expect(prompt).toMatch(/high or critical/i);
    expect(prompt).toMatch(/VISION-ONLY REVIEW MODE/i);
  });

  test("includes concise capture evidence (readiness, console, network, page errors) in the review prompt", async () => {
    const attemptDir = join(DATA_DIR, "reviews", "9200", "attempt-0");
    mkdirSync(attemptDir, { recursive: true });
    const shot = join(attemptDir, "dashboard-1440x900.png");
    writeFileSync(shot, "CAND");
    writeFileSync(
      join(attemptDir, "evidence.json"),
      JSON.stringify({
        slug: "acme",
        versionId: 77,
        attempt: 0,
        capturedAt: "2026-01-01T00:00:00.000Z",
        baseUrl: "http://org-acme.localhost:4000",
        pages: [
          {
            target: "dashboard",
            path: "/orgs/O/dashboard",
            url: "http://org-acme.localhost:4000/orgs/O/dashboard",
            viewport: { width: 1440, height: 900 },
            status: "ok",
            ready: true,
            attempts: 2,
            timing: {
              startedAt: "2026-01-01T00:00:00.000Z",
              navigationMs: 120,
              readinessMs: 850,
              settleMs: 300,
              screenshotMs: 45,
              totalMs: 1400,
            },
            console: [
              { type: "error", text: "Failed to fetch /api/workspaces: 502 Bad Gateway" },
              { type: "warning", text: "hydration slow" },
            ],
            pageErrors: ["TypeError: Cannot read properties of undefined (reading 'id')"],
            failedRequests: [
              {
                url: "http://org-acme.localhost:4000/api/workspaces",
                method: "GET",
                resourceType: "fetch",
                failure: "net::ERR_ABORTED",
              },
            ],
            screenshot: shot,
          },
        ],
      })
    );
    const run = fakeAgent([JSON.stringify(validReport([]))]);
    await runReview(
      reviewArgs({
        iterationId: 9200,
        runAgentFn: run.fn,
        candidateShots: [shot],
      })
    );
    expect(run.calls).toHaveLength(1);
    const prompt = run.calls[0].prompt;
    expect(prompt).toContain("CAPTURE EVIDENCE");
    expect(prompt).toContain("dashboard @ 1440x900");
    expect(prompt).toMatch(/status=ok ready=true/);
    expect(prompt).toContain("attempts=2");
    expect(prompt).toContain("totalMs=1400");
    expect(prompt).toContain("navMs=120");
    expect(prompt).toContain("readyMs=850");
    expect(prompt).toContain("Failed to fetch /api/workspaces: 502 Bad Gateway");
    expect(prompt).toContain("TypeError: Cannot read properties of undefined");
    expect(prompt).toContain("GET http://org-acme.localhost:4000/api/workspaces (net::ERR_ABORTED)");
    expect(prompt).toMatch(/environment\/evidence failures/i);
    expect(prompt).toMatch(/distinguish application defects from environment/i);
  });

  test("no reference shots at all: every candidate noted as no-reference, files are candidates only", async () => {
    const run = fakeAgent([JSON.stringify(validReport([]))]);
    await runReview(
      reviewArgs({
        iterationId: 9103,
        runAgentFn: run.fn,
        referenceShots: [],
        candidateShots: [writeShot("only.png", "ONLY")],
      })
    );
    const files = run.calls[0].files ?? [];
    expect(files).toHaveLength(1);
    expect(files[0]).toContain("candidate-1-only.png");
    expect(run.calls[0].prompt).toContain("no reference — judge against the contract");
  });

  test("missing screenshot source throws naming the path before any agent call", async () => {
    const missing = join(DATA_DIR, "source-shots", "does-not-exist.png");
    const run = fakeAgent([JSON.stringify(validReport([]))]);
    await expect(
      runReview(reviewArgs({ runAgentFn: run.fn, candidateShots: [missing] }))
    ).rejects.toThrow(/does-not-exist\.png/);
    expect(run.calls).toHaveLength(0);
  });

  test("transport throw from runAgentFn propagates immediately without a schema retry", async () => {
    const calls: RunAgentArgs[] = [];
    const fn = async (args: RunAgentArgs): Promise<AgentResult> => {
      calls.push(args);
      throw new Error("opencode run exited 137 (SIGKILL: budget kill?)");
    };
    await expect(
      runReview(reviewArgs({ runAgentFn: fn, candidateShots: [writeShot("c5.png", "cand")] }))
    ).rejects.toThrow(/opencode run exited 137/);
    expect(calls).toHaveLength(1);
  });
});
