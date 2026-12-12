import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import {
  estimateTokens,
  ledgerTotal,
  pollUsageAndEnforce,
  recordActual,
  reserveTokens,
  rollingAvgActual,
} from "./tokens";
import { closeDb, getDb, runMigrations } from "./db";

// Shared task-4 sandbox (same value in worker/agent.test.ts so the two
// files never race on process.env when vitest runs them in one process).
process.env.BUILDER_DB_PATH ??= join(tmpdir(), `veyra-builder-task4-${process.pid}.db`);
process.env.BUILDER_DATA_DIR ??= join(tmpdir(), `veyra-builder-task4-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

function seedSession(budget = 100_000): { session: number; run: number } {
  const db = getDb();
  const tag = Math.random().toString(36).slice(2, 10);
  const org = db
    .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
    .get(`tok-${tag}`, "Tokens") as { id: number };
  const project = db
    .prepare("INSERT INTO customization_projects (organization_id, name) VALUES (?, ?) RETURNING id")
    .get(org.id, "P1") as { id: number };
  const session = db
    .prepare(
      "INSERT INTO customization_sessions (project_id, status, token_budget) VALUES (?, ?, ?) RETURNING id"
    )
    .get(project.id, "open", budget) as { id: number };
  const run = db
    .prepare("INSERT INTO agent_runs (session_id) VALUES (?) RETURNING id")
    .get(session.id) as { id: number };
  return { session: session.id, run: run.id };
}

describe("token ledger", () => {
  test("child session usage rolls into parent run", () => {
    const { session, run } = seedSession();
    recordActual(run, { input: 10, output: 5, children: [{ input: 3, output: 2 }] });
    expect(ledgerTotal(session)).toBe(20);
  });

  test("reserveTokens appends a ledger row and bumps tokens_reserved", () => {
    const { session } = seedSession();
    const id = reserveTokens(session, 500);
    expect(typeof id).toBe("number");
    expect(ledgerTotal(session)).toBe(500);
    const row = getDb()
      .prepare("SELECT tokens_reserved FROM customization_sessions WHERE id = ?")
      .get(session) as { tokens_reserved: number };
    expect(row.tokens_reserved).toBe(500);
  });

  test("recordActual persists normalized usage on the run", () => {
    const { run } = seedSession();
    const usage = recordActual(run, { input: 10, output: 5, children: [{ input: 3, output: 2 }] });
    expect(usage).toEqual({ input: 13, output: 7, total: 20 });
    const row = getDb().prepare("SELECT usage_json FROM agent_runs WHERE id = ?").get(run) as {
      usage_json: string;
    };
    expect(JSON.parse(row.usage_json)).toEqual({ input: 13, output: 7, total: 20 });
  });

  test("recordActual rejects unknown runs", () => {
    expect(() => recordActual(999_999_999, { input: 1, output: 1 })).toThrow(/unknown agent run/);
  });

  test("estimateTokens grows with prompt bytes and rolling average", () => {
    const short = estimateTokens("hi");
    const long = estimateTokens("hi".padEnd(4000, "x"));
    expect(long).toBeGreaterThan(short);
    expect(short).toBeGreaterThan(0);
  });

  test("rollingAvgActual reflects recorded totals", () => {
    getDb().prepare("DELETE FROM agent_runs").run();
    const a = seedSession();
    const b = seedSession();
    recordActual(a.run, { input: 100, output: 50 });
    recordActual(b.run, { input: 200, output: 100 });
    expect(rollingAvgActual()).toBe(225);
  });

  test("pollUsageAndEnforce kills a runaway process on budget breach", async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
      stdio: "ignore",
    });
    const stop = pollUsageAndEnforce(child.pid as number, 100, () => 200, 25);
    await new Promise((r) => setTimeout(r, 300));
    let alive = true;
    try {
      process.kill(child.pid as number, 0);
    } catch {
      alive = false;
    }
    stop();
    try {
      (child as { kill: (s: string) => void }).kill("SIGKILL");
    } catch {
      /* already dead */
    }
    expect(alive).toBe(false);
  });

  test("pollUsageAndEnforce leaves processes under budget alone", async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], {
      stdio: "ignore",
    });
    const stop = pollUsageAndEnforce(child.pid as number, 100, () => 10, 25);
    await new Promise((r) => setTimeout(r, 150));
    let alive = true;
    try {
      process.kill(child.pid as number, 0);
    } catch {
      alive = false;
    }
    stop();
    child.kill("SIGKILL");
    expect(alive).toBe(true);
  });
});
