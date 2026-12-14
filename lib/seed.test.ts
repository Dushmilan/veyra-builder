import { describe, expect, test, beforeAll, afterAll } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import argon2 from "argon2";
import { seedPreviewDb, resetPreviewData, buildSeedPlan } from "./seed";
import { consultingProfile } from "./seed-templates/consulting";
import { agencyProfile } from "./seed-templates/agency";
import { servicesProfile } from "./seed-templates/services";
import { closeDb, runMigrations } from "./db";
import { SEED_DEV_PASSWORD } from "./dev-seed-credential";

// Dev-only plaintext for seeded users lives in lib/dev-seed-credential.ts
// (worker-side only, for the capture worker's seeded login). Production
// code paths (lib/seed.ts) export only the hash and cannot import it.

// Isolate Builder sqlite side effects under tmp so seed tests never touch
// the developer checkout's data/ dir.
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task7-${process.pid}.db`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  runMigrations();
});

afterAll(() => {
  closeDb();
});

describe("profile-driven preview seeding", () => {
  test("consulting profile seeds clients, projects, invoices", async () => {
    const r = await seedPreviewDb("seed-consult", consultingProfile);
    expect(r.counts.clients).toBeGreaterThan(3);
  }, 180_000);

  test("seed is deterministic and unique per org", () => {
    const a = buildSeedPlan("seed-consult", consultingProfile);
    const b = buildSeedPlan("seed-consult", consultingProfile);
    expect(b).toEqual(a);
    const other = buildSeedPlan("seed-other", consultingProfile);
    expect(other.org.id).not.toBe(a.org.id);
  });

  test("re-seeding the same slug is idempotent", async () => {
    const a = await seedPreviewDb("seed-idem", consultingProfile);
    const b = await seedPreviewDb("seed-idem", consultingProfile);
    expect(b.orgId).toBe(a.orgId);
    expect(b.counts).toEqual(a.counts);
  }, 180_000);

  test("agency and services profiles seed their own domain rows", async () => {
    const agency = await seedPreviewDb("seed-agency", agencyProfile);
    expect(agency.counts.clients).toBeGreaterThan(3);
    expect(agency.counts.tasks).toBeGreaterThan(0);
    const services = await seedPreviewDb("seed-svcs", servicesProfile);
    expect(services.counts.projects).toBeGreaterThan(3);
    const plan = buildSeedPlan("seed-agency", agencyProfile);
    expect(plan.spaces.map((s) => s.name)).not.toEqual(
      buildSeedPlan("seed-svcs", servicesProfile).spaces.map((s) => s.name)
    );
  }, 180_000);

  test("seeded password hash matches the VEYRA argon2id login path", async () => {
    const plan = buildSeedPlan("seed-consult", consultingProfile);
    expect(plan.users.length).toBeGreaterThan(0);
    for (const u of plan.users) {
      expect(u.passwordHash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=2\$/);
      // Real verify round-trip: the stored hash must accept the dev-only
      // password and reject anything else, as `password.Verify` would.
      await expect(argon2.verify(u.passwordHash, SEED_DEV_PASSWORD)).resolves.toBe(true);
      await expect(argon2.verify(u.passwordHash, "wrong-password")).resolves.toBe(false);
    }
  });

  test("resetPreviewData removes seeded rows and is explicit-only", async () => {
    const seeded = await seedPreviewDb("seed-reset", consultingProfile);
    expect(seeded.counts.tasks).toBeGreaterThan(0);
    const deleted = await resetPreviewData("seed-reset");
    expect(deleted.tasks).toBe(seeded.counts.tasks);
    // Second reset is a no-op: nothing left to delete.
    const again = await resetPreviewData("seed-reset");
    expect(again.tasks).toBe(0);
    // Re-seed after reset restores the same deterministic ids.
    const reseed = await seedPreviewDb("seed-reset", consultingProfile);
    expect(reseed.orgId).toBe(seeded.orgId);
  }, 180_000);
});
