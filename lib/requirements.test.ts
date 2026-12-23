import { describe, expect, test } from "vitest";
import {
  REQUIREMENT_LIMITS,
  answerRequirementClarification,
  emptyStructuredRequirement,
  hasOpenBlockingClarification,
  openBlockingClarifications,
  parseStructuredRequirement,
  type StructuredRequirement,
} from "./requirements";

function sample(): StructuredRequirement {
  return parseStructuredRequirement({
    intent: [{ value: "Let customers reschedule bookings", source: "explicit" }],
    businessContext: [
      { value: "Booking management page", source: "baseline", evidence: "app-spec.entities.bookings" },
    ],
    expectedBehavior: [
      { value: "Authorized users can change a booking date", source: "explicit" },
      { value: "Status stays confirmed after reschedule", source: "inferred", evidence: "app-spec.workflows.booking" },
    ],
    scope: {
      area: "checkout",
      pages: [{ value: "/bookings", source: "explicit" }],
      entities: [{ value: "bookings", source: "baseline", evidence: "app-spec.entities.bookings" }],
      workflows: [],
    },
    constraints: [{ value: "Existing booking records are preserved", source: "explicit" }],
    acceptanceCriteria: [],
    clarifications: [
      {
        id: "reschedule-approval",
        question: "Does a reschedule need approval?",
        whyItMatters: "Determines whether a pending state and approval workflow are needed.",
        blocking: true,
        dimension: "expectedBehavior",
        status: "open",
      },
      {
        id: "notify-customer",
        question: "Should customers be notified?",
        whyItMatters: "Changes scope to include notifications.",
        blocking: false,
        status: "open",
      },
    ],
  });
}

describe("parseStructuredRequirement", () => {
  test("canonicalizes a full requirement and defaults missing parts", () => {
    const req = sample();
    expect(req.intent).toHaveLength(1);
    expect(req.scope.pages[0].value).toBe("/bookings");
    expect(req.clarifications.map((c) => c.id)).toEqual(["reschedule-approval", "notify-customer"]);

    const empty = parseStructuredRequirement({});
    expect(empty).toEqual(emptyStructuredRequirement());
  });

  test("rejects malformed input and unknown provenance", () => {
    expect(() => parseStructuredRequirement(null)).toThrow(/must be an object/);
    expect(() => parseStructuredRequirement([])).toThrow(/must be an object/);
    expect(() =>
      parseStructuredRequirement({ intent: [{ value: "x", source: "made-up" }] })
    ).toThrow(/source must be one of/);
    expect(() => parseStructuredRequirement({ intent: [{ value: "   ", source: "explicit" }] })).toThrow(
      /non-empty string/
    );
    expect(() => parseStructuredRequirement({ intent: [{ value: "x", source: "explicit" }].concat([]) })).not.toThrow();
  });

  test("inferred and baseline statements must carry evidence", () => {
    expect(() =>
      parseStructuredRequirement({ intent: [{ value: "x", source: "inferred" }] })
    ).toThrow(/evidence is required for source "inferred"/);
    expect(() =>
      parseStructuredRequirement({ intent: [{ value: "x", source: "baseline" }] })
    ).toThrow(/evidence is required for source "baseline"/);
    expect(() =>
      parseStructuredRequirement({ intent: [{ value: "x", source: "explicit" }] })
    ).not.toThrow();
  });

  test("caps statements, evidence, and clarifications", () => {
    expect(() =>
      parseStructuredRequirement({
        intent: [{ value: "x".repeat(REQUIREMENT_LIMITS.statementChars + 1), source: "explicit" }],
      })
    ).toThrow(/exceeds/);
    expect(() =>
      parseStructuredRequirement({
        intent: Array.from({ length: REQUIREMENT_LIMITS.statementsPerDimension + 1 }, () => ({
          value: "x",
          source: "explicit",
        })),
      })
    ).toThrow(/exceeds/);
    expect(() =>
      parseStructuredRequirement({
        clarifications: [
          { id: "q1", question: "q", whyItMatters: "w", blocking: true, status: "open" },
          { id: "q1", question: "q2", whyItMatters: "w", blocking: true, status: "open" },
        ],
      })
    ).toThrow(/duplicates id/);
    expect(() =>
      parseStructuredRequirement({
        clarifications: [
          { id: "Bad Id!", question: "q", whyItMatters: "w", blocking: true, status: "open" },
        ],
      })
    ).toThrow(/must match/);
  });

  test("answered clarifications require an answer; open ones drop stray answers", () => {
    expect(() =>
      parseStructuredRequirement({
        clarifications: [
          { id: "q1", question: "q", whyItMatters: "w", blocking: true, status: "answered" },
        ],
      })
    ).toThrow(/answer must be a non-empty string/);
    const req = parseStructuredRequirement({
      clarifications: [
        {
          id: "q1",
          question: "q",
          whyItMatters: "w",
          blocking: true,
          status: "open",
          answer: "ignored",
        },
      ],
    });
    expect(req.clarifications[0].answer).toBeUndefined();
  });
});

describe("clarifications", () => {
  test("only open blocking clarifications gate implementation", () => {
    const req = sample();
    expect(openBlockingClarifications(req).map((c) => c.id)).toEqual(["reschedule-approval"]);
    expect(hasOpenBlockingClarification(req)).toBe(true);

    const optionalOnly = parseStructuredRequirement({
      clarifications: [
        { id: "q1", question: "q", whyItMatters: "w", blocking: false, status: "open" },
      ],
    });
    expect(hasOpenBlockingClarification(optionalOnly)).toBe(false);
  });

  test("answering records a confirmed statement in the named dimension", () => {
    const req = sample();
    const next = answerRequirementClarification(req, "reschedule-approval", " No approval needed ", "2026-12-23T10:00:00.000Z");
    const answered = next.clarifications.find((c) => c.id === "reschedule-approval")!;
    expect(answered.status).toBe("answered");
    expect(answered.answer).toBe("No approval needed");
    expect(answered.answeredAt).toBe("2026-12-23T10:00:00.000Z");
    expect(next.expectedBehavior).toContainEqual({
      value: "No approval needed",
      source: "confirmed",
      evidence: "clarification:reschedule-approval",
    });
    expect(next.expectedBehavior).toHaveLength(req.expectedBehavior.length + 1);
    expect(hasOpenBlockingClarification(next)).toBe(false);
    // Original object is untouched.
    expect(req.clarifications[0].status).toBe("open");
  });

  test("answering with no dimension defaults to expectedBehavior", () => {
    const req = parseStructuredRequirement({
      clarifications: [
        { id: "q1", question: "q", whyItMatters: "w", blocking: true, status: "open" },
      ],
    });
    const next = answerRequirementClarification(req, "q1", "Only admins", "2026-12-23T10:00:00.000Z");
    expect(next.expectedBehavior).toEqual([
      { value: "Only admins", source: "confirmed", evidence: "clarification:q1" },
    ]);
  });

  test("unknown, already answered, or empty answers are rejected", () => {
    const req = sample();
    expect(() => answerRequirementClarification(req, "nope", "x", "t")).toThrow(/unknown clarification/);
    expect(() => answerRequirementClarification(req, "reschedule-approval", "  ", "t")).toThrow(
      /must not be empty/
    );
    const once = answerRequirementClarification(req, "reschedule-approval", "No", "t");
    expect(() => answerRequirementClarification(once, "reschedule-approval", "Yes", "t")).toThrow(
      /already answered/
    );
  });
});
