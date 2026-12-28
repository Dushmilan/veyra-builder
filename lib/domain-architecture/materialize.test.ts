import { afterEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  domainPresentationOptions,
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
      ...domainPresentationOptions(brief()),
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

  test("domain clamp strips pipeline-owned app-spec files from task ownership", () => {
    const fixture = getDomainArchitectureFixture("wholesale");
    const raw = {
      objective: "Build wholesale operations",
      requirements: ["r"],
      affectedPages: ["dashboard"],
      reuseComponents: [],
      allowedPaths: ["frontend/**", "app-spec/app.json"],
      protectedPaths: [],
      exclusions: [],
      acceptanceCriteria: ["works"],
      testRequirements: ["vitest"],
      domainArchitecture: {
        domain: fixture.domain,
        capabilityMapping: fixture.capabilityMapping,
        uiSpec: fixture.uiSpec,
      },
      tasks: [
        {
          id: "core-theme",
          title: "Theme tokens",
          objective: "Implement theme tokens in frontend CSS and edit app-spec/app.json theme.",
          ownedPaths: ["frontend/**", "app-spec/app.json"],
          affectedPages: ["dashboard"],
          reuseComponents: [],
          acceptanceCriteria: ["Theme applied"],
          testDescriptors: [],
        },
        {
          id: "spec-only",
          title: "Spec only",
          objective: "Edit only the canonical App Spec.",
          ownedPaths: ["app-spec/app.json"],
          affectedPages: ["dashboard"],
          reuseComponents: [],
          acceptanceCriteria: ["Spec updated"],
          testDescriptors: [],
        },
      ],
    };
    const inspected = inspectTaskContract(raw);
    expect(inspected.errors, inspected.errors.join("; ")).toEqual([]);
    const clamped = clampTaskContract(inspected.contract!);
    expect(clamped.tasks?.[0]?.ownedPaths).toEqual(["frontend/**"]);
    expect(clamped.tasks?.[1]?.ownedPaths).toEqual(["frontend/**"]);
    expect(clamped.allowedPaths).toContain("app-spec/app.json");

    const omittedCanonical = clampTaskContract({
      ...inspected.contract!,
      allowedPaths: ["frontend/**"],
      exclusions: [],
    });
    for (const path of ["app-spec/app.json", "app-spec/seed.json", ...DOMAIN_ARTIFACT_PATHS_ALL]) {
      expect(omittedCanonical.allowedPaths).toContain(path);
    }
  });

  test("generate materialization compiles brief blueprint app config and theme into canonical App Spec", () => {
    const dir = worktree();
    const theme = {
      palette: {
        light: {
          background: "#fff9f0",
          surface: "#f6e8d7",
          text: "#2b1810",
          textMuted: "#624536",
          accent: "#87411f",
          accentForeground: "#ffffff",
          border: "#d8bfa6",
        },
        dark: {
          background: "#160f0c",
          surface: "#251812",
          text: "#fff5e8",
          textMuted: "#d8bda6",
          accent: "#efa36f",
          accentForeground: "#241109",
          border: "#6b4937",
        },
      },
      typography: "sans" as const,
      density: "comfortable" as const,
      radius: "soft" as const,
    };
    const themedBrief: BriefRevision = {
      ...brief(),
      blueprint: {
        ...brief().blueprint,
        spec: {
          ...SPEC,
          app: {
            name: "Copper Kettle Wholesale",
            tagline: "Neighborhood cafe wholesale beans",
            timezone: "UTC",
            currency: "USD",
            theme,
          },
        },
      },
    };
    const contract = domainContract();
    const res = materializeAppSpecInWorktree({
      worktree: dir,
      slug: "wholesale-org",
      kind: "generate",
      brief: themedBrief,
      contract,
      organizationId: "11111111-1111-4111-8111-111111111111",
      sourceRevision: "iteration-9",
    });
    expect(res.ok, res.error ?? res.reason).toBe(true);
    const appSpec = JSON.parse(readFileSync(join(dir, "app-spec/app.json"), "utf8")) as {
      app: { name: string; tagline: string; theme?: unknown };
    };
    expect(appSpec.app.name).toBe("Copper Kettle Wholesale");
    expect(appSpec.app.tagline).toBe("Neighborhood cafe wholesale beans");
    expect(appSpec.app.theme).toEqual(theme);
    const expected = buildDomainArchitectureFiles(contract.domainArchitecture!, {
      sourceRevision: "iteration-9",
      appConfig: {
        name: "Copper Kettle Wholesale",
        tagline: "Neighborhood cafe wholesale beans",
        timezone: "UTC",
        currency: "USD",
      },
      theme,
    });
    expect(expected.ok).toBe(true);
    expect(appSpec).toEqual(expected.compilation!.appSpec);

    // Iteration materialization also honors the brief presentation options.
    const iterationDir = worktree();
    const iter = materializeDomainArchitectureInWorktree({
      worktree: iterationDir,
      contract,
      sourceRevision: "iteration-10",
      brief: themedBrief,
    });
    expect(iter.ok, iter.error ?? iter.reason).toBe(true);
    const iterSpec = JSON.parse(
      readFileSync(join(iterationDir, "app-spec/app.json"), "utf8")
    ) as { app: { tagline: string; theme?: unknown } };
    expect(iterSpec.app.tagline).toBe("Neighborhood cafe wholesale beans");
    expect(iterSpec.app.theme).toEqual(theme);
  });

  test("domain generate correction restores canonical app-spec drift only when requested", () => {
    const dir = worktree();
    const contract = domainContract();
    const baseInput = {
      worktree: dir,
      slug: "wholesale-org",
      kind: "generate" as const,
      brief: brief(),
      contract,
      organizationId: "11111111-1111-4111-8111-111111111111",
      sourceRevision: "iteration-9",
    };
    expect(materializeAppSpecInWorktree(baseInput).ok).toBe(true);
    // Simulate agent edits drifting the canonical files after attempt 0.
    const appPath = join(dir, "app-spec/app.json");
    const edited = JSON.parse(readFileSync(appPath, "utf8")) as { app: { tagline: string } };
    edited.app.tagline = "Agent edited tagline";
    writeFileSync(appPath, `${JSON.stringify(edited, null, 2)}\n`, "utf8");
    writeFileSync(join(dir, DOMAIN_ARTIFACT_PATHS.uiSpec), '{"tampered":true}\n', "utf8");

    const conflict = materializeAppSpecInWorktree(baseInput);
    expect(conflict.ok).toBe(false);
    expect(conflict.status).toBe("conflict");
    expect(conflict.conflicts).toContain("app-spec/app.json");
    expect(conflict.conflicts).toContain(DOMAIN_ARTIFACT_PATHS.uiSpec);

    const restored = materializeAppSpecInWorktree({ ...baseInput, restoreCanonical: true });
    expect(restored.ok, restored.error ?? restored.reason).toBe(true);
    expect(restored.status).toBe("materialized");
    expect(restored.conflicts).toEqual([]);
    expect(restored.files).toContain("app-spec/app.json");
    expect(restored.files).toContain(DOMAIN_ARTIFACT_PATHS.uiSpec);
    const expected = buildDomainArchitectureFiles(contract.domainArchitecture!, {
      sourceRevision: "iteration-9",
      ...domainPresentationOptions(brief()),
    });
    expect(JSON.parse(readFileSync(appPath, "utf8"))).toEqual(expected.compilation!.appSpec);
    expect(JSON.parse(readFileSync(join(dir, DOMAIN_ARTIFACT_PATHS.uiSpec), "utf8"))).toEqual(
      expected.parsedFiles[DOMAIN_ARTIFACT_PATHS.uiSpec]
    );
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
