import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, getDb, runMigrations } from "./db";
import { createOrganization } from "./orgs";
import { saveBriefRevision } from "./customization-brief";
import {
  getOperatorEnforcementOverview,
  normalizeEntryPointList,
  parseEntryPointsEnv,
  recordShadowDiagnosticsForEntryPoints,
  requireOrganizationId,
} from "./r006-operations";

const DB = join(tmpdir(), `veyra-r006-ops-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-r006-ops-data-${process.pid}`);
process.env.BUILDER_DB_PATH = DB;
process.env.BUILDER_DATA_DIR = DATA;

beforeAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
  runMigrations();
});

afterAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
});

let counter = 0;
function newOrg() {
  counter++;
  return createOrganization({
    name: `Ops Org ${counter}`,
    slug: `ops-org-${counter}`,
    businessType: "services",
    tokenBudget: 250000,
  });
}

describe("R-006 operational readiness helpers", () => {
  test("entry point and organization parsing validates and normalizes operator input", () => {
    expect(
      normalizeEntryPointList([
        " generateInitialVersion ",
        "startIteration",
        "generateInitialVersion",
      ]),
    ).toEqual(["generateInitialVersion", "startIteration"]);
    expect(() => normalizeEntryPointList([])).toThrow(/at least one entry point/);
    expect(() => normalizeEntryPointList(["notAnEntryPoint"])).toThrow(
      /unknown entry point/,
    );
    expect(parseEntryPointsEnv("runPipeline,retryEscalated")).toEqual([
      "runPipeline",
      "retryEscalated",
    ]);
    expect(() => parseEntryPointsEnv("")).toThrow(/BUILDER_ENTRY_POINTS/);
    expect(requireOrganizationId("42")).toBe(42);
    expect(() => requireOrganizationId("0")).toThrow(/BUILDER_ORG_ID/);
    expect(() => requireOrganizationId("abc")).toThrow(/BUILDER_ORG_ID/);
  });

  test("shadow diagnostics batch records telemetry only and overview exposes readiness plus backlog", () => {
    const org = newOrg();
    const secretProse = "CONFIDENTIAL_OPS_PROSE_98765";
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: secretProse,
      blueprint: {
        spec: {
          specVersion: 1 as const,
          app: {
            name: "Ops App",
            tagline: "Ops",
            timezone: "UTC",
            currency: "USD",
          },
          entities: [],
          rules: [],
          dashboards: [],
          navigation: [],
        },
        setupForm: { sections: [] },
      },
    });
    const db = getDb();
    const counts = () => ({
      decisions: (
        db.prepare("SELECT COUNT(*) AS n FROM spec_decisions").get() as { n: number }
      ).n,
      ledgers: (
        db.prepare("SELECT COUNT(*) AS n FROM decision_ledgers").get() as { n: number }
      ).n,
      authEvents: (
        db.prepare("SELECT COUNT(*) AS n FROM authorization_events").get() as { n: number }
      ).n,
      checkpoints: (
        db.prepare("SELECT COUNT(*) AS n FROM decision_admission_checkpoints").get() as {
          n: number;
        }
      ).n,
    });
    const before = counts();
    const diagnostics = recordShadowDiagnosticsForEntryPoints({
      organizationId: org.id,
      entryPoints: ["generateInitialVersion", "startIteration"],
      revisionId: revision.id,
    });
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics.map((entry) => entry.entryPoint)).toEqual([
      "generateInitialVersion",
      "startIteration",
    ]);
    for (const diagnostic of diagnostics) {
      expect(diagnostic.id).toBeGreaterThan(0);
      expect(diagnostic.organizationId).toBe(org.id);
      expect(diagnostic.revisionId).toBe(revision.id);
      expect(diagnostic.verdict).toBe("refuse");
      expect(diagnostic.admissionWouldSucceed).toBe(false);
      expect(diagnostic.reasonClasses.length).toBeGreaterThan(0);
    }
    expect(counts()).toEqual(before);
    expect(JSON.stringify(diagnostics)).not.toContain(secretProse);

    const overview = getOperatorEnforcementOverview(org.id);
    expect(overview.organizationId).toBe(org.id);
    expect(overview.readiness.activated).toBe(false);
    expect(overview.readiness.contractBoundarySatisfied).toBe(false);
    expect(overview.shadowDiagnosticCount).toBe(2);
    expect(overview.recentShadowDiagnostics).toHaveLength(2);
    expect(overview.scopes).toEqual([]);
    expect(overview.activationEvents).toEqual([]);
    expect(overview.backlog.blockedRevisions.length).toBeGreaterThan(0);
    expect(JSON.stringify(overview)).not.toContain(secretProse);
  });

  test("invalid organization, revision, or entry point input fails closed", () => {
    const org = newOrg();
    expect(() =>
      recordShadowDiagnosticsForEntryPoints({
        organizationId: org.id + 9999,
        entryPoints: ["generateInitialVersion"],
      }),
    ).toThrow(/unknown organization/);
    expect(() =>
      recordShadowDiagnosticsForEntryPoints({
        organizationId: org.id,
        entryPoints: ["generateInitialVersion"],
        revisionId: 0,
      }),
    ).toThrow(/revisionId/);
    expect(() =>
      recordShadowDiagnosticsForEntryPoints({
        organizationId: org.id,
        entryPoints: [],
      }),
    ).toThrow(/at least one entry point/);
    expect(() => getOperatorEnforcementOverview(org.id + 9999)).toThrow(
      /unknown organization/,
    );
  });
});
