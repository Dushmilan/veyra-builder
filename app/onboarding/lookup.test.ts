import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, runMigrations } from "../../lib/db";
import { createOrganization } from "../../lib/orgs";
import { resolveOnboardingSlug } from "./lookup";

// Isolated sqlite root so the onboarding suite never touches the developer
// checkout's data/ dir.
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task3x-onboarding-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task3x-onboarding-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

describe("onboarding slug lookup", () => {
  test("known slug resolves to that org's dashboard href", () => {
    createOrganization({ name: "Acme", slug: "acme-onboard", businessType: "consulting", tokenBudget: 1000 });
    expect(resolveOnboardingSlug("acme-onboard")).toEqual({ ok: true, href: "/orgs/acme-onboard" });
    expect(resolveOnboardingSlug("  acme-onboard  ")).toEqual({ ok: true, href: "/orgs/acme-onboard" });
  });

  test("unknown slug is a friendly error, never a throw", () => {
    const result = resolveOnboardingSlug("no-such-org");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toMatch(/couldn't find/);
      expect(result.message).toMatch(/no-such-org/);
    }
  });

  test("blank slug asks for input instead of hitting the DB", () => {
    expect(resolveOnboardingSlug("")).toMatchObject({ ok: false });
    expect(resolveOnboardingSlug("   ")).toMatchObject({ ok: false });
  });
});
