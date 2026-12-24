import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { closeDb, runMigrations } from "../../../../lib/db";
import { createOrganization } from "../../../../lib/orgs";
import { saveBriefRevision } from "../../../../lib/customization-brief";
import { compileDiscoveredBlueprint, normalizeProvenance } from "../../../../lib/app-spec-contract";
import {
  getBlockingSpecDecisions,
  saveSpecProvenance,
} from "../../../../lib/spec-provenance-store";
import { resolveSpecDecisionAction, saveBlueprintAction } from "./actions";

const DB = join(tmpdir(), `veyra-setup-actions-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-setup-actions-data-${process.pid}`);
process.env.BUILDER_DB_PATH = DB;
process.env.BUILDER_DATA_DIR = DATA;

beforeAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
  runMigrations();
});

beforeEach(() => {
  runMigrations();
});

afterAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
});

let seq = 0;

function blueprint() {
  return compileDiscoveredBlueprint({
    spec: {
      specVersion: 1,
      app: { name: "Actions", tagline: "Action test", timezone: "UTC", currency: "USD" },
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
    setupForm: { sections: [] },
  });
}

function seedOrgWithProvenance(): { slug: string; revisionId: number } {
  seq += 1;
  const slug = `setup-actions-${seq}`;
  const org = createOrganization({
    name: `Setup Actions ${seq}`,
    slug,
    businessType: "services",
    tokenBudget: 500000,
  });
  const spec = blueprint();
  const revision = saveBriefRevision({ organizationId: org.id, blueprint: spec });
  saveSpecProvenance(revision.id, org.id, normalizeProvenance(spec, []));
  return { slug, revisionId: revision.id };
}

describe("setup provenance actions", () => {
  test("resolveSpecDecisionAction resolves a decision and returns remaining blockers", async () => {
    const { slug, revisionId } = seedOrgWithProvenance();
    const before = getBlockingSpecDecisions(revisionId);
    expect(before.length).toBeGreaterThan(0);
    const path = before.find((decision) => decision.path === "spec.app.currency")?.path ?? before[0]!.path;

    const fd = new FormData();
    fd.set("path", path);
    fd.set("origin", "operator_confirmed");
    fd.set("resolvedBy", "operator@example.com");
    const result = await resolveSpecDecisionAction(slug, fd);
    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.revisionId).toBe(revisionId);
      expect(result.blocking.map((decision) => decision.path)).not.toContain(path);
      expect(result.blocking.length).toBe(before.length - 1);
    }

    const missingEvidence = new FormData();
    missingEvidence.set("path", before[0]!.path);
    missingEvidence.set("origin", "customer_stated");
    const rejected = await resolveSpecDecisionAction(slug, missingEvidence);
    expect("error" in rejected && rejected.error).toMatch(/requires evidence/);
  });

  test("saveBlueprintAction carries provenance forward to the new revision", async () => {
    const { slug, revisionId } = seedOrgWithProvenance();
    const blockingBefore = getBlockingSpecDecisions(revisionId).map((decision) => decision.path);
    expect(blockingBefore.length).toBeGreaterThan(0);

    const fd = new FormData();
    fd.set("blueprintJson", JSON.stringify(blueprint()));
    fd.set("businessDescription", "Saved blueprint");
    const result = await saveBlueprintAction(slug, fd);
    expect("error" in result).toBe(false);
    if ("error" in result) return;

    expect(result.revision.id).not.toBe(revisionId);
    expect(getBlockingSpecDecisions(result.revision.id).map((decision) => decision.path)).toEqual(
      blockingBefore
    );
  });
});
