import { describe, expect, test, beforeEach, beforeAll } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import { getDb, migrationsDir, runMigrations, enqueueJob } from "./db";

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

  test("unique non-null review_token: a second row with the same token throws", () => {
    const db = getDb();
    const org = db
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get("acme-token", "Acme") as { id: number };
    const env = db
      .prepare(
        "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, ?, ?) RETURNING id"
      )
      .get(org.id, "preview", "org-token.localhost") as { id: number };
    const insertWithToken = (sha: string, token: string | null) =>
      db.prepare(
        "INSERT INTO preview_versions (environment_id, commit_sha, review_token) VALUES (?, ?, ?)"
      ).run(env.id, sha, token);
    insertWithToken("sha-token-1", "candidate-token-1");
    expect(() => insertWithToken("sha-token-2", "candidate-token-1")).toThrow();
    // NULL tokens are exempt from the partial unique index.
    expect(() => insertWithToken("sha-token-3", null)).not.toThrow();
    expect(() => insertWithToken("sha-token-4", null)).not.toThrow();
  });

  test("000009 backfills preview_versions.state from is_active", () => {
    // Isolated in-memory DB: apply 000001-000008, seed an active and an
    // inactive version under the pre-000009 schema, then apply 000009 and
    // check the backfill (active stays 'active', is_active=0 -> 'superseded').
    const dir = migrationsDir();
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const db = new Database(":memory:");
    try {
      db.pragma("foreign_keys = ON");
      for (const f of files.filter((f) => f < "000009")) {
        db.exec(readFileSync(join(dir, f), "utf8"));
      }
      const org = db
        .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
        .get("backfill-org", "Backfill") as { id: number };
      const env = db
        .prepare(
          "INSERT INTO preview_environments (organization_id, kind, host) VALUES (?, ?, ?) RETURNING id"
        )
        .get(org.id, "preview", "org-backfill.localhost") as { id: number };
      const active = db
        .prepare(
          "INSERT INTO preview_versions (environment_id, commit_sha, is_active) VALUES (?, ?, 1) RETURNING id"
        )
        .get(env.id, "sha-active") as { id: number };
      const inactive = db
        .prepare(
          "INSERT INTO preview_versions (environment_id, commit_sha, is_active) VALUES (?, ?, 0) RETURNING id"
        )
        .get(env.id, "sha-inactive") as { id: number };
      db.exec(readFileSync(join(dir, "000009_pipeline.sql"), "utf8"));
      const states = db
        .prepare("SELECT id, state, review_token FROM preview_versions ORDER BY id")
        .all() as { id: number; state: string; review_token: string | null }[];
      expect(states).toEqual([
        { id: active.id, state: "active", review_token: null },
        { id: inactive.id, state: "superseded", review_token: null },
      ]);
      // The new pipeline tables/columns exist with their defaults.
      const iter = db
        .prepare(
          "INSERT INTO customization_iterations (organization_id, status) VALUES (?, 'queued') RETURNING phase, attempt, planner_spec_json, review_json"
        )
        .get(org.id) as { phase: string | null; attempt: number; planner_spec_json: string | null; review_json: string | null };
      expect(iter).toEqual({ phase: null, attempt: 0, planner_spec_json: null, review_json: null });
      expect(() =>
        db.prepare("INSERT INTO iteration_stages (iteration_id, attempt, stage) VALUES (?, ?, ?)").run(1, 0, "plan")
      ).not.toThrow();
      expect(() =>
        db.prepare(
          "INSERT INTO review_captures (version_id, attempt, kind, page_key, path) VALUES (?, ?, ?, ?, ?)"
        ).run(active.id, 0, "candidate", "dashboard", "shots/dashboard.png")
      ).not.toThrow();
      // New version rows default to state='active' and a NULL token.
      const fresh = db
        .prepare(
          "INSERT INTO preview_versions (environment_id, commit_sha) VALUES (?, ?) RETURNING state, review_token"
        )
        .get(env.id, "sha-fresh") as { state: string; review_token: string | null };
      expect(fresh).toEqual({ state: "active", review_token: null });
    } finally {
      db.close();
    }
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
