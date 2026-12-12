import { describe, expect, test } from "vitest";
import { generateImpactReport } from "./impact";

const ADDITIVE_SQL = [
  "CREATE TABLE widgets (id bigint PRIMARY KEY, organization_id bigint NOT NULL);",
  "CREATE INDEX idx_widgets_org ON widgets (organization_id);",
  "ALTER TABLE widgets ADD COLUMN name text;",
  "INSERT INTO widgets (id, organization_id) VALUES (1, 1);",
].join("\n");

const DROP_SQL = "DROP TABLE widgets;";

const OVERRIDE_SQL = "-- veyra-allow-destructive: backfill verified by owner\nDROP TABLE widgets;";

function patchFor(files: { path: string; added: string[] }[]): string {
  return files
    .map(
      (f) =>
        [
          `diff --git a/${f.path} b/${f.path}`,
          "new file mode 100644",
          "--- /dev/null",
          `+++ b/${f.path}`,
          `@@ -0,0 +1,${f.added.length} @@`,
          ...f.added.map((l) => `+${l}`),
        ].join("\n"),
    )
    .join("\n");
}

describe("impact report", () => {
  test("empty patch produces an empty, non-breaking report with all sections", () => {
    for (const report of [generateImpactReport({}), generateImpactReport({ patch: "" })]) {
      expect(report.filesByArea).toEqual({ backend: [], frontend: [], migrations: [], other: [] });
      expect(report.tablesTouched).toEqual([]);
      expect(report.endpointsChanged).toEqual([]);
      expect(report.breaking).toBe(false);
      expect(report.destructiveOverrideReason).toBeNull();
      expect(report.secretFindings).toEqual([]);
      for (const section of ["Files", "Tables", "Endpoints", "Risks"]) {
        expect(report.summaryMarkdown).toContain(section);
      }
    }
  });

  test("additive-only migration is not breaking", () => {
    const report = generateImpactReport({ migrationSql: ADDITIVE_SQL });
    expect(report.breaking).toBe(false);
    expect(report.destructiveOverrideReason).toBeNull();
    expect(report.tablesTouched).toContainEqual({ table: "widgets", op: "create" });
    expect(report.tablesTouched).toContainEqual({ table: "widgets", op: "alter" });
    expect(report.summaryMarkdown).toContain("Breaking change: no");
  });

  test("destructive migration without a marker is breaking with null reason", () => {
    const report = generateImpactReport({ migrationSql: DROP_SQL });
    expect(report.breaking).toBe(true);
    expect(report.destructiveOverrideReason).toBeNull();
    expect(report.tablesTouched).toContainEqual({ table: "widgets", op: "drop" });
    expect(report.summaryMarkdown).toContain("Breaking change: yes");
  });

  test("destructive migration with an override marker captures the reason", () => {
    const report = generateImpactReport({ migrationSql: OVERRIDE_SQL });
    expect(report.breaking).toBe(false);
    expect(report.destructiveOverrideReason).toBe("backfill verified by owner");
    expect(report.summaryMarkdown).toContain("backfill verified by owner");
  });

  test("bare override marker without a reason does not waive the gate", () => {
    const report = generateImpactReport({
      migrationSql: "-- veyra-allow-destructive\nDROP TABLE widgets;",
    });
    expect(report.breaking).toBe(true);
    expect(report.destructiveOverrideReason).toBeNull();
  });

  test("secret detection is surfaced per file and line without the secret", () => {
    const patch = patchFor([
      {
        path: "backend/config.go",
        added: ["package main", 'var key = "AKIAIOSFODNN7EXAMPLE"', "var ok = true"],
      },
    ]);
    const report = generateImpactReport({ patch });
    expect(report.secretFindings).toHaveLength(1);
    expect(report.secretFindings[0]).toMatchObject({
      file: "backend/config.go",
      line: 2,
      kind: "aws-access-key",
    });
    expect(report.secretFindings[0]).not.toHaveProperty("excerpt");
    expect(report.summaryMarkdown).toContain("Secrets: 1 finding(s)");
  });

  test("context and removed lines are not flagged as secrets", () => {
    const patch = [
      "diff --git a/backend/config.go b/backend/config.go",
      "--- a/backend/config.go",
      "+++ b/backend/config.go",
      "@@ -1,2 +1,2 @@",
      ' var key = "AKIAIOSFODNN7EXAMPLE"',
      "-var old = 1",
      "+var ok = true",
    ].join("\n");
    expect(generateImpactReport({ patch }).secretFindings).toEqual([]);
  });

  test("files are bucketed by area, including other", () => {
    const patch = patchFor([
      { path: "backend/routes/widgets.go", added: ["package routes"] },
      { path: "frontend/app/page.tsx", added: ["export default function Page() { return null; }"] },
      {
        path: "backend/migrations/000002_widgets.up.sql",
        added: ["CREATE TABLE widgets (id bigint PRIMARY KEY, organization_id bigint NOT NULL);"],
      },
      { path: "README.md", added: ["# hello"] },
    ]);
    const report = generateImpactReport({ patch });
    expect(report.filesByArea).toEqual({
      backend: ["backend/routes/widgets.go"],
      frontend: ["frontend/app/page.tsx"],
      migrations: ["backend/migrations/000002_widgets.up.sql"],
      other: ["README.md"],
    });
  });

  test("migration hunks in the patch drive breaking analysis", () => {
    const bad = generateImpactReport({
      patch: patchFor([
        { path: "backend/migrations/000003_drop.up.sql", added: ["DROP TABLE widgets;"] },
      ]),
    });
    expect(bad.breaking).toBe(true);
    expect(bad.destructiveOverrideReason).toBeNull();
    expect(bad.tablesTouched).toContainEqual({ table: "widgets", op: "drop" });

    const waived = generateImpactReport({
      patch: patchFor([
        {
          path: "backend/migrations/000003_drop.up.sql",
          added: ["-- veyra-allow-destructive: patch reason", "DROP TABLE widgets;"],
        },
      ]),
    });
    expect(waived.breaking).toBe(false);
    expect(waived.destructiveOverrideReason).toBe("patch reason");
  });

  test("endpoints are inferred from backend route registrations", () => {
    const patch = patchFor([
      {
        path: "backend/routes/widgets.go",
        added: ["package routes", 'mux.HandleFunc("/api/widgets", listWidgets)', "var _ = 1"],
      },
    ]);
    const report = generateImpactReport({ patch });
    expect(report.endpointsChanged).toContain("/api/widgets");
  });

  test("frontend rewrite config hunks surface the config path", () => {
    const patch = patchFor([
      {
        path: "frontend/next.config.ts",
        added: ["async rewrites() { return [{ source: '/old', destination: '/new' }]; }"],
      },
    ]);
    const report = generateImpactReport({ patch });
    expect(report.endpointsChanged).toContain("frontend/next.config.ts");
  });

  test("markdown contains all four customer-facing sections", () => {
    const report = generateImpactReport({
      patch: patchFor([
        {
          path: "backend/routes/widgets.go",
          added: ['router.get("/v1/things", handler)'],
        },
      ]),
      migrationSql: ADDITIVE_SQL,
    });
    for (const section of ["## Files", "## Tables", "## Endpoints", "## Risks"]) {
      expect(report.summaryMarkdown).toContain(section);
    }
    expect(report.summaryMarkdown).toContain("widgets");
    expect(report.summaryMarkdown).toContain("/v1/things");
  });

  test("report never mutates its inputs and stays deterministic", () => {
    const input = { patch: patchFor([{ path: "README.md", added: ["# hi"] }]), migrationSql: DROP_SQL };
    const first = generateImpactReport(input);
    const second = generateImpactReport(input);
    expect(second).toEqual(first);
    expect(input).toEqual({
      patch: patchFor([{ path: "README.md", added: ["# hi"] }]),
      migrationSql: DROP_SQL,
    });
  });
});
