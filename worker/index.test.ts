import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations, enqueueJob } from "../lib/db";
import { claimNextJob } from "./index";

// Isolated sqlite DB so this suite never touches the developer checkout's data/ dir.
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-worker-index-${process.pid}.db`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
});

beforeEach(() => {
  runMigrations();
  getDb().prepare("DELETE FROM jobs").run();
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
