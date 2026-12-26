import { afterEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  materializeAppSpecInWorktree,
  materializeDomainArchitectureInWorktree,
} from "../app-spec-materialize";
import {
  clampTaskContract,
  inspectTaskContract,
  validateTaskContract,
  type TaskContract,
} from "../contracts";
import { normalizeRepairCellPath } from "../plan-contract-repair";
import { diffTaskContractDecisions } from "../plan-contract-stability";
import type { BriefRevision } from "../customization-brief";
import type { AppSpec } from "../app-spec";
import { getDomainArchitectureFixture } from "./fixtures";
import {
  DOMAIN_ARTIFACT_PATHS,
  DOMAIN_ARTIFACT_PATHS_ALL,
  buildDomainArchitectureFiles,
} from "./bundle";
import { buildTaskContextPacket } from "../task-context";
import type { PlannedTask } from "../task-plan";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const SPEC: AppSpec = {
  specVersion: 1,
  app: { name: "Wholesale", tagline: "Wholesale ops", timezone: "UTC", currency: "USD" },
  entities: [
    {
      key: "products",
      name: "Product",
      pluralName: "Products",
      titleField: "name",
      fields: [
        { key: "name", label: "Name", type: "text", required: true },
        { key: "stock_level", label: "Stock", type: "number" },
      ],
      views: [],
    },
  ],
  rules: [],
  dashboards: [],
  navigation: [{ label: "Products", entity: "products" }],
};

