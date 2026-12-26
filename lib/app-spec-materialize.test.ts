import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  materializeAppSpecInWorktree,
  materializeArchitectureDecisionsInWorktree,
} from "./app-spec-materialize";
import {
  ARCHITECTURE_DECISIONS_PATH,
  ARCHITECTURE_DECISIONS_SCHEMA,
  BASELINE_REFERENCE_POLICY_VERSION,
  type ArchitectureDecisions,
} from "./architecture-policy";
import { appSeedId } from "./app-apply";
import type { BriefRevision } from "./customization-brief";
import type { AppSpec } from "./app-spec";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const SPEC: AppSpec = {
  specVersion: 1,
  app: { name: "Clinic Stock", tagline: "Stock", timezone: "UTC", currency: "USD" },
  entities: [
    {
      key: "inventory_items",
      name: "Inventory Item",
      pluralName: "Inventory Items",
      titleField: "name",
      fields: [
        { key: "name", label: "Name", type: "text", required: true },
        { key: "quantity_on_hand", label: "Qty", type: "number" },
        { key: "reorder_threshold", label: "Threshold", type: "number" },
        { key: "reorder_needed", label: "Reorder", type: "boolean" },
      ],
      views: [],
    },
  ],
  rules: [
    {
      key: "flag_reorder_on_create",
      trigger: { entity: "inventory_items", event: "create" },
      effects: [{ type: "setField", field: "reorder_needed", value: true }],
    },
  ],
  dashboards: [],
  navigation: [{ label: "Inventory", entity: "inventory_items" }],
};

