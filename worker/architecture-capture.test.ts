import { describe, expect, test } from "vitest";
import type { TaskContract } from "../lib/contracts";
import { resolveReviewTargetsDetailed } from "./capture-review";

describe("architecture policy capture targets", () => {
  test("resolves explicit business-specific routes introduced under the org shell", () => {
    const contract = {
      affectedPages: ["/orgs/[orgId]/billing", "/orgs/[orgId]/app/invoices"],
    } as unknown as TaskContract;
    const resolution = resolveReviewTargetsDetailed(contract, "clinic-stock", { spec: null });
    expect(resolution.rejected).toEqual([]);
    expect(resolution.source).toBe("contract");
    expect(resolution.targets.map((target) => target.key)).toEqual(
      expect.arrayContaining(["custom:billing", "entity-invoices"])
    );
    for (const target of resolution.targets) {
      expect(target.path).toMatch(/^\/orgs\/[0-9a-f-]+\/(billing|app\/invoices)$/);
    }
  });

  test("resolves custom routes under the org shell when an App Spec is present", () => {
    const spec = {
      entities: {
        clients: { name: "Client", pluralName: "Clients" },
      },
    };
    const contract = {
      affectedPages: [
        "/orgs/[orgId]/app/clients",
        "/orgs/[orgId]/app/invoices",
        "/orgs/[orgId]/billing",
        "/orgs/[orgId]/app/invoices/[invoiceId]",
      ],
    } as unknown as TaskContract;
    const resolution = resolveReviewTargetsDetailed(contract, "clinic-stock", { spec });
    expect(resolution.source).toBe("app-spec");
    const keys = resolution.targets.map((target) => target.key);
    // Declared entity routes still resolve to the App Spec entity target;
    // concrete business-specific routes resolve as custom targets.
    expect(keys).toEqual(expect.arrayContaining(["entity-clients", "custom:app/invoices", "custom:billing"]));
    const customApp = resolution.targets.find((target) => target.key === "custom:app/invoices")!;
    expect(customApp.path).toMatch(/^\/orgs\/[0-9a-f-]+\/app\/invoices$/);
    const customBilling = resolution.targets.find((target) => target.key === "custom:billing")!;
    expect(customBilling.path).toMatch(/^\/orgs\/[0-9a-f-]+\/billing$/);
    // Placeholder business routes stay fail-closed even with an App Spec.
    expect(resolution.rejected.map((item) => item.raw)).toEqual([
      "/orgs/[orgId]/app/invoices/[invoiceId]",
    ]);
    expect(resolution.rejected[0]!.reason).toMatch(/not declared in the App Spec/);
  });

  test("keeps placeholder custom routes fail-closed", () => {
    const contract = {
      affectedPages: ["/orgs/[orgId]/billing/[invoiceId]"],
    } as unknown as TaskContract;
    const resolution = resolveReviewTargetsDetailed(contract, "clinic-stock", { spec: null });
    expect(resolution.targets).toEqual([]);
    expect(resolution.rejected).toHaveLength(1);
  });
});
