import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, runMigrations } from "../../lib/db";
import { createOrganization, getOrganization } from "../../lib/orgs";
import { ledgerTotal } from "../../lib/tokens";
import { appUrlFor } from "../../lib/provision";
import { listVersions } from "../../worker/iterations";
import { listFeedback } from "../../lib/feedback";
import { isBudgetExhausted } from "../../worker/release";
import { getGenerationStatus } from "../../worker/generate";
import { loadApprovalDisplays } from "../releases/page";

// Isolated sqlite root so the orgs-UI suite never touches the developer
// checkout's data/ dir (same pattern as the releases-UI suite). Server
// components are not rendered here — this verifies the exact data seams the
// `/orgs/[slug]` dashboard composes, including the empty states it renders.
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task3-orgs-ui-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task3-orgs-ui-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

describe("orgs dashboard data composition", () => {
  test("fresh org resolves every dashboard seam to a renderable empty state", async () => {
    createOrganization({
      name: "Dash",
      slug: "dash",
      businessType: "consulting",
      tokenBudget: 500000,
    });
    const org = getOrganization("dash");
    expect(org?.session).toBeTruthy();
    expect(ledgerTotal(org!.session!.id)).toBe(0);
    expect(org!.session!.token_budget).toBe(500000);
    expect(appUrlFor("dash")).toContain("dash");
    expect(listVersions("dash")).toHaveLength(0);
    expect(listFeedback({ slug: "dash", status: "pending" })).toHaveLength(0);
    expect(isBudgetExhausted("dash")).toBe(false);
    expect(getGenerationStatus("dash").status).toBe("none");
    await expect(loadApprovalDisplays("dash")).resolves.toHaveLength(0);
  });

  test("unknown slug resolves to null (dashboard notFounds)", () => {
    expect(getOrganization("no-such-org")).toBeNull();
  });
});
