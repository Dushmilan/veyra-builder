import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "./db";
import { recordVersion } from "../worker/validate";
import { publishVersion, type PublishDeps } from "../worker/publish";
import { createSpec, readSpecPayload, getSpec } from "./specs";
import { getFeedback, submitFeedback, transitionFeedback } from "./feedback";
import {
  SPEC_PAYLOAD_CONTEXT_HASH,
  getEffectiveRequirement,
  getRequirementEnrichment,
  hasOpenBlockingQuestions,
  openBlockingClarificationsFor,
  recordClarificationAnswer,
  saveRequirementEnrichment,
} from "./requirement-store";
import type { StructuredRequirement } from "./requirements";

// Isolated sqlite root so the requirement-store suite never touches the
// developer checkout's data/ dir (same pattern as the specs/feedback suites).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-req-store-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-req-store-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

const SHA = "c".repeat(40);

function okDeps(): PublishDeps {
  let nextPort = 5210;
  return {
    buildRelease: async (_worktree, _versionId) => join("releases", String(_versionId)),
    findPorts: async () => {
      nextPort += 2;
      return { apiPort: nextPort, webPort: nextPort + 1000 };
    },
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
  };
}

function seedOrg(slug: string): number {
  const row = getDb()
    .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
    .get(slug, slug) as { id: number };
  return row.id;
}

function requirementWithQuestion(blocking = true): StructuredRequirement {
  return {
    intent: [{ value: "Let customers reschedule bookings", source: "explicit" }],
    businessContext: [],
    expectedBehavior: [{ value: "Change a booking date", source: "explicit" }],
    scope: { area: "checkout", pages: [], entities: [], workflows: [] },
    constraints: [],
    acceptanceCriteria: [],
    clarifications: [
      {
        id: "approval",
        question: "Does a reschedule need approval?",
        whyItMatters: "Adds an approval workflow if yes.",
        blocking,
        dimension: "expectedBehavior",
        status: "open",
      },
    ],
  };
}

