import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, runMigrations } from "../db";
import { finishExperience, startExperience } from "./experience";
import { listKnowledgeEntries } from "./knowledge";
import { createCandidateStrategy, activateStrategy, getActiveStrategy } from "./strategies";
import { runLearningMaintenance } from "./maintenance";
import {
  exportLearningSnapshotToFile,
  importLearningSnapshot,
  importLearningSnapshotFromFile,
  learningStateSummary,
} from "./persistence";

const TEST_DB = join(tmpdir(), `veyra-learning-maintenance-${process.pid}.db`);
const TEST_DB_FRESH = join(tmpdir(), `veyra-learning-maintenance-fresh-${process.pid}.db`);
const TEST_DATA = join(tmpdir(), `veyra-learning-maintenance-data-${process.pid}`);
const SNAPSHOT = join(TEST_DATA, "snapshot.json");

function resetDb(path: string): void {
  closeDb();
  process.env.BUILDER_DB_PATH = path;
  process.env.BUILDER_DATA_DIR = TEST_DATA;
  rmSync(path, { force: true });
  runMigrations();
}

beforeAll(() => {
  rmSync(TEST_DATA, { recursive: true, force: true });
  resetDb(TEST_DB);
});

afterAll(() => {
  closeDb();
  rmSync(TEST_DB, { force: true });
  rmSync(TEST_DB_FRESH, { force: true });
  rmSync(TEST_DATA, { recursive: true, force: true });
});

describe("deterministic learning maintenance", () => {
  test("analyzes finished experiences and extracts repeated-evidence lessons idempotently", () => {
    for (let i = 0; i < 2; i++) {
      const id = startExperience({
        slug: "org-maintenance",
        stage: "plan",
        role: "plan",
        agent: "planning",
        model: "test/model",
        strategyVersion: "1.0.0",
        objective: `plan attempt ${i}`,
      })!;
      finishExperience(id, {
        status: "failed",
        error: new Error('plan schema rejected: contract.domain.entities[2].fields[5].default: unknown property "default"'),
      });
    }

    const first = runLearningMaintenance();
    expect(first.analyzed).toBeGreaterThanOrEqual(2);
    expect(first.lessons).toHaveLength(1);
    expect(first.lessons[0]!.autoKey).toContain("invalid_structured_output");

    const entries = listKnowledgeEntries({ status: "candidate", limit: 50 });
    expect(entries.some((entry) => entry.id === first.lessons[0]!.knowledgeId)).toBe(true);

    const second = runLearningMaintenance();
    expect(second.analyzed).toBe(0);
    expect(second.lessons).toHaveLength(0);
  });

  test("maintenance is disabled by BUILDER_LEARNING_MAINTENANCE=off without touching state", () => {
    const previous = process.env.BUILDER_LEARNING_MAINTENANCE;
    process.env.BUILDER_LEARNING_MAINTENANCE = "off";
    try {
      const out = runLearningMaintenance();
      expect(out.analyzed).toBe(0);
      expect(out.lessons).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.BUILDER_LEARNING_MAINTENANCE;
      else process.env.BUILDER_LEARNING_MAINTENANCE = previous;
    }
  });
});

describe("portable learning snapshot persistence", () => {
  test("exports and imports knowledge plus an active non-baseline strategy into a fresh database", () => {
    createCandidateStrategy(
      "planning",
      { promptAppendix: "Prefer explicit schema checks before returning the plan." },
      { version: "1.0.1", notes: "test candidate" }
    );
    activateStrategy("planning", "1.0.1", { actor: "test", reason: "persistence test" });
    expect(getActiveStrategy("planning").version).toBe("1.0.1");

    exportLearningSnapshotToFile(SNAPSHOT);
    expect(existsSync(SNAPSHOT)).toBe(true);
    const raw = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { snapshotVersion: number; tables: Record<string, unknown[]> };
    expect(raw.snapshotVersion).toBe(1);
    expect(raw.tables.knowledge_entries!.length).toBeGreaterThanOrEqual(1);
    expect(raw.tables.agent_strategies!.length).toBeGreaterThanOrEqual(9);

    resetDb(TEST_DB_FRESH);
    const imported = importLearningSnapshotFromFile(SNAPSHOT)!;
    expect(imported.knowledge).toBeGreaterThanOrEqual(1);
    expect(imported.strategies).toBeGreaterThanOrEqual(9);

    expect(getActiveStrategy("planning").version).toBe("1.0.1");
    expect(getActiveStrategy("planning").content.promptAppendix).toContain("schema checks");
    expect(getActiveStrategy("implementation").version).toBe("1.0.0");
    expect(importLearningSnapshotFromFile(SNAPSHOT)!.knowledge).toBe(0);

    const summary = learningStateSummary();
    expect(summary.knowledge).toBeGreaterThanOrEqual(1);
    expect(summary.nonBaselineActiveStrategies).toEqual([{ agent: "planning", version: "1.0.1" }]);
  });

  test("rejects malformed snapshots", () => {
    expect(() => importLearningSnapshot({ snapshotVersion: 99, tables: {} })).toThrow();
  });
});
