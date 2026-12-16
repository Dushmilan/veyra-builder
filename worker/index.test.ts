import { describe, expect, test, beforeAll, afterAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations, enqueueJob } from "../lib/db";
import { claimNextJob, runWorkerEntrypoint } from "./index";
import { reconcileOnStartup } from "./recovery";

// Isolate both sqlite and data-root side effects so this suite (or its
// boot-reconciliation calls) never touches the developer checkout's data/.
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-worker-index-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-worker-index-${process.pid}`);

const TEST_RELEASES_ROOT = join(process.env.BUILDER_DATA_DIR, "releases");

describe("test environment isolation", () => {
  test("points BUILDER_DATA_DIR at a temp dir, never the repo data/ dir", () => {
    const dataDir = process.env.BUILDER_DATA_DIR;
    expect(dataDir).toBeTruthy();
    expect(dataDir!.startsWith(tmpdir())).toBe(true);
    expect(dataDir).not.toBe(join(process.cwd(), "data"));
  });
});

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

afterAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
  getDb().prepare("DELETE FROM jobs").run();
});

describe("worker entrypoint boot reconciliation", () => {
  test("reconciles stranded iterations before claiming work and never auto-reruns them", async () => {
    const org = getDb().prepare("INSERT INTO organizations (slug, name) VALUES ('boot-stranded', 'boot-stranded') RETURNING id").get() as { id: number };
    const stranded = (getDb().prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'running') RETURNING id").get(org.id) as { id: number }).id;
    const events: string[] = [];
    let justStarted = -1;

    await runWorkerEntrypoint({
      reconcile: async () => {
        events.push("reconcile");
        return reconcileOnStartup({ isAlive: async () => true, releasesRoot: TEST_RELEASES_ROOT });
      },
      claim: () => {
        events.push("claim");
        expect((getDb().prepare("SELECT status FROM customization_iterations WHERE id = ?").get(stranded) as { status: string }).status).toBe("paused");
        const freshOrg = getDb().prepare("INSERT INTO organizations (slug, name) VALUES ('boot-just-started', 'boot-just-started') RETURNING id").get() as { id: number };
        justStarted = (getDb().prepare("INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'running') RETURNING id").get(freshOrg.id) as { id: number }).id;
        return null;
      },
    });

    expect(events).toEqual(["reconcile", "claim"]);
    expect((getDb().prepare("SELECT status FROM customization_iterations WHERE id = ?").get(stranded) as { status: string }).status).toBe("paused");
    // Work started only after reconciliation is not mistaken for a dead proc.
    expect((getDb().prepare("SELECT status FROM customization_iterations WHERE id = ?").get(justStarted) as { status: string }).status).toBe("running");
    getDb().prepare("UPDATE customization_iterations SET status = 'failed' WHERE id = ?").run(justStarted);
  });
});

describe("claimNextJob", () => {
  test("leaves queued screenshot jobs for the iteration pipeline", () => {
    const shotId = enqueueJob("screenshot", { feedbackId: 1 });
    expect(claimNextJob()).toBeNull();
    const row = getDb().prepare("SELECT status FROM jobs WHERE id = ?").get(shotId) as {
      status: string;
    };
    expect(row.status).toBe("queued");
  });

  test("skips screenshots and claims the oldest other job", () => {
    const shotId = enqueueJob("screenshot", { feedbackId: 1 });
    const otherId = enqueueJob("build-release", { versionId: 1 });
    const claimed = claimNextJob();
    expect(claimed?.id).toBe(otherId);
    const shot = getDb().prepare("SELECT status FROM jobs WHERE id = ?").get(shotId) as {
      status: string;
    };
    expect(shot.status).toBe("queued");
  });
});
