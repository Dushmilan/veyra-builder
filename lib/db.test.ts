import { describe, expect, test, beforeEach, beforeAll } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { getDb, runMigrations, enqueueJob } from "./db";

// Isolate tests on a fresh temp DB per run (deleted up front so reruns start clean).
process.env.BUILDER_DB_PATH ??= join(tmpdir(), `veyra-builder-test-${process.pid}.db`);

beforeAll(() => {
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
});

beforeEach(() => {
  runMigrations();
});

describe("schema guards", () => {
  test("one active version per environment", () => {
    const db = getDb();
    const org = db
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get("acme-active", "Acme") as { id: number };
    const env = db
      .prepare(
        "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, ?, ?) RETURNING id"
      )
      .get(org.id, "preview", "org-acme.localhost") as { id: number };
    const insertVersion = (isActive: boolean) =>
      db.prepare(
        "INSERT INTO preview_versions (environment_id, commit_sha, is_active) VALUES (?, ?, ?)"
      ).run(env.id, `sha-${Math.random()}`, isActive ? 1 : 0);
    insertVersion(true);
    expect(() => insertVersion(true)).toThrow();
    // inactive versions are still allowed
    expect(() => insertVersion(false)).not.toThrow();
  });

  test("token ledger is append-only", () => {
    const db = getDb();
    const org = db
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get("acme-ledger", "Acme") as { id: number };
    const project = db
      .prepare(
        "INSERT INTO customization_projects (organization_id, name) VALUES (?, ?) RETURNING id"
      )
      .get(org.id, "P1") as { id: number };
    const session = db
      .prepare(
        "INSERT INTO customization_sessions (project_id, status, token_budget) VALUES (?, ?, ?) RETURNING id"
      )
      .get(project.id, "open", 1000) as { id: number };
    const row = db
      .prepare(
        "INSERT INTO session_token_ledger (session_id, kind, input_tokens, output_tokens) VALUES (?, ?, ?, ?) RETURNING id"
      )
      .get(session.id, "reserve", 10, 5) as { id: number };
    expect(() =>
      db.prepare("UPDATE session_token_ledger SET input_tokens = 99 WHERE id = ?").run(row.id)
    ).toThrow();
    expect(() =>
      db.prepare("DELETE FROM session_token_ledger WHERE id = ?").run(row.id)
    ).toThrow();
  });

  test("one running iteration per org (single-flight)", () => {
    const db = getDb();
    const org = db
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get("acme-flight", "Acme") as { id: number };
    db.prepare(
      "INSERT INTO customization_iterations (organization_id, status) VALUES (?, ?)"
    ).run(org.id, "running");
    expect(() =>
      db.prepare(
        "INSERT INTO customization_iterations (organization_id, status) VALUES (?, ?)"
      ).run(org.id, "running")
    ).toThrow();
    // queued iterations are still allowed
    expect(() =>
      db.prepare(
        "INSERT INTO customization_iterations (organization_id, status) VALUES (?, ?)"
      ).run(org.id, "queued")
    ).not.toThrow();
  });

  test("feedback preview_version_id is immutable", () => {
    const db = getDb();
    const org = db
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get("acme-pin", "Acme") as { id: number };
    const env = db
      .prepare(
        "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, ?, ?) RETURNING id"
      )
      .get(org.id, "preview", "org-acme.localhost") as { id: number };
    const v1 = db
      .prepare(
        "INSERT INTO preview_versions (environment_id, commit_sha, is_active) VALUES (?, ?, ?) RETURNING id"
      )
      .get(env.id, "sha-v1", 1) as { id: number };
    const v2 = db
      .prepare(
        "INSERT INTO preview_versions (environment_id, commit_sha, is_active) VALUES (?, ?, ?) RETURNING id"
      )
      .get(env.id, "sha-v2", 0) as { id: number };
    const fb = db
      .prepare(
        "INSERT INTO feedback_items (organization_id, preview_version_id, page, message) VALUES (?, ?, ?, ?) RETURNING id"
      )
      .get(org.id, v1.id, "/dashboard", "looks off") as { id: number };
    expect(() =>
      db.prepare("UPDATE feedback_items SET preview_version_id = ? WHERE id = ?").run(v2.id, fb.id)
    ).toThrow();
  });

  test("enqueueJob persists a job and returns its id", () => {
    const jobId = enqueueJob("build-release", { versionId: 1 });
    expect(typeof jobId).toBe("number");
    const row = getDb().prepare("SELECT kind, status FROM jobs WHERE id = ?").get(jobId) as {
      kind: string;
      status: string;
    };
    expect(row.kind).toBe("build-release");
    expect(row.status).toBe("queued");
  });
});
