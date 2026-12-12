import { describe, expect, test } from "vitest";
import { REQUEST_AREAS, buildRequestPayload, parseRequestInput } from "./request-input";

describe("customer request input", () => {
  test("valid input passes through trimmed", () => {
    expect(
      parseRequestInput({ title: "  Faster checkout  ", description: "  Under 30s. ", area: "checkout" })
    ).toEqual({
      ok: true,
      value: { title: "Faster checkout", description: "Under 30s.", area: "checkout" },
    });
  });

  test("title and description are required", () => {
    expect(parseRequestInput({ title: "   ", description: "real", area: "homepage" })).toMatchObject({
      ok: false,
    });
    expect(parseRequestInput({ title: "real", description: "   ", area: "homepage" })).toMatchObject({
      ok: false,
    });
    const missing = parseRequestInput({ title: "", description: "", area: "homepage" });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/title/i);
  });

  test("area must come from the selector", () => {
    expect(parseRequestInput({ title: "t", description: "d", area: "database" }).ok).toBe(false);
    for (const area of REQUEST_AREAS) {
      expect(parseRequestInput({ title: "t", description: "d", area }).ok).toBe(true);
    }
  });

  test("payload maps description to goals and area to a hint tag", () => {
    expect(buildRequestPayload({ description: "Under 30s.", area: "checkout" })).toEqual({
      goals: ["Under 30s."],
      fileHints: ["area:checkout"],
    });
  });
});
