import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, runMigrations } from "../../../../../lib/db";
import { createOrganization } from "../../../../../lib/orgs";
import { saveBriefRevision } from "../../../../../lib/customization-brief";
import { compileDiscoveredBlueprint, normalizeProvenance } from "../../../../../lib/app-spec-contract";
import { saveSpecProvenance } from "../../../../../lib/spec-provenance-store";
import { GET, POST } from "./route";

const DB = join(tmpdir(), `veyra-spec-decisions-route-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-spec-decisions-route-data-${process.pid}`);
process.env.BUILDER_DB_PATH = DB;
process.env.BUILDER_DATA_DIR = DATA;

beforeAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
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
      app: { name: "Decisions", tagline: "Route test", timezone: "UTC", currency: "USD" },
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

function seedOrgWithProvenance(): {
  slug: string;
  revisionId: number;
  blockingPaths: string[];
} {
  seq += 1;
  const slug = `spec-decisions-${seq}`;
  const org = createOrganization({
    name: `Spec Decisions ${seq}`,
    slug,
    businessType: "services",
    tokenBudget: 500000,
  });
  const spec = blueprint();
  const provenance = normalizeProvenance(spec, []);
  const revision = saveBriefRevision({ organizationId: org.id, blueprint: spec });
  saveSpecProvenance(revision.id, org.id, provenance);
  return {
    slug,
    revisionId: revision.id,
    blockingPaths: provenance.decisions
      .filter((decision) => decision.blocking)
      .map((decision) => decision.path),
  };
}

function getDecisions(slug: string): Promise<Response> {
  return GET(new Request(`http://builder.local/api/orgs/${slug}/spec-decisions`), {
    params: Promise.resolve({ slug }),
  });
}

function postDecision(slug: string, body: unknown): Promise<Response> {
  return POST(
    new Request(`http://builder.local/api/orgs/${slug}/spec-decisions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ slug }) }
  );
}

describe("GET/POST /api/orgs/[slug]/spec-decisions", () => {
  test("returns the provenance ledger and blocking decisions for the latest revision", async () => {
    const { slug, revisionId, blockingPaths } = seedOrgWithProvenance();
    const res = await getDecisions(slug);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      revisionId: number;
      provenance: { decisions: unknown[] };
      blocking: Array<{ path: string; assumptionClass: string }>;
    };
    expect(body.revisionId).toBe(revisionId);
    expect(body.blocking.map((decision) => decision.path).sort()).toEqual([...blockingPaths].sort());
    expect(body.blocking.map((decision) => decision.path)).toEqual(
      expect.arrayContaining(["spec.app.currency", "spec.app.timezone"])
    );
    expect(body.provenance.decisions.length).toBeGreaterThanOrEqual(body.blocking.length);
  });

  test("returns empty provenance for an organization without revisions and 404 for unknown organizations", async () => {
    seq += 1;
    const slug = `spec-decisions-empty-${seq}`;
    createOrganization({
      name: "Empty Decisions",
      slug,
      businessType: "services",
      tokenBudget: 500000,
    });
    const empty = await getDecisions(slug);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ revisionId: null, provenance: null, blocking: [] });

    const missing = await getDecisions("does-not-exist");
    expect(missing.status).toBe(404);
  });

  test("validates request bodies and resolves one decision at a time", async () => {
    const { slug, blockingPaths } = seedOrgWithProvenance();
    const [first, second] = ["spec.app.currency", "spec.app.timezone"].filter((path) =>
      blockingPaths.includes(path)
    );
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();

    expect((await postDecision(slug, "not-json")).status).toBe(400);
    expect((await postDecision(slug, {})).status).toBe(400);
    expect(
      (
        await postDecision(slug, {
          path: first,
          origin: "customer_stated",
        })
      ).status
    ).toBe(400);

    const confirmed = await postDecision(slug, {
      path: first,
      origin: "operator_confirmed",
      resolvedBy: "operator@example.com",
    });
    expect(confirmed.status).toBe(200);
    const confirmedBody = (await confirmed.json()) as {
      blocking: Array<{ path: string }>;
      provenance: { decisions: Array<{ path: string; origin: string }> };
    };
    expect(confirmedBody.blocking.map((decision) => decision.path)).not.toContain(first);
    expect(confirmedBody.provenance.decisions.find((decision) => decision.path === first)?.origin).toBe(
      "operator_confirmed"
    );

    const customerStated = await postDecision(slug, {
      path: second,
      origin: "customer_stated",
      evidence: "The brief explicitly asks for USD pricing.",
      resolvedBy: "operator@example.com",
    });
    expect(customerStated.status).toBe(200);
    const customerBody = (await customerStated.json()) as {
      blocking: Array<{ path: string }>;
      provenance: { decisions: Array<{ path: string; origin: string; evidence?: string }> };
    };
    expect(customerBody.blocking.map((decision) => decision.path)).not.toContain(second);
    const secondDecision = customerBody.provenance.decisions.find(
      (decision) => decision.path === second
    );
    expect(secondDecision?.origin).toBe("customer_stated");
    expect(secondDecision?.evidence).toBe("The brief explicitly asks for USD pricing.");

    const alreadyResolved = await postDecision(slug, { path: first, origin: "operator_confirmed" });
    expect(alreadyResolved.status).toBe(409);

    const unknownPath = await postDecision(slug, {
      path: "spec.app.unknown_value",
      origin: "operator_confirmed",
    });
    expect(unknownPath.status).toBe(404);
  });

  test("rejects revisions belonging to another organization", async () => {
    const a = seedOrgWithProvenance();
    const b = seedOrgWithProvenance();
    const crossOrg = await postDecision(a.slug, {
      revisionId: b.revisionId,
      path: "spec.app.currency",
      origin: "operator_confirmed",
    });
    expect(crossOrg.status).toBe(404);

    const missingRevision = await postDecision(a.slug, {
      revisionId: 99999999,
      path: "spec.app.currency",
      origin: "operator_confirmed",
    });
    expect(missingRevision.status).toBe(404);
  });
});
