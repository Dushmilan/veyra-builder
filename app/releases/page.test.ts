import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, runMigrations } from "../../lib/db";
import { recordVersion } from "../../worker/validate";
import { approveVersion } from "../../worker/release";
import { loadApprovalDisplays } from "./page";

// Isolated sqlite root so the releases-UI suite never touches the developer
// checkout's data/ dir (same pattern as the other task-10 suites).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task10-releases-ui-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task10-releases-ui-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

describe("releases UI approval validity", () => {
  test("displays recompute validity against the live branch HEAD, not the stored column", async () => {
    const v = recordVersion({
      slug: "ui-org",
      commitSha: SHA_A,
      result: { ok: true, checks: [], buildLog: "" },
    });
    let head: string = SHA_A;
    const deps = { getBranchHead: () => head };
    await approveVersion(v, deps);

    const fresh = await loadApprovalDisplays("ui-org", deps);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].liveValid).toBe(true);

    // A post-approval commit: the stored column still says approved…
    head = SHA_B;
    const stale = await loadApprovalDisplays("ui-org", deps);
    expect(stale).toHaveLength(1);
    expect(stale[0].valid).toBe(1);
    // …but the display recomputes to invalid with the backend reason.
    expect(stale[0].liveValid).toBe(false);
    expect(stale[0].liveReason).toMatch(/moved/);
  });
});
