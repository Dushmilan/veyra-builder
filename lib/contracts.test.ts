import { describe, expect, test } from "vitest";
import {
  checkContractScope,
  clampTaskContract,
  inspectTaskContract,
  matchesPathPattern,
  validateTaskContract,
  type TaskContract,
} from "./contracts";
import type { AppSpec } from "./app-spec";
import {
  ARCHITECTURE_DECISIONS_PATH,
  ARCHITECTURE_DECISIONS_SCHEMA,
  BASELINE_REFERENCE_POLICY_VERSION,
  type ArchitectureDecisions,
} from "./architecture-policy";

function base(patch: Partial<TaskContract> = {}): TaskContract {
  return {
    objective: "Do the thing",
    requirements: ["req"],
    affectedPages: ["dashboard"],
    reuseComponents: ["Card"],
    allowedPaths: ["frontend/**"],
    protectedPaths: [],
    exclusions: [],
    acceptanceCriteria: ["works"],
    testRequirements: ["vitest"],
    ...patch,
  };
}

describe("validateTaskContract", () => {
  test("accepts a valid contract and ignores unknown fields", () => {
    const out = validateTaskContract({ ...base(), extra: 1, nested: { nope: true } });
    expect(out).toEqual(base());
  });

  test("validate rejects missing acceptanceCriteria (field order: requirements reported first)", () => {
    expect(() => validateTaskContract({ objective: "x" })).toThrow(/contract\.requirements/);
  });

  test("reports the first missing field in interface order", () => {
    expect(() => validateTaskContract({})).toThrow(/contract\.objective/);
    const noAcceptance = { ...base() } as Record<string, unknown>;
    delete noAcceptance.acceptanceCriteria;
    expect(() => validateTaskContract(noAcceptance)).toThrow(/contract\.acceptanceCriteria/);
    const noTests = { ...base() } as Record<string, unknown>;
    delete noTests.testRequirements;
    expect(() => validateTaskContract(noTests)).toThrow(/contract\.testRequirements/);
  });

  test("rejects wrong-typed fields with contract.<field> prefix", () => {
    expect(() => validateTaskContract(base({ objective: 42 as unknown as string }))).toThrow(
      /contract\.objective/
    );
    expect(() =>
      validateTaskContract(base({ requirements: "nope" as unknown as string[] }))
    ).toThrow(/contract\.requirements/);
    expect(() =>
      validateTaskContract(base({ allowedPaths: ["frontend/**", 7] as unknown as string[] }))
    ).toThrow(/contract\.allowedPaths/);
    expect(() =>
      validateTaskContract(base({ exclusions: null as unknown as string[] }))
    ).toThrow(/contract\.exclusions/);
  });

  test("rejects non-object input as a missing objective", () => {
    for (const bad of [null, undefined, "nope", 42, []]) {
      expect(() => validateTaskContract(bad)).toThrow(/contract\.objective/);
    }
  });

  test("accepts optional appSpec, validates it, and omits it when absent", () => {
    const sample = {
      specVersion: 1,
      app: { name: "Deals", tagline: "Close deals", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "deals",
          name: "Deal",
          pluralName: "Deals",
          titleField: "name",
          fields: [{ key: "name", label: "Name", type: "text" }],
          views: [],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Deals", entity: "deals" }],
    };
    const out = validateTaskContract({ ...base(), appSpec: sample });
    expect(out.appSpec).toEqual(sample);
    expect(validateTaskContract(base())).not.toHaveProperty("appSpec");
    expect(validateTaskContract(base())).toEqual(base());
  });

  test("invalid appSpec reports structured contract.appSpec error", () => {
    for (const bad of [null, "not a spec", []]) {
      expect(() => validateTaskContract({ ...base(), appSpec: bad })).toThrow(/contract\.appSpec:/);
    }
  });

  test("inspectTaskContract collects all schema errors while validateTaskContract throws the first", () => {
    const invalid = {
      ...base(),
      objective: 42,
      requirements: "nope",
      exclusions: null,
      tasks: [{ id: "BAD ID" }],
    };
    const inspection = inspectTaskContract(invalid);
    expect(inspection.contract).toBeNull();
    expect(inspection.errors).toEqual(
      expect.arrayContaining([
        "contract.objective: must be a string",
        "contract.requirements: must be an array of strings",
        "contract.exclusions: must be an array of strings",
        expect.stringContaining("contract.tasks[0].id: must be a lowercase slug"),
      ])
    );
    expect(inspection.issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "contract.objective",
        "contract.requirements",
        "contract.exclusions",
        "contract.tasks[0].id",
      ])
    );
    expect(() => validateTaskContract(invalid)).toThrow(/contract\.objective/);

    const valid = inspectTaskContract(base());
    expect(valid.errors).toEqual([]);
    expect(valid.issues).toEqual([]);
    expect(valid.contract).toEqual(base());
  });
});