function brief(overrides: Partial<BriefRevision> = {}): BriefRevision {
  return {
    id: 1,
    organizationId: 1,
    revision: 1,
    businessDescription: "Clinic stock",
    visualDirection: "",
    blueprint: { spec: SPEC, setupForm: { sections: [] } },
    setupData: { completed: true },
    seedRows: [
      {
        entity: "inventory_items",
        key: "amoxicillin",
        data: { name: "Amoxicillin 250mg", quantity_on_hand: 3, reorder_threshold: 5 },
      },
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function worktree(): string {
  const dir = join(tmpdir(), `veyra-materialize-${process.pid}-${Math.random().toString(36).slice(2)}`);
  dirs.push(dir);
  mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

const input = (dir: string, overrides: Partial<Parameters<typeof materializeAppSpecInWorktree>[0]> = {}) => ({
  worktree: dir,
  slug: "clinic-stock",
  kind: "generate" as const,
  brief: brief(),
  contract: null,
  organizationId: "11111111-1111-4111-8111-111111111111",
  ...overrides,
});

describe("deterministic app-spec materialization", () => {
  test("writes canonical app.json and seed.json with derived fields before the agent runs", () => {
    const dir = worktree();
    const res = materializeAppSpecInWorktree(input(dir));
    expect(res).toMatchObject({
      ok: true,
      status: "materialized",
      specStatus: "written",
      seedStatus: "written",
    });
    expect(res.files).toEqual(["app-spec/app.json", "app-spec/seed.json"]);
    expect(res.seedRowCount).toBe(1);
    const writtenSpec = JSON.parse(readFileSync(join(dir, "app-spec", "app.json"), "utf8"));
    expect(writtenSpec).toEqual(SPEC);
    const seed = JSON.parse(readFileSync(join(dir, "app-spec", "seed.json"), "utf8"));
    expect(seed).toEqual([
      {
        entity: "inventory_items",
        id: appSeedId("clinic-stock", "inventory_items", "amoxicillin"),
        data: {
          name: "Amoxicillin 250mg",
          quantity_on_hand: 3,
          reorder_threshold: 5,
          reorder_needed: true,
        },
      },
    ]);
  });

  test("is idempotent: a matching existing file is left unchanged", () => {
    const dir = worktree();
    expect(materializeAppSpecInWorktree(input(dir)).status).toBe("materialized");
    const second = materializeAppSpecInWorktree(input(dir));
    expect(second).toMatchObject({
      ok: true,
      status: "unchanged",
      specStatus: "unchanged",
      seedStatus: "unchanged",
      files: [],
    });
  });

  test("fails closed on a conflict and never overwrites an existing differing file", () => {
    const dir = worktree();
    mkdirSync(join(dir, "app-spec"), { recursive: true });
    const custom = JSON.stringify({ ...SPEC, app: { ...SPEC.app, name: "Human edit" } }, null, 2);
    writeFileSync(join(dir, "app-spec", "app.json"), custom, "utf8");
    const res = materializeAppSpecInWorktree(input(dir));
    expect(res).toMatchObject({
      ok: false,
      status: "conflict",
      specStatus: "conflict",
      seedStatus: "written",
    });
    expect(res.conflicts).toEqual(["app-spec/app.json"]);
    expect(readFileSync(join(dir, "app-spec", "app.json"), "utf8")).toBe(custom);
  });

  test("skips iteration runs and non-git fixtures without touching files", () => {
    const dir = worktree();
    const iteration = materializeAppSpecInWorktree(input(dir, { kind: "iteration" }));
    expect(iteration).toMatchObject({ ok: true, status: "skipped" });
    expect(existsSync(join(dir, "app-spec"))).toBe(false);

    const nonGit = join(tmpdir(), `veyra-materialize-nogit-${process.pid}-${Math.random().toString(36).slice(2)}`);
    dirs.push(nonGit);
    mkdirSync(nonGit, { recursive: true });
    const skipped = materializeAppSpecInWorktree(input(nonGit));
    expect(skipped).toMatchObject({ ok: true, status: "skipped" });
    expect(existsSync(join(nonGit, "app-spec"))).toBe(false);
  });

  test("prefers the contract's validated appSpec when supplied", () => {
    const dir = worktree();
    const contractSpec: AppSpec = {
      ...SPEC,
      app: { ...SPEC.app, name: "Contract Spec" },
    };
    const res = materializeAppSpecInWorktree(
      input(dir, {
        contract: {
          objective: "x",
          requirements: [],
          affectedPages: [],
          reuseComponents: [],
          allowedPaths: ["frontend/**", "app-spec/**"],
          protectedPaths: [],
          exclusions: [],
          acceptanceCriteria: [],
          testRequirements: [],
          appSpec: contractSpec,
        },
      })
    );
    expect(res.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "app-spec", "app.json"), "utf8")).app.name).toBe(
      "Contract Spec"
    );
  });

  test("materializes contract architecture decisions canonically and conflicts instead of overwriting", () => {
    const dir = worktree();
    const decisions: ArchitectureDecisions = {
      schema: ARCHITECTURE_DECISIONS_SCHEMA,
      policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
      baselineRef: "feat/builder-prereqs",
      decisions: [
        {
          id: "replace-collab",
          component: "baseline_collaboration_ui",
          treatment: "replace",
          requirementRefs: ["brief:scheduling"],
          justification: "Generic collaboration UI does not fit appointment scheduling.",
          consequences: "Dedicated scheduling routes replace generic task/list surfaces.",
          paths: ["frontend/app/(app)/orgs/[orgId]/schedule/**"],
        },
      ],
    };
    const contract = {
      objective: "x",
      requirements: [],
      affectedPages: [],
      reuseComponents: [],
      allowedPaths: ["frontend/**", "app-spec/**"],
      protectedPaths: [],
      exclusions: [],
      acceptanceCriteria: [],
      testRequirements: [],
      architectureDecisions: decisions,
    };
    const res = materializeAppSpecInWorktree(input(dir, { contract }));
    expect(res.ok).toBe(true);
    expect(res.architectureStatus).toBe("written");
    expect(res.files).toEqual(["app-spec/app.json", "app-spec/seed.json", ARCHITECTURE_DECISIONS_PATH]);
    expect(JSON.parse(readFileSync(join(dir, ARCHITECTURE_DECISIONS_PATH), "utf8"))).toEqual(decisions);

    const second = materializeAppSpecInWorktree(input(dir, { contract }));
    expect(second.ok).toBe(true);
    expect(second.status).toBe("unchanged");
    expect(second.architectureStatus).toBe("unchanged");
    expect(second.files).toEqual([]);

    const original = readFileSync(join(dir, ARCHITECTURE_DECISIONS_PATH), "utf8");
    const conflicting = JSON.parse(original) as ArchitectureDecisions;
    conflicting.decisions[0].justification = "Human edited justification";
    writeFileSync(join(dir, ARCHITECTURE_DECISIONS_PATH), JSON.stringify(conflicting, null, 2), "utf8");
    const conflict = materializeAppSpecInWorktree(input(dir, { contract }));
    expect(conflict.ok).toBe(false);
    expect(conflict.status).toBe("conflict");
    expect(conflict.architectureStatus).toBe("conflict");
    expect(conflict.conflicts).toContain(ARCHITECTURE_DECISIONS_PATH);
    expect(readFileSync(join(dir, ARCHITECTURE_DECISIONS_PATH), "utf8")).toContain(
      "Human edited justification"
    );
  });

  test("iteration materialization replaces stale sidecar from the approved feedback contract", () => {
    const dir = worktree();
    const decisions: ArchitectureDecisions = {
      schema: ARCHITECTURE_DECISIONS_SCHEMA,
      policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
      baselineRef: "feat/builder-prereqs",
      decisions: [
        {
          id: "retain-runtime",
          component: "app_spec_runtime",
          treatment: "retain",
          requirementRefs: ["R1"],
          justification: "Runtime contract retained.",
          consequences: "No platform change.",
          paths: ["app-spec/app.json"],
        },
      ],
    };
    const contract = {
      objective: "x",
      requirements: [],
      affectedPages: [],
      reuseComponents: [],
      allowedPaths: ["frontend/**", "app-spec/**"],
      protectedPaths: [],
      exclusions: [],
      acceptanceCriteria: [],
      testRequirements: [],
      architectureDecisions: decisions,
    };
    // Existing previous-version sidecar with a stale decision.
    mkdirSync(join(dir, "app-spec"), { recursive: true });
    writeFileSync(
      join(dir, ARCHITECTURE_DECISIONS_PATH),
      JSON.stringify({ ...decisions, baselineRef: "stale-version" }, null, 2),
      "utf8"
    );
    const res = materializeArchitectureDecisionsInWorktree({ worktree: dir, contract });
    expect(res).toMatchObject({
      ok: true,
      status: "materialized",
      architectureStatus: "written",
      files: [ARCHITECTURE_DECISIONS_PATH],
    });
    expect(JSON.parse(readFileSync(join(dir, ARCHITECTURE_DECISIONS_PATH), "utf8"))).toEqual(decisions);
    expect(materializeArchitectureDecisionsInWorktree({ worktree: dir, contract }).status).toBe("unchanged");
    expect(materializeArchitectureDecisionsInWorktree({ worktree: dir, contract: null }).status).toBe("skipped");
    expect(
      materializeArchitectureDecisionsInWorktree({
        worktree: dir,
        contract: {
          ...contract,
          architectureDecisions: { schema: "bad" } as unknown as ArchitectureDecisions,
        },
      }).status
    ).toBe("failed");
  });
});
