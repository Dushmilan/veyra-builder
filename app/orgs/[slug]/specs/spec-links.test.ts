import { describe, expect, test } from "vitest";
import {
  allowedNextStatuses,
  previewFeedbackUrlFor,
  previewUrlFor,
  statusPillClass,
} from "./spec-links";

describe("customer progress helpers", () => {
  test("preview links target the :4000 proxy host with the feedback endpoint", () => {
    expect(previewUrlFor("acme")).toBe("http://org-acme.localhost:4000");
    expect(previewFeedbackUrlFor("acme")).toBe("http://org-acme.localhost:4000/__veyra/feedback");
  });

  test("every spec status maps to a chip tone", () => {
    expect(statusPillClass("draft")).toBe("");
    expect(statusPillClass("submitted")).toBe("");
    expect(statusPillClass("approved")).toBe("good");
    expect(statusPillClass("rejected")).toBe("bad");
    expect(statusPillClass("superseded")).toBe("bad");
    expect(statusPillClass("bogus")).toBe("");
  });

  test("next transitions mirror the status machine", () => {
    expect(allowedNextStatuses("draft")).toEqual(["submitted"]);
    expect(allowedNextStatuses("submitted")).toEqual(["approved", "rejected"]);
    expect(allowedNextStatuses("approved")).toEqual(["superseded"]);
    expect(allowedNextStatuses("rejected")).toEqual(["draft"]);
    expect(allowedNextStatuses("superseded")).toEqual([]);
  });
});