describe("matchesPathPattern", () => {
  test("** suffix matches by directory prefix", () => {
    expect(matchesPathPattern("frontend/src/x.ts", "frontend/src/**")).toBe(true);
    expect(matchesPathPattern("frontend/src/deep/x.ts", "frontend/src/**")).toBe(true);
    expect(matchesPathPattern("frontend/other/x.ts", "frontend/src/**")).toBe(false);
    expect(matchesPathPattern("frontend/srcother/x.ts", "frontend/src/**")).toBe(false);
  });

  test("exact match otherwise", () => {
    expect(matchesPathPattern("frontend/a.ts", "frontend/a.ts")).toBe(true);
    expect(matchesPathPattern("frontend/a.ts2", "frontend/a.ts")).toBe(false);
    expect(matchesPathPattern("frontend/a.ts.bak", "frontend/a.ts")).toBe(false);
  });

  test("bare directory prefix matches descendants on segment boundaries", () => {
    expect(matchesPathPattern("frontend/src/x.ts", "frontend/src")).toBe(true);
    expect(matchesPathPattern("frontend/srcother/x.ts", "frontend/src")).toBe(false);
    expect(matchesPathPattern("frontend/x.ts", "frontend")).toBe(true);
  });

  test("single * glob matches within a path segment only", () => {
    // Regression (live northwind3 run): the planner emitted stem globs
    // like `frontend/lib/brand*`; the scope gate treated `*` literally
    // and rejected the very files the contract asked for.
    expect(matchesPathPattern("frontend/lib/brand.ts", "frontend/lib/brand*")).toBe(true);
    expect(matchesPathPattern("frontend/lib/brand.test.ts", "frontend/lib/brand*")).toBe(true);
    expect(matchesPathPattern("frontend/lib/brand-ui.test.ts", "frontend/lib/brand*")).toBe(true);
    expect(matchesPathPattern("frontend/components/marketing/landing.tsx", "frontend/components/marketing/landing*")).toBe(true);
    expect(matchesPathPattern("frontend/lib/other.ts", "frontend/lib/brand*")).toBe(false);
    expect(matchesPathPattern("frontend/lib/brand/x.ts", "frontend/lib/brand*")).toBe(false);
    expect(matchesPathPattern("frontend/lib/brandx/y.ts", "frontend/lib/brand*")).toBe(false);
  });

  test("leading ./ is normalised on both sides", () => {
    expect(matchesPathPattern("./frontend/src/x.ts", "frontend/src/**")).toBe(true);
    expect(matchesPathPattern("frontend/src/x.ts", "./frontend/src/**")).toBe(true);
  });
});