function brief(): BriefRevision {
  return {
    id: 1,
    organizationId: 1,
    revision: 1,
    businessDescription: "Wholesale distribution",
    visualDirection: "",
    blueprint: { spec: SPEC, setupForm: { sections: [] } },
    setupData: { completed: true },
    seedRows: [{ entity: "products", key: "beans", data: { name: "Beans", stock_level: 4 } }],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function worktree(): string {
  const dir = join(
    tmpdir(),
    `veyra-domain-materialize-${process.pid}-${Math.random().toString(36).slice(2)}`
  );
  dirs.push(dir);
  mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

function domainContract(): TaskContract {
  const fixture = JSON.parse(
    JSON.stringify(getDomainArchitectureFixture("wholesale"))
  ) as {
    domain: unknown;
    capabilityMapping: unknown;
    uiSpec: unknown;
  };
  const base: TaskContract = {
    objective: "Build wholesale operations application",
    requirements: ["req-stock-visibility"],
    affectedPages: ["dashboard"],
    reuseComponents: ["Table"],
    allowedPaths: ["frontend/**"],
    protectedPaths: [],
    exclusions: [],
    acceptanceCriteria: ["Wholesale app works"],
    testRequirements: ["vitest"],
    domainArchitecture: {
      domain: fixture.domain as TaskContract["domainArchitecture"] extends infer T
        ? T extends { domain: infer D }
          ? D
          : never
        : never,
      capabilityMapping: fixture.capabilityMapping as never,
      uiSpec: fixture.uiSpec as never,
    },
  };
  return validateTaskContract(base);
}

describe("domain architecture contract and materialization", () => {
  test("contract validates domainArchitecture and clamp auto-allows pipeline-owned sidecars", () => {
    const contract = domainContract();
    expect(contract.domainArchitecture).toBeDefined();
    const fixture = getDomainArchitectureFixture("wholesale");
    const raw = {
      objective: "Build wholesale",
      requirements: ["r"],
      affectedPages: ["dashboard"],
      reuseComponents: [],
      allowedPaths: ["frontend/**"],
      protectedPaths: [],
      exclusions: [],
      acceptanceCriteria: ["works"],
      testRequirements: ["vitest"],
      domainArchitecture: {
        domain: fixture.domain,
        capabilityMapping: fixture.capabilityMapping,
        uiSpec: fixture.uiSpec,
      },
    };
    const inspected = inspectTaskContract(raw);
    expect(inspected.contract?.domainArchitecture).toBeDefined();
    const clamped = clampTaskContract(inspected.contract!);
    for (const path of DOMAIN_ARTIFACT_PATHS_ALL) {
      expect(clamped.allowedPaths).toContain(path);
    }
    expect(clamped.domainArchitecture).toBeDefined();

    const bad = {
      ...raw,
      domainArchitecture: {
        ...(raw.domainArchitecture as unknown as Record<string, unknown>),
        domain: { owner: "pipeline", schema: "veyra-domain-model-1" },
      },
    };
    const badInspect = inspectTaskContract(bad);
    expect(badInspect.contract).toBeNull();
    expect(badInspect.issues.some((i) => i.path.startsWith("contract.domainArchitecture"))).toBe(true);
  });

  test("enforced plan repair treats domainArchitecture as a top-level decision cell", () => {
    expect(normalizeRepairCellPath("contract.domainArchitecture.domain.requirements")).toBe(
      "domainArchitecture"
    );
    const diff = diffTaskContractDecisions(
      { domainArchitecture: { domain: { name: "A" } } },
      { domainArchitecture: { domain: { name: "B" } } }
    );
    expect(diff.changedFields).toContain("domainArchitecture");
    expect(diff.structurallyEqual).toBe(false);
  });

  test("generate materializes sealed domain sidecars and is idempotent", () => {
    const dir = worktree();
    const contract = domainContract();
    contract.appSpec = SPEC;
    const compiled = buildDomainArchitectureFiles(contract.domainArchitecture!, {
      sourceRevision: "iteration-9",
    });
    expect(compiled.ok, compiled.issues.map((i) => i.message).join("; ")).toBe(true);
    const first = materializeAppSpecInWorktree({
      worktree: dir,
      slug: "wholesale-org",
      kind: "generate",
      brief: brief(),
      contract,
      organizationId: "11111111-1111-4111-8111-111111111111",
      sourceRevision: "iteration-9",
    });
    expect(first.ok, first.error ?? first.reason).toBe(true);
    expect(first.status).toBe("materialized");
    expect(first.domainStatus).toBe("written");
    for (const path of DOMAIN_ARTIFACT_PATHS_ALL) {
      expect(first.files).toContain(path);
      const artifact = JSON.parse(readFileSync(join(dir, path), "utf8")) as Record<string, unknown>;
      expect(artifact.owner).toBe("pipeline");
      expect(artifact.sourceRevision).toBe("iteration-9");
      expect(artifact.integrity).toBeDefined();
    }
    expect(first.files).toContain("app-spec/app.json");
    expect(first.files).toContain("app-spec/seed.json");
    const appSpec = JSON.parse(readFileSync(join(dir, "app-spec/app.json"), "utf8")) as {
      entities: Array<{ key: string }>;
    };
    expect(appSpec).toEqual(compiled.compilation!.appSpec);
    expect(appSpec.entities.map((e) => e.key)).toContain("product");
    expect(appSpec.entities.map((e) => e.key)).not.toContain("products");

    const second = materializeAppSpecInWorktree({
      worktree: dir,
      slug: "wholesale-org",
      kind: "generate",
      brief: brief(),
      contract,
      organizationId: "11111111-1111-4111-8111-111111111111",
      sourceRevision: "iteration-9",
    });
    expect(second).toMatchObject({
      ok: true,
      status: "unchanged",
      domainStatus: "unchanged",
      files: [],
    });
  });

  test("generate conflicts instead of overwriting a differing domain sidecar", () => {
    const dir = worktree();
    mkdirSync(join(dir, "app-spec"), { recursive: true });
    writeFileSync(join(dir, DOMAIN_ARTIFACT_PATHS.domain), '{"tampered":true}\n', "utf8");
    const result = materializeAppSpecInWorktree({
      worktree: dir,
      slug: "wholesale-org",
      kind: "generate",
      brief: brief(),
      contract: domainContract(),
      organizationId: "11111111-1111-4111-8111-111111111111",
      sourceRevision: "iteration-9",
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("conflict");
    expect(result.domainStatus).toBe("conflict");
    expect(result.conflicts).toContain(DOMAIN_ARTIFACT_PATHS.domain);
    expect(readFileSync(join(dir, DOMAIN_ARTIFACT_PATHS.domain), "utf8")).toBe(
      '{"tampered":true}\n'
    );
  });

  test("iteration materialization replaces stale sidecars and is idempotent", () => {
    const dir = worktree();
    mkdirSync(join(dir, "app-spec"), { recursive: true });
    writeFileSync(join(dir, DOMAIN_ARTIFACT_PATHS.uiSpec), '{"stale":true}\n', "utf8");
    writeFileSync(join(dir, "app-spec/app.json"), '{"stale":true}\n', "utf8");
    const contract = domainContract();
    const compiled = buildDomainArchitectureFiles(contract.domainArchitecture!, {
      sourceRevision: "iteration-3",
    });
    expect(compiled.ok, compiled.issues.map((i) => i.message).join("; ")).toBe(true);
    const first = materializeDomainArchitectureInWorktree({
      worktree: dir,
      contract,
      sourceRevision: "iteration-3",
    });
    expect(first.ok, first.error ?? first.reason).toBe(true);
    expect(first.status).toBe("materialized");
    expect(first.domainStatus).toBe("written");
    expect(first.specStatus).toBe("written");
    expect(first.files.sort()).toEqual(
      [...DOMAIN_ARTIFACT_PATHS_ALL, "app-spec/app.json"].sort()
    );
    expect(existsSync(join(dir, DOMAIN_ARTIFACT_PATHS.traceability))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "app-spec/app.json"), "utf8"))).toEqual(
      compiled.compilation!.appSpec
    );
    const ui = JSON.parse(readFileSync(join(dir, DOMAIN_ARTIFACT_PATHS.uiSpec), "utf8"));
    expect(ui.sourceRevision).toBe("iteration-3");
    expect(ui.stale).toBeUndefined();

    const second = materializeDomainArchitectureInWorktree({
      worktree: dir,
      contract,
      sourceRevision: "iteration-3",
    });
    expect(second).toMatchObject({
      ok: true,
      status: "unchanged",
      domainStatus: "unchanged",
      specStatus: "unchanged",
      files: [],
    });

    const missing = materializeDomainArchitectureInWorktree({ worktree: dir, contract: null });
    expect(missing).toMatchObject({ ok: true, status: "skipped" });
    expect(missing.domainStatus).toBeUndefined();
  });

  test("task context packets include the relevant domain architecture slice", () => {
    const contract = domainContract();
    const task: PlannedTask = {
      id: "inventory-ui",
      title: "Inventory operations UI",
      objective: "Implement inventory health and restock board pages.",
      ownedPaths: ["frontend/features/inventory/**"],
      affectedPages: ["inventory-health", "purchase-orders", "product"],
      reuseComponents: [],
      acceptanceCriteria: ["Inventory pages render domain data"],
      testDescriptors: [],
    };
    const packet = buildTaskContextPacket({
      worktree: join(tmpdir(), `missing-veyra-domain-ctx-${Date.now()}`),
      task,
      contract,
    });
    expect(packet).toContain("Domain architecture context");
    expect(packet).toContain("Copper Kettle Wholesale");
    expect(packet).toContain("inventory-health");
    expect(packet).toContain("expressibility=app_spec");
    expect(packet).toContain("cap-inventory-health(introduce→app_spec)");
    expect(packet).toContain("mapping cap-inventory-health: introduce");
    expect(packet).toContain("po-lifecycle on purchase_order");
    expect(packet).toContain("Pipeline-owned sidecars");
    // Custom page context is surfaced for custom_frontend work.
    const customTask: PlannedTask = {
      ...task,
      id: "restock-ui",
      affectedPages: ["restock-board"],
    };
    const customPacket = buildTaskContextPacket({
      worktree: join(tmpdir(), `missing-veyra-domain-ctx-${Date.now()}`),
      task: customTask,
      contract,
    });
    expect(customPacket).toContain("restock-board");
    expect(customPacket).toContain("expressibility=custom_frontend");
    expect(customPacket).toContain("Custom frontend requirement");
    // Packet remains bounded by maxChars.
    const bounded = buildTaskContextPacket({
      worktree: join(tmpdir(), `missing-veyra-domain-ctx-${Date.now()}`),
      task,
      contract,
      maxChars: 500,
    });
    expect(bounded.length).toBeLessThanOrEqual(500);
  });
});
