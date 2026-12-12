import { describe, expect, test } from "vitest";
import {
  assertRoleForTransition,
  parseRole,
  requiresOwner,
  roleFromRequest,
} from "./roles";

describe("customer roles (owner vs customer)", () => {
  test("parseRole fails closed to customer", () => {
    expect(parseRole("owner")).toBe("owner");
    expect(parseRole("customer")).toBe("customer");
    expect(parseRole(undefined)).toBe("customer");
    expect(parseRole("admin")).toBe("customer");
    expect(parseRole("OWNER")).toBe("customer");
    expect(parseRole("")).toBe("customer");
  });

  test("roleFromRequest prefers the explicit body field over the header", () => {
    const req = (headers?: Record<string, string>) => new Request("http://builder.local/api/specs", { headers });
    expect(roleFromRequest(req())).toBe("customer");
    expect(roleFromRequest(req({ "x-veyra-role": "owner" }))).toBe("owner");
    expect(roleFromRequest(req({ "x-veyra-role": "owner" }), "customer")).toBe("customer");
    expect(roleFromRequest(req(), "owner")).toBe("owner");
    expect(roleFromRequest(req({ "x-veyra-role": "root" }))).toBe("customer");
  });

  test("only draft -> submitted is customer-safe", () => {
    expect(requiresOwner("draft", "submitted")).toBe(false);
    for (const [from, to] of [
      ["submitted", "approved"],
      ["submitted", "rejected"],
      ["approved", "superseded"],
      ["rejected", "draft"],
    ] as const) {
      expect(requiresOwner(from, to)).toBe(true);
    }
  });

  test("customers can submit drafts; owners can do everything", () => {
    expect(() => assertRoleForTransition("draft", "submitted", "customer")).not.toThrow();
    expect(() => assertRoleForTransition("draft", "submitted", "owner")).not.toThrow();
    expect(() => assertRoleForTransition("submitted", "approved", "customer")).toThrow(/owner required/);
    expect(() => assertRoleForTransition("submitted", "rejected", "customer")).toThrow(/owner required/);
    expect(() => assertRoleForTransition("approved", "superseded", "customer")).toThrow(/owner required/);
    expect(() => assertRoleForTransition("submitted", "approved", "owner")).not.toThrow();
  });
});