describe("clampTaskContract", () => {
  test("clamp drops backend and protected allowed paths", () => {
    const c = clampTaskContract(
      base({ allowedPaths: ["frontend/src/**", "backend/**", "frontend/next.config.ts"] })
    );
    expect(c.allowedPaths).toEqual(["frontend/src/**"]);
  });

  test("clamp drops every non-frontend allowed entry", () => {
    const c = clampTaskContract(
      base({
        allowedPaths: [
          "frontend/src/**",
          "backend/**",
          "Makefile",
          "scripts/**",
          ".github/**",
          "frontend-other/**",
          "**",
        ],
      })
    );
    expect(c.allowedPaths).toEqual(["frontend/src/**"]);
  });

  test("exclusion wins over an identical or subset allow, and the exclusion is kept", () => {
    const exact = clampTaskContract(
      base({ allowedPaths: ["frontend/src/auth/**"], exclusions: ["frontend/src/auth/**"] })
    );
    expect(exact.allowedPaths).toEqual([]);
    expect(exact.exclusions).toEqual(["frontend/src/auth/**"]);

    const subset = clampTaskContract(
      base({ allowedPaths: ["frontend/src/auth/x.ts"], exclusions: ["frontend/src/auth/**"] })
    );
    expect(subset.allowedPaths).toEqual([]);
  });

  test("a broad allow survives a narrow exclusion (the gate still excludes per-file)", () => {
    const c = clampTaskContract(
      base({ allowedPaths: ["frontend/**"], exclusions: ["frontend/src/auth/**"] })
    );
    expect(c.allowedPaths).toEqual(["frontend/**"]);
    expect(c.exclusions).toEqual(["frontend/src/auth/**"]);
  });

  test("clamp drops allows matching the contract protectedPaths", () => {
    const c = clampTaskContract(
      base({
        allowedPaths: ["frontend/src/auth/**", "frontend/src/auth/x.ts", "frontend/src/**"],
        protectedPaths: ["frontend/src/auth/**"],
      })
    );
    expect(c.allowedPaths).toEqual(["frontend/src/**"]);
  });

  test("always appends the protected list, preserving existing entries, idempotently", () => {
    const once = clampTaskContract(base({ protectedPaths: ["frontend/src/auth/**"] }));
    expect(once.protectedPaths[0]).toBe("frontend/src/auth/**");
    for (const p of [
      "Makefile",
      ".github/**",
      "deploy/**",
      "scripts/**",
      ".opencode/**",
      "frontend/next.config.ts",
      "backend/migrations/**",
    ]) {
      expect(once.protectedPaths).toContain(p);
    }
    expect(clampTaskContract(once).protectedPaths).toEqual(once.protectedPaths);
  });

  test("allows app-spec paths alongside frontend and preserves appSpec", () => {
    const appSpec: AppSpec = {
      specVersion: 1,
      app: { name: "Clients", tagline: "Keep clients close", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "clients",
          name: "Client",
          pluralName: "Clients",
          titleField: "name",
          fields: [{ key: "name", label: "Name", type: "text" }],
          views: [],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Clients", entity: "clients" }],
    };
    const c = clampTaskContract(
      base({
        allowedPaths: ["frontend/**", "app-spec/app.json", "app-spec/**", "backend/**"],
        appSpec,
      })
    );
    expect(c.allowedPaths).toEqual(["frontend/**", "app-spec/app.json", "app-spec/**"]);
    expect(c.appSpec).toEqual(appSpec);
  });

  test("exclusions win over app-spec allows and are preserved", () => {
    const c = clampTaskContract(
      base({ allowedPaths: ["app-spec/app.json", "app-spec/**"], exclusions: ["app-spec/secret/**"] })
    );
    expect(c.allowedPaths).toEqual(["app-spec/app.json", "app-spec/**"]);
    expect(c.exclusions).toEqual(["app-spec/secret/**"]);
    const r = checkContractScope(["app-spec/secret/x.json"], c);
    expect(r.violations).toEqual([{ path: "app-spec/secret/x.json", reason: "excluded" }]);
  });

  test("canonical architecture sidecar is allowed when architectureDecisions are emitted", () => {
    const architectureDecisions: ArchitectureDecisions = {
      schema: ARCHITECTURE_DECISIONS_SCHEMA,
      policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
      baselineRef: "feat/builder-prereqs",
      decisions: [
        {
          id: "retain-runtime",
          component: "app_spec_runtime",
          treatment: "retain",
          requirementRefs: ["R1"],
          justification: "App Spec runtime remains the platform contract.",
          consequences: "Business code uses the existing runtime.",
          paths: ["app-spec/app.json", "app-spec/seed.json"],
        },
        {
          id: "introduce-setup-flow",
          component: "wholesale_setup_flow",
          treatment: "introduce",
          requirementRefs: ["R5"],
          justification: "Business-specific setup form.",
          consequences: "Adds setup components without changing platform services.",
          paths: ["frontend/components/wholesale/**"],
        },
      ],
    };
    // Reproduces the benchmark contract: app-spec/app.json and seed.json were
    // listed, architectureDecisions were emitted, but the canonical sidecar
    // materialized by the control plane was omitted from allowedPaths.
    const c = clampTaskContract(
      base({
        allowedPaths: ["frontend/**", "app-spec/app.json", "app-spec/seed.json"],
        architectureDecisions,
      })
    );
    expect(c.allowedPaths).toEqual([
      "frontend/**",
      "app-spec/app.json",
      "app-spec/seed.json",
      ARCHITECTURE_DECISIONS_PATH,
    ]);
    expect(
      checkContractScope(
        ["app-spec/architecture.json", "app-spec/app.json", "frontend/components/wholesale/setup.ts"],
        c
      ).ok
    ).toBe(true);
    expect(checkContractScope(["backend/internal/x.go"], c).ok).toBe(false);
    expect(clampTaskContract(c).allowedPaths).toEqual(c.allowedPaths);

    // No duplicate when the planner already allowed app-spec/**.
    const covered = clampTaskContract(
      base({ allowedPaths: ["app-spec/**"], architectureDecisions })
    );
    expect(covered.allowedPaths).toEqual(["app-spec/**"]);

    // Explicit exclusions and protectedPaths still win over canonicalization.
    const excluded = clampTaskContract(
      base({
        allowedPaths: ["frontend/**"],
        exclusions: [ARCHITECTURE_DECISIONS_PATH],
        architectureDecisions,
      })
    );
    expect(excluded.allowedPaths).toEqual(["frontend/**"]);
    const protectedOut = clampTaskContract(
      base({
        allowedPaths: ["frontend/**"],
        protectedPaths: [ARCHITECTURE_DECISIONS_PATH],
        architectureDecisions,
      })
    );
    expect(protectedOut.allowedPaths).toEqual(["frontend/**"]);

    // Without decisions, scope is unchanged.
    expect(clampTaskContract(base({ allowedPaths: ["frontend/**"] })).allowedPaths).toEqual([
      "frontend/**",
    ]);
  });

  test("does not mutate the input contract", () => {
    const input = base({
      allowedPaths: ["frontend/src/**", "backend/**"],
      protectedPaths: ["frontend/src/auth/**"],
    });
    const snapshot = JSON.parse(JSON.stringify(input)) as TaskContract;
    clampTaskContract(input);
    expect(input).toEqual(snapshot);
  });
});

describe("checkContractScope", () => {
  test("scope gate rejects backend change", () => {
    const r = checkContractScope(["backend/internal/x.go"], base({ allowedPaths: ["frontend/**"] }));
    expect(r.ok).toBe(false);
    expect(r.violations[0]?.reason).toMatch(/outside allowed_paths/);
  });

  test("exclusion wins over allow", () => {
    const r = checkContractScope(
      ["frontend/src/auth/x.ts"],
      base({ allowedPaths: ["frontend/**"], exclusions: ["frontend/src/auth/**"] })
    );
    expect(r.violations[0]?.reason).toBe("excluded");
  });

  test("allowed in-scope paths pass", () => {
    const r = checkContractScope(
      ["frontend/src/x.ts", "frontend/src/deep/y.ts"],
      base({ allowedPaths: ["frontend/src/**"] })
    );
    expect(r).toEqual({ ok: true, violations: [] });
    expect(checkContractScope([], base())).toEqual({ ok: true, violations: [] });
  });

  test("diffguard-protected paths are rejected even when allowed and unlisted", () => {
    const r = checkContractScope(["frontend/next.config.ts"], base({ allowedPaths: ["frontend/**"] }));
    expect(r.ok).toBe(false);
    expect(r.violations[0]?.reason).toBe("protected path");
  });

  test("contract-protected paths are rejected", () => {
    const r = checkContractScope(
      ["frontend/src/auth/x.ts"],
      base({ allowedPaths: ["frontend/**"], protectedPaths: ["frontend/src/auth/**"] })
    );
    expect(r.violations[0]?.reason).toBe("protected path");
  });

  test("protected reason wins over outside/excluded for a protected path", () => {
    const r = checkContractScope(["Makefile"], base({ allowedPaths: ["frontend/**"] }));
    expect(r.violations[0]?.reason).toBe("protected path");
  });

  test("violations are reported per bad path in input order", () => {
    const r = checkContractScope(
      ["frontend/src/ok.ts", "backend/x.go", "frontend/src/auth/y.ts"],
      base({ allowedPaths: ["frontend/src/**"], exclusions: ["frontend/src/auth/**"] })
    );
    expect(r.ok).toBe(false);
    expect(r.violations).toEqual([
      { path: "backend/x.go", reason: "outside allowed_paths" },
      { path: "frontend/src/auth/y.ts", reason: "excluded" },
    ]);
  });

  test("accepts app-spec paths when allowed alongside frontend", () => {
    const c = base({ allowedPaths: ["frontend/**", "app-spec/app.json", "app-spec/**"] });
    const r = checkContractScope(
      ["frontend/app/page.tsx", "app-spec/app.json", "app-spec/seed/clients.json"],
      c
    );
    expect(r).toEqual({ ok: true, violations: [] });
  });

  test("rejects app-spec paths outside allowedPaths and backend/.git even if listed", () => {
    const onlyFrontend = checkContractScope(
      ["app-spec/app.json"],
      base({ allowedPaths: ["frontend/**"] })
    );
    expect(onlyFrontend.violations).toEqual([
      { path: "app-spec/app.json", reason: "outside allowed_paths" },
    ]);
    const overbroad = checkContractScope(
      ["backend/x.go", ".git/config", "app-spec/app.json"],
      base({ allowedPaths: ["**"] })
    );
    expect(overbroad.ok).toBe(false);
    expect(overbroad.violations).toEqual([
      { path: "backend/x.go", reason: "outside allowed_paths" },
      { path: ".git/config", reason: "outside allowed_paths" },
    ]);
  });

  test("app-spec protected by contract still wins with protected-path reason", () => {
    const r = checkContractScope(
      ["app-spec/app.json"],
      base({ allowedPaths: ["app-spec/**"], protectedPaths: ["app-spec/app.json"] })
    );
    expect(r.violations[0]?.reason).toBe("protected path");
  });
});