describe("saveRequirementEnrichment + getEffectiveRequirement", () => {
  test("round-trips a requirement and upserts one row per subject", () => {
    seedOrg("store");
    const spec = createSpec({ slug: "store", title: "Reschedule" });
    const saved = saveRequirementEnrichment({
      slug: "store",
      subjectKind: "spec",
      subjectId: spec.id,
      mode: "fallback",
      contextHash: "abc123",
      requirement: requirementWithQuestion(),
    });
    expect(saved).toMatchObject({
      subjectKind: "spec",
      subjectId: spec.id,
      mode: "fallback",
      contextHash: "abc123",
    });
    expect(saved.requirement.clarifications).toHaveLength(1);

    saveRequirementEnrichment({
      slug: "store",
      subjectKind: "spec",
      subjectId: spec.id,
      mode: "llm",
      contextHash: "def456",
      requirement: requirementWithQuestion(false),
    });
    const rows = getDb()
      .prepare("SELECT COUNT(*) AS n FROM requirement_enrichments WHERE subject_kind = 'spec' AND subject_id = ?")
      .get(spec.id) as { n: number };
    expect(rows.n).toBe(1);
    const stored = getRequirementEnrichment("spec", spec.id);
    expect(stored?.mode).toBe("llm");
    expect(stored?.requirement.clarifications[0].blocking).toBe(false);
  });

  test("scopes subjects to the org and rejects malformed input", () => {
    seedOrg("scope-a");
    seedOrg("scope-b");
    const spec = createSpec({ slug: "scope-a", title: "Owned" });
    expect(() =>
      saveRequirementEnrichment({
        slug: "scope-b",
        subjectKind: "spec",
        subjectId: spec.id,
        mode: "fallback",
        contextHash: "abc",
        requirement: requirementWithQuestion(),
      })
    ).toThrow(/unknown spec/);
    expect(() =>
      saveRequirementEnrichment({
        slug: "ghost",
        subjectKind: "spec",
        subjectId: spec.id,
        mode: "fallback",
        contextHash: "abc",
        requirement: requirementWithQuestion(),
      })
    ).toThrow(/unknown organization/);
    expect(() =>
      saveRequirementEnrichment({
        slug: "scope-a",
        subjectKind: "spec",
        subjectId: spec.id,
        mode: "made-up" as never,
        contextHash: "abc",
        requirement: requirementWithQuestion(),
      })
    ).toThrow(/unknown enrichment mode/);
    expect(() =>
      saveRequirementEnrichment({
        slug: "scope-a",
        subjectKind: "spec",
        subjectId: spec.id,
        mode: "fallback",
        contextHash: "  ",
        requirement: requirementWithQuestion(),
      })
    ).toThrow(/contextHash/);
    expect(() =>
      saveRequirementEnrichment({
        slug: "scope-a",
        subjectKind: "spec",
        subjectId: spec.id,
        mode: "fallback",
        contextHash: "abc",
        requirement: { intent: "nope" } as never,
      })
    ).toThrow(/must be an array/);
  });

  test("a spec payload requirement is effective until an enrichment row exists", () => {
    seedOrg("effective");
    const spec = createSpec({
      slug: "effective",
      title: "Reschedule",
      payload: { requirement: requirementWithQuestion() },
    });
    expect(getEffectiveRequirement("spec", spec.id)).toEqual(requirementWithQuestion());
    expect(getRequirementEnrichment("spec", spec.id)).toBeNull();

    saveRequirementEnrichment({
      slug: "effective",
      subjectKind: "spec",
      subjectId: spec.id,
      mode: "llm",
      contextHash: "hash",
      requirement: requirementWithQuestion(false),
    });
    expect(getEffectiveRequirement("spec", spec.id)?.clarifications[0].blocking).toBe(false);
  });

  test("feedback requirements come only from stored enrichments", async () => {
    seedOrg("feed");
    const v = recordVersion({ slug: "feed", commitSha: SHA, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v, okDeps());
    const fb = submitFeedback({ slug: "feed", message: "reschedule button missing" });
    expect(getEffectiveRequirement("feedback", fb.id)).toBeNull();
    expect(hasOpenBlockingQuestions("feedback", fb.id)).toBe(false);

    saveRequirementEnrichment({
      slug: "feed",
      subjectKind: "feedback",
      subjectId: fb.id,
      mode: "fallback",
      contextHash: "hash",
      requirement: requirementWithQuestion(),
    });
    expect(getEffectiveRequirement("feedback", fb.id)?.clarifications).toHaveLength(1);
    expect(hasOpenBlockingQuestions("feedback", fb.id)).toBe(true);
    expect(openBlockingClarificationsFor("feedback", fb.id).map((c) => c.id)).toEqual(["approval"]);
  });
});

describe("recordClarificationAnswer", () => {
  test("answers a payload requirement, persists the confirmed statement, and clears the blocker", () => {
    seedOrg("answer");
    const spec = createSpec({
      slug: "answer",
      title: "Reschedule",
      payload: { requirement: requirementWithQuestion() },
    });
    expect(hasOpenBlockingQuestions("spec", spec.id)).toBe(true);

    const next = recordClarificationAnswer({
      subjectKind: "spec",
      subjectId: spec.id,
      clarificationId: "approval",
      answer: "No approval needed",
      answeredAt: "2026-12-23T10:00:00.000Z",
    });
    expect(next.clarifications[0]).toMatchObject({
      id: "approval",
      status: "answered",
      answer: "No approval needed",
      answeredAt: "2026-12-23T10:00:00.000Z",
    });
    expect(next.expectedBehavior).toContainEqual({
      value: "No approval needed",
      source: "confirmed",
      evidence: "clarification:approval",
    });
    expect(hasOpenBlockingQuestions("spec", spec.id)).toBe(false);
    // Persisted in the store; the original spec payload is untouched.
    const stored = getRequirementEnrichment("spec", spec.id);
    expect(stored?.mode).toBe("fallback");
    expect(stored?.contextHash).toBe(SPEC_PAYLOAD_CONTEXT_HASH);
    expect(stored?.requirement.clarifications[0].status).toBe("answered");
    expect(readSpecPayload(getSpec(spec.id)!)?.requirement?.clarifications[0].status).toBe("open");
  });

  test("keeps the existing enrichment mode/context hash when updating", () => {
    seedOrg("keep");
    const spec = createSpec({ slug: "keep", title: "Reschedule" });
    saveRequirementEnrichment({
      slug: "keep",
      subjectKind: "spec",
      subjectId: spec.id,
      mode: "llm",
      contextHash: "deadbeef",
      requirement: requirementWithQuestion(),
    });
    recordClarificationAnswer({
      subjectKind: "spec",
      subjectId: spec.id,
      clarificationId: "approval",
      answer: "Yes, manager approval",
      answeredAt: "2026-12-23T10:00:00.000Z",
    });
    const stored = getRequirementEnrichment("spec", spec.id);
    expect(stored?.mode).toBe("llm");
    expect(stored?.contextHash).toBe("deadbeef");
    expect(stored?.requirement.clarifications[0].answer).toBe("Yes, manager approval");
  });

  test("answering the last blocking question requeues a needs-clarification feedback item", async () => {
    seedOrg("requeue");
    const v = recordVersion({ slug: "requeue", commitSha: SHA, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v, okDeps());
    const fb = submitFeedback({ slug: "requeue", message: "move the CTA" });
    saveRequirementEnrichment({
      slug: "requeue",
      subjectKind: "feedback",
      subjectId: fb.id,
      mode: "fallback",
      contextHash: "hash",
      requirement: requirementWithQuestion(true),
    });
    transitionFeedback(fb.id, "analyzing");
    transitionFeedback(fb.id, "needs-clarification");
    expect(getFeedback(fb.id)?.status).toBe("needs-clarification");

    recordClarificationAnswer({
      subjectKind: "feedback",
      subjectId: fb.id,
      clarificationId: "approval",
      answer: "No approval needed",
      answeredAt: "2026-12-23T10:00:00.000Z",
    });
    expect(getFeedback(fb.id)?.status).toBe("pending");
  });

  test("answering an optional question never requeues a parked item", async () => {
    seedOrg("requeue-optional");
    const v = recordVersion({ slug: "requeue-optional", commitSha: SHA, result: { ok: true, checks: [], buildLog: "" } });
    await publishVersion(v, okDeps());
    const fb = submitFeedback({ slug: "requeue-optional", message: "tweak copy" });
    saveRequirementEnrichment({
      slug: "requeue-optional",
      subjectKind: "feedback",
      subjectId: fb.id,
      mode: "fallback",
      contextHash: "hash",
      requirement: requirementWithQuestion(false),
    });
    transitionFeedback(fb.id, "analyzing");
    transitionFeedback(fb.id, "needs-clarification");
    recordClarificationAnswer({
      subjectKind: "feedback",
      subjectId: fb.id,
      clarificationId: "approval",
      answer: "Formal tone",
      answeredAt: "2026-12-23T10:00:00.000Z",
    });
    expect(getFeedback(fb.id)?.status).toBe("needs-clarification");
  });

  test("rejects unknown subjects, missing requirements, bad ids, empty and duplicate answers", () => {
    seedOrg("reject");
    const plainSpec = createSpec({ slug: "reject", title: "No requirement" });
    expect(() =>
      recordClarificationAnswer({
        subjectKind: "spec",
        subjectId: plainSpec.id,
        clarificationId: "approval",
        answer: "x",
      })
    ).toThrow(/no structured requirement/);
    expect(() =>
      recordClarificationAnswer({
        subjectKind: "spec",
        subjectId: 999_999,
        clarificationId: "approval",
        answer: "x",
      })
    ).toThrow(/unknown spec/);

    const spec = createSpec({
      slug: "reject",
      title: "With requirement",
      payload: { requirement: requirementWithQuestion() },
    });
    expect(() =>
      recordClarificationAnswer({
        subjectKind: "spec",
        subjectId: spec.id,
        clarificationId: "nope",
        answer: "x",
      })
    ).toThrow(/unknown clarification/);
    expect(() =>
      recordClarificationAnswer({
        subjectKind: "spec",
        subjectId: spec.id,
        clarificationId: "approval",
        answer: "   ",
      })
    ).toThrow(/must not be empty/);
    recordClarificationAnswer({
      subjectKind: "spec",
      subjectId: spec.id,
      clarificationId: "approval",
      answer: "No",
    });
    expect(() =>
      recordClarificationAnswer({
        subjectKind: "spec",
        subjectId: spec.id,
        clarificationId: "approval",
        answer: "Yes",
      })
    ).toThrow(/already answered/);
  });
});
