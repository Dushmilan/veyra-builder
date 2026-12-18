import { afterAll, beforeEach, expect, test } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, enqueueJob, getDb, runMigrations } from "./db";
import {
  linkGenerationJobToIteration,
  syncGenerationJobForIteration,
} from "./generation-job";

process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-generation-job-${process.pid}.db`);

const DB_PATH = process.env.BUILDER_DB_PATH as string;

function wipeDb(): void {
  closeDb();
  rmSync(DB_PATH, { force: true });
  rmSync(`${DB_PATH}-wal`, { force: true });
  rmSync(`${DB_PATH}-shm`, { force: true });
  runMigrations();
}

beforeEach(() => {
  wipeDb();
});

afterAll(() => {
  closeDb();
  rmSync(DB_PATH, { force: true });
  rmSync(`${DB_PATH}-wal`, { force: true });
  rmSync(`${DB_PATH}-shm`, { force: true });
});

function jobRow(id: number): { status: string; payload: Record<string, unknown> } {
  const row = getDb()
    .prepare("SELECT status, payload_json FROM jobs WHERE id = ?")
    .get(id) as { status: string; payload_json: string };
  return { status: row.status, payload: JSON.parse(row.payload_json) as Record<string, unknown> };
}

test("linkGenerationJobToIteration merges iterationId without dropping slug or error", () => {
  const id = enqueueJob("generate", { slug: "acme", error: "prior" });
  linkGenerationJobToIteration(id, 42);
  expect(jobRow(id).payload).toEqual({ slug: "acme", error: "prior", iterationId: 42 });
});

test("syncGenerationJobForIteration links a legacy slug job and clears error on running", () => {
  const id = enqueueJob("generate", { slug: "acme", error: "stale failure" });
  expect(syncGenerationJobForIteration(42, "acme", "running")).toBe(id);
  expect(jobRow(id)).toEqual({
    status: "running",
    payload: { slug: "acme", iterationId: 42 },
  });
});

test("syncGenerationJobForIteration records failed error truncated to 2000 chars", () => {
  const id = enqueueJob("generate", { slug: "acme" });
  linkGenerationJobToIteration(id, 42);
  const long = "x".repeat(2500);
  syncGenerationJobForIteration(42, "acme", "failed", long);
  const row = jobRow(id);
  expect(row.status).toBe("failed");
  expect(row.payload.error).toBe("x".repeat(2000));
  expect(row.payload.iterationId).toBe(42);
  expect(row.payload.slug).toBe("acme");
});

test("syncGenerationJobForIteration prefers the linked iteration and leaves other jobs alone", () => {
  const older = enqueueJob("generate", { slug: "acme" });
  const linked = enqueueJob("generate", { slug: "acme" });
  linkGenerationJobToIteration(linked, 77);
  expect(syncGenerationJobForIteration(77, "acme", "done")).toBe(linked);
  expect(jobRow(linked).status).toBe("done");
  expect(jobRow(older).status).toBe("queued");
  expect(jobRow(older).payload.iterationId).toBeUndefined();
});

test("syncGenerationJobForIteration returns null when no generate job matches slug", () => {
  expect(syncGenerationJobForIteration(99, "missing", "done")).toBeNull();
});
