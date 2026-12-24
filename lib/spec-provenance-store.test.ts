import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, runMigrations } from "./db";
import { createOrganization } from "./orgs";
import { saveBriefRevision } from "./customization-brief";
import { compileDiscoveredBlueprint, normalizeProvenance } from "./app-spec-contract";
import {
  getBlockingSpecDecisions,
  getBlockingSpecDecisionsForOrg,
  getSpecProvenance,
  listSpecDecisions,
  resolveSpecDecision,
  saveSpecProvenance,
} from "./spec-provenance-store";

const DB = join(tmpdir(), `veyra-spec-provenance-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-spec-provenance-data-${process.pid}`);
process.env.BUILDER_DB_PATH = DB;
process.env.BUILDER_DATA_DIR = DATA;

beforeAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
  runMigrations();
});

afterAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
});

function blueprint() {
  return compileDiscoveredBlueprint({
    spec: {
      specVersion: 1,
      app: { name: "Prov", tagline: "Provenance test", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "items",
          name: "Item",
          pluralName: "Items",
          titleField: "title",
          fields: [{ key: "title", label: "Title", type: "text", required: true }],
          views: [{ key: "all", name: "All", type: "table", columns: ["title"] }],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Items", entity: "items" }],
    },
    setupForm: {
      sections: [
        {
          key: "seed",
          title: "Seed",
          questions: [
            {
              key: "initial_items",
              label: "Initial items",
              type: "table",
              entity: "items",
              columns: [{ key: "title", label: "Title", field: "title", type: "text" }],
            },
          ],
        },
      ],
    },
  });
}

describe("spec provenance store", () => {
  test("persists decisions, blocks on unresolved, and clears each resolved path", () => {
    const org = createOrganization({
      name: "Provenance Org",
      slug: "provenance-org",
      businessType: "services",
      tokenBudget: 500000,
    });
    const revision = saveBriefRevision({ organizationId: org.id, blueprint: blueprint() });
    const provenance = normalizeProvenance(blueprint(), []);
    saveSpecProvenance(revision.id, org.id, provenance);

    const stored = getSpecProvenance(revision.id);
    expect(stored?.decisions.length).toBe(provenance.decisions.length);
    expect(listSpecDecisions(revision.id).length).toBeGreaterThan(0);
    const blocking = getBlockingSpecDecisions(revision.id);
    expect(blocking.map((d) => d.path)).toEqual(
      expect.arrayContaining(["spec.app.currency", "spec.app.timezone"])
    );
    expect(getBlockingSpecDecisionsForOrg(org.id).decisions.length).toBe(blocking.length);

    const resolved = resolveSpecDecision(revision.id, "spec.app.currency", {
      resolvedBy: "operator@example.com",
    });
    expect(resolved.decisions.find((d) => d.path === "spec.app.currency")?.origin).toBe(
      "operator_confirmed"
    );
    expect(getBlockingSpecDecisions(revision.id).map((d) => d.path)).not.toContain(
      "spec.app.currency"
    );
    expect(() =>
      resolveSpecDecision(revision.id, "spec.app.currency", { resolvedBy: "operator@example.com" })
    ).toThrow(/not blocking/);

    for (const decision of getBlockingSpecDecisions(revision.id)) {
      resolveSpecDecision(revision.id, decision.path, { resolvedBy: "operator@example.com" });
    }
    expect(getBlockingSpecDecisionsForOrg(org.id).decisions).toEqual([]);
    const revisionRow = getSpecProvenance(revision.id)!;
    expect(revisionRow.decisions.every((d) => !d.blocking)).toBe(true);
  });
});
