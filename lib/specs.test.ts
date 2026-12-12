import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "./db";
import {
  createSpec,
  getSpec,
  listSpecsByOrg,
  parseSpecPayload,
  readSpecPayload,
  updateSpecStatus,
} from "./specs";

// Isolated sqlite root so the task-4.1 suite never touches the developer
// checkout's data/ dir (same pattern as the other task suites).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task41-specs-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task41-specs-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

/** Seed one org (+ optional preview env) directly; returns ids. */
function seedOrg(slug: string, withEnv = false): { orgId: number; envId: number | null } {
  runMigrations();
  const org = getDb()
    .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
    .get(slug, slug) as { id: number };
  let envId: number | null = null;
  if (withEnv) {
    const env = getDb()
      .prepare(
        "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, 'preview', ?) RETURNING id"
      )
      .get(org.id, `org-${slug}.localhost`) as { id: number };
    envId = env.id;
  }
  return { orgId: org.id, envId };
}

const PAYLOAD = {
  goals: ["faster checkout"],
  acceptanceCriteria: ["checkout completes under 30s"],
  fileHints: ["app/checkout/page.tsx"],
};

describe("spec storage", () => {
  test("create/get round-trips the structured payload", () => {
    seedOrg("acme", true);
    const { id } = createSpec({ slug: "acme", title: "Checkout revamp", payload: PAYLOAD, createdBy: "customer" });
    const row = getSpec(id);
    expect(row).not.toBeNull();
    expect(row).toMatchObject({ title: "Checkout revamp", status: "draft", created_by: "customer" });
    expect(readSpecPayload(row!)).toEqual(PAYLOAD);
  });

  test("org A cannot see org B's specs", () => {
    seedOrg("alpha");
    seedOrg("beta");
    createSpec({ slug: "alpha", title: "alpha-only" });
    expect(listSpecsByOrg("alpha")).toHaveLength(1);
    expect(listSpecsByOrg("beta")).toHaveLength(0);
  });

  test("environment scoping pins specs to the org's own env", () => {
    const a = seedOrg("env-a", true);
    const b = seedOrg("env-b", true);
    const pinned = createSpec({ slug: "env-a", environmentId: a.envId, title: "pinned" });
    createSpec({ slug: "env-a", title: "unpinned" });
    expect(listSpecsByOrg("env-a", { environmentId: a.envId! }).map((s) => s.id)).toEqual([pinned.id]);
    expect(listSpecsByOrg("env-a")).toHaveLength(2);
    // Another org's env id is rejected, not silently ignored.
    expect(() => createSpec({ slug: "env-a", environmentId: b.envId, title: "cross" })).toThrow(
      /unknown environment/
    );
    expect(() => listSpecsByOrg("env-a", { environmentId: b.envId! })).toThrow(/unknown environment/);
  });

  test("status filters and the happy-path machine", () => {
    seedOrg("flow");
    const { id } = createSpec({ slug: "flow", title: "flow" });
    expect(updateSpecStatus(id, "submitted").status).toBe("submitted");
    expect(updateSpecStatus(id, "approved").status).toBe("approved");
    expect(updateSpecStatus(id, "superseded").status).toBe("superseded");
    expect(listSpecsByOrg("flow", { status: "superseded" }).map((s) => s.id)).toEqual([id]);
    expect(listSpecsByOrg("flow", { status: "draft" })).toHaveLength(0);
    const rejected = createSpec({ slug: "flow", title: "rework" });
    updateSpecStatus(rejected.id, "submitted");
    expect(updateSpecStatus(rejected.id, "rejected").status).toBe("rejected");
    expect(updateSpecStatus(rejected.id, "draft").status).toBe("draft");
  });

  test("invalid transitions are rejected", () => {
    seedOrg("guard");
    const { id } = createSpec({ slug: "guard", title: "guarded" });
    // Skip: draft -> approved is not a legal move.
    expect(() => updateSpecStatus(id, "approved")).toThrow(/illegal spec transition draft -> approved/);
    expect(getSpec(id)?.status).toBe("draft");
    // Backward: submitted -> draft is not a legal move.
    updateSpecStatus(id, "submitted");
    expect(() => updateSpecStatus(id, "draft")).toThrow(/illegal spec transition/);
    // Terminal: superseded exits nowhere.
    updateSpecStatus(id, "approved");
    updateSpecStatus(id, "superseded");
    expect(() => updateSpecStatus(id, "draft")).toThrow(/illegal spec transition superseded -> draft/);
    // Unknown target status and unknown id fail closed.
    expect(() => updateSpecStatus(id, "shipped" as never)).toThrow(/unknown spec status/);
    expect(() => updateSpecStatus(999_999, "submitted")).toThrow(/unknown spec id/);
  });

  test("unknown org fails closed on every entry point", () => {
    expect(() => createSpec({ slug: "nope", title: "x" })).toThrow(/unknown organization/);
    expect(() => listSpecsByOrg("nope")).toThrow(/unknown organization/);
    expect(() => listSpecsByOrg("")).toThrow(/requires slug/);
    expect(getSpec(999_999)).toBeNull();
  });

  test("malformed input is rejected before any write", () => {
    seedOrg("strict");
    expect(() => createSpec({ slug: "strict", title: "   " })).toThrow(/must not be empty/);
    expect(() => createSpec({ slug: "strict", title: "x", payload: ["goals"] as never })).toThrow(
      /must be an object/
    );
    expect(() =>
      createSpec({ slug: "strict", title: "x", payload: { goals: "ship it" } as never })
    ).toThrow(/must be an array of strings/);
    expect(() => listSpecsByOrg("strict", { status: "shipped" as never })).toThrow(/unknown spec status/);
    expect(listSpecsByOrg("strict")).toHaveLength(0);
  });

  test("payload parser canonicalizes and caps input", () => {
    expect(parseSpecPayload(null)).toBe("{}");
    expect(parseSpecPayload({})).toBe("{}");
    expect(JSON.parse(parseSpecPayload({ goals: ["a"], extra: 1 } as never))).toEqual({ goals: ["a"] });
    expect(readSpecPayload({ payload_json: "not json" } as never)).toBeNull();
  });
});
