import { describe, expect, test } from "vitest";
import {
  buildRuntimeDiagnostics,
  DEFAULT_RUNTIME_DIAGNOSTICS_MAX_CHARS,
  formatRuntimeDiagnosticsBlock,
  MAX_DIAGNOSTIC_DERIVED_FIELDS,
  MAX_DIAGNOSTIC_FIELDS_PER_ENTITY,
  MAX_DIAGNOSTIC_RECENT_APPLIES,
  MAX_DIAGNOSTIC_RECENT_RELEASES,
  MAX_DIAGNOSTIC_RECENT_VERSIONS,
  MAX_DIAGNOSTIC_RULES,
  MAX_DIAGNOSTIC_SEED_KEYS_PER_ENTITY,
  redactRuntimeDiagnosticsText,
  renderRuntimeDiagnostics,
  type RuntimeDiagnosticsInput,
  type RuntimeDiagnosticsState,
} from "./runtime-diagnostics";
import type { AppSpec } from "./app-spec";
import { seedUuid } from "./seed";

function stockSpec(overrides: Partial<AppSpec> = {}): AppSpec {
  return {
    specVersion: 1,
    app: {
      name: "Pharmacy stock",
      tagline: "Keep shelves stocked",
      timezone: "UTC",
      currency: "USD",
    },
    entities: [
      {
        key: "stock_items",
        name: "Stock item",
        pluralName: "Stock items",
        titleField: "name",
        fields: [
          { key: "name", label: "Name", type: "text", required: true },
          { key: "quantity", label: "Quantity", type: "number", required: true },
          { key: "reorder_level", label: "Reorder level", type: "number", default: 5 },
          { key: "reorder_needed", label: "Reorder needed", type: "boolean", default: false },
          {
            key: "status",
            label: "Status",
            type: "select",
            options: ["in_stock", "low_stock"],
            default: "in_stock",
          },
        ],
        workflow: {
          initial: "in_stock",
          states: [
            { key: "in_stock", label: "In stock", category: "active" },
            { key: "low_stock", label: "Low stock", category: "active" },
          ],
          transitions: [{ from: "in_stock", to: "low_stock" }],
        },
        views: [
          {
            key: "stock_table",
            name: "Stock table",
            type: "table",
            columns: ["name", "quantity", "reorder_needed"],
          },
        ],
      },
    ],
    rules: [
      {
        key: "flag_reorder_on_create",
        trigger: { entity: "stock_items", event: "create" },
        effects: [{ type: "setField", field: "reorder_needed", value: true }],
      },
    ],
    dashboards: [],
    navigation: [{ label: "Stock", entity: "stock_items" }],
    ...overrides,
  };
}

function sampleState(): RuntimeDiagnosticsState {
  return {
    recentApply: [
      {
        iterationId: 4,
        attempt: 0,
        stage: "stage",
        versionId: 3,
        specVersion: 1,
        specHash: "a".repeat(64),
        specChanged: true,
        seedCreated: 2,
        seedUpdated: 1,
        seedSkipped: 0,
      },
    ],
    recentDeploy: {
      activeVersion: {
        versionId: 2,
        commitSha: "b".repeat(40),
        state: "active",
        isActive: true,
        apiPort: 4810,
        webPort: 5810,
      },
      recentVersions: [
        {
          versionId: 2,
          commitSha: "b".repeat(40),
          state: "active",
          isActive: true,
          apiPort: 4810,
          webPort: 5810,
        },
        {
          versionId: 3,
          commitSha: "c".repeat(40),
          state: "candidate",
          isActive: false,
          apiPort: 4811,
          webPort: 5811,
        },
      ],
      recentReleases: [
        {
          releaseId: 9,
          versionId: 2,
          status: "active",
          apiPort: 4210,
          webPort: 5210,
          frozenCommitSha: "b".repeat(40),
        },
      ],
    },
    ports: {
      allocated: { apiPort: 4810, webPort: 5810 },
      candidate: { versionId: 3, apiPort: 4811, webPort: 5811 },
      active: { versionId: 2, apiPort: 4810, webPort: 5810 },
    },
  };
}

function baseInput(overrides: Partial<RuntimeDiagnosticsInput> = {}): RuntimeDiagnosticsInput {
  return {
    slug: "stock-org",
    kind: "iteration",
    iterationId: 5,
    attempt: 1,
    spec: stockSpec(),
    specSource: "committed-app-spec",
    seedRows: [
      {
        entity: "stock_items",
        key: "amoxicillin-250",
        data: { name: "Amoxicillin 250mg", quantity: 3, status: "low_stock" },
      },
      {
        entity: "stock_items",
        key: "ibuprofen-200",
        data: {
          name: "Ibuprofen 200mg",
          quantity: 20,
          status: "in_stock",
          reorder_needed: false,
        },
      },
    ],
    state: sampleState(),
    ...overrides,
  };
}

describe("buildRuntimeDiagnostics", () => {
  test("summarizes applied spec, seed state, derived fields, capabilities/ports, and recent runtime state", () => {
    const diag = buildRuntimeDiagnostics(baseInput());
    const orgId = seedUuid("stock-org", "org");

    expect(diag.schemaVersion).toBe(1);
    expect(diag.scope).toEqual({
      slug: "stock-org",
      kind: "iteration",
      iterationId: 5,
      attempt: 1,
      organizationId: orgId,
    });
    expect(diag.appliedSpec.source).toBe("committed-app-spec");
    expect(diag.appliedSpec.specVersion).toBe(1);
    expect(diag.appliedSpec.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(diag.appliedSpec.app?.name).toBe("Pharmacy stock");
    expect(diag.appliedSpec.entities).toHaveLength(1);
    expect(diag.appliedSpec.entities[0]!.fields).toEqual([
      "name:text*",
      "quantity:number*",
      "reorder_level:number",
      "reorder_needed:boolean",
      "status:select{in_stock|low_stock}",
    ]);
    expect(diag.appliedSpec.entities[0]!.workflow).toEqual({
      field: "status",
      initial: "in_stock",
      states: ["in_stock", "low_stock"],
      transitions: 1,
    });
    expect(diag.appliedSpec.entities[0]!.views).toEqual(["stock_table:table"]);
    expect(diag.appliedSpec.rules).toEqual([
      {
        key: "flag_reorder_on_create",
        entity: "stock_items",
        event: "create",
        guards: [],
        effects: ["setField:reorder_needed"],
      },
    ]);
    expect(diag.appliedSpec.navigation).toEqual([{ label: "Stock", entity: "stock_items" }]);

    // Derived/rule-written fields expose seed coverage without DB queries.
    expect(diag.derivedFields).toEqual([
      {
        entity: "stock_items",
        field: "reorder_needed",
        inSpec: true,
        writtenByRules: [
          { rule: "flag_reorder_on_create", event: "create", effect: "setField" },
        ],
        seed: {
          rowCount: 2,
          present: 1,
          missing: 1,
          status: "missing",
          samples: [
            { key: "amoxicillin-250", present: false, value: null },
            { key: "ibuprofen-200", present: true, value: false },
          ],
        },
      },
    ]);

    expect(diag.seedSummary).toEqual({
      totalRows: 2,
      entities: [
        {
          entity: "stock_items",
          count: 2,
          keys: ["amoxicillin-250", "ibuprofen-200"],
        },
      ],
    });

    expect(diag.capabilities.runtime).toContain("internal-app-apply");
    expect(diag.capabilities.runtime).toContain("preview-seed-upsert-idempotent");
    expect(diag.capabilities.spec).toEqual([
      "app-spec-v1",
      "entities:1",
      "fields:5",
      "relations:0",
      "workflows:1",
      "rules:1",
      "views:table",
      "dashboards:0",
      "navigation:1",
    ]);

    expect(diag.ports).toEqual({
      allocated: { apiPort: 4810, webPort: 5810 },
      candidate: { versionId: 3, apiPort: 4811, webPort: 5811 },
      active: { versionId: 2, apiPort: 4810, webPort: 5810 },
    });
    expect(diag.endpoints).toEqual({
      previewUrl: "http://org-stock-org.localhost",
      previewHost: "org-stock-org.localhost",
      databaseName: "bop_org_stock_org",
      envPrefix: "org-stock-org",
      readyz: "/api/v1/readyz",
      apply: "/api/v1/internal/app/apply",
      candidateApiBaseUrl: "http://127.0.0.1:4811",
      activeApiBaseUrl: "http://127.0.0.1:4810",
    });

    expect(diag.recentApply).toEqual([
      {
        iterationId: 4,
        attempt: 0,
        stage: "stage",
        versionId: 3,
        specVersion: 1,
        specHash: "a".repeat(64),
        specChanged: true,
        seedCreated: 2,
        seedUpdated: 1,
        seedSkipped: 0,
      },
    ]);
    expect(diag.recentDeploy.activeVersion?.versionId).toBe(2);
    expect(diag.recentDeploy.recentVersions.map((v) => v.versionId)).toEqual([3, 2]);
    expect(diag.recentDeploy.recentReleases[0]).toMatchObject({
      releaseId: 9,
      versionId: 2,
      status: "active",
      apiPort: 4210,
      webPort: 5210,
    });

    // Targeted inspection paths (files + preview pages + API), no broad sweep.
    const paths = diag.inspectionPaths.map((p) => p.path);
    expect(paths).toContain("app-spec/app.json");
    expect(paths).toContain("app-spec/seed.json");
    expect(paths).toContain(`/orgs/${orgId}/app`);
    expect(paths).toContain(`/orgs/${orgId}/app/stock_items`);
    expect(paths).toContain("/api/v1/readyz");
    expect(paths).toContain("/api/v1/internal/app/apply");

    // No credential-bearing fields are ever emitted.
    const serialized = JSON.stringify(diag);
    expect(serialized).not.toMatch(/internalToken|DATABASE_URL|REDIS_URL|passwordHash|reviewToken/i);
  });

  test("is deterministic for equal inputs", () => {
    const first = buildRuntimeDiagnostics(baseInput());
    const second = buildRuntimeDiagnostics(baseInput());
    expect(second).toEqual(first);
    expect(renderRuntimeDiagnostics(second)).toBe(renderRuntimeDiagnostics(first));
  });

  test("bounds spec/seed/recent-state collections", () => {
    const fields = Array.from({ length: 40 }, (_, i) => ({
      key: `field_${i}`,
      label: `Field ${i}`,
      type: "boolean" as const,
      default: false,
    }));
    const entities = Array.from({ length: 24 }, (_, i) => ({
      key: `entity_${i}`,
      name: `Entity ${i}`,
      pluralName: `Entities ${i}`,
      titleField: "field_0",
      fields,
      views: [],
    }));
    const rules = Array.from({ length: 100 }, (_, i) => ({
      key: `rule_${i}`,
      trigger: { entity: "entity_0", event: "create" as const },
      effects: [
        {
          type: "setField" as const,
          field: `field_${i % 40}`,
          value: true,
        },
      ],
    }));
    const spec: AppSpec = {
      specVersion: 1,
      app: { name: "Large", tagline: "Large fixture spec", timezone: "UTC", currency: "USD" },
      entities,
      rules,
      dashboards: [],
      navigation: [{ label: "Entity 0", entity: "entity_0" }],
    };
    const seedRows = Array.from({ length: 16 }, (_, i) => ({
      entity: i % 2 === 0 ? "entity_0" : "entity_1",
      key: `row_${i}`,
      data: { field_0: true },
    }));
    const recentApply = Array.from({ length: 10 }, (_, i) => ({
      iterationId: i + 1,
      attempt: 0,
      stage: "stage",
      versionId: i + 1,
      specVersion: 1,
      specHash: `${i}`.repeat(64),
      specChanged: true,
      seedCreated: 1,
      seedUpdated: 0,
      seedSkipped: 0,
    }));
    const recentVersions = Array.from({ length: 10 }, (_, i) => ({
      versionId: i + 1,
      commitSha: `${i}`.repeat(40),
      state: "active",
      isActive: i === 9,
      apiPort: 4900 + i,
      webPort: 5900 + i,
    }));
    const recentReleases = Array.from({ length: 10 }, (_, i) => ({
      releaseId: i + 1,
      versionId: i + 1,
      status: "active",
      apiPort: 4200 + i,
      webPort: 5200 + i,
      frozenCommitSha: `${i}`.repeat(40),
    }));
    const diag = buildRuntimeDiagnostics({
      slug: "big-org",
      kind: "iteration",
      spec,
      specSource: "brief-blueprint",
      seedRows,
      state: {
        recentApply,
        recentDeploy: {
          activeVersion: recentVersions[9],
          recentVersions,
          recentReleases,
        },
        ports: { allocated: { apiPort: 1, webPort: 1 } },
      },
    });

    expect(diag.appliedSpec.entities).toHaveLength(24);
    expect(diag.appliedSpec.entities[0]!.fields).toHaveLength(MAX_DIAGNOSTIC_FIELDS_PER_ENTITY);
    expect(diag.appliedSpec.rules).toHaveLength(MAX_DIAGNOSTIC_RULES);
    expect(diag.derivedFields).toHaveLength(MAX_DIAGNOSTIC_DERIVED_FIELDS);
    expect(diag.seedSummary.entities[0]!.keys).toHaveLength(MAX_DIAGNOSTIC_SEED_KEYS_PER_ENTITY);
    expect(diag.recentApply).toHaveLength(MAX_DIAGNOSTIC_RECENT_APPLIES);
    expect(diag.recentApply[0]!.iterationId).toBe(10);
    expect(diag.recentDeploy.recentVersions).toHaveLength(MAX_DIAGNOSTIC_RECENT_VERSIONS);
    expect(diag.recentDeploy.recentVersions[0]!.versionId).toBe(10);
    expect(diag.recentDeploy.recentReleases).toHaveLength(MAX_DIAGNOSTIC_RECENT_RELEASES);
    expect(diag.recentDeploy.recentReleases[0]!.releaseId).toBe(10);
    expect(diag.inspectionPaths.length).toBeLessThanOrEqual(16);

    const defaultRendered = renderRuntimeDiagnostics(diag);
    expect(defaultRendered.length).toBeLessThanOrEqual(DEFAULT_RUNTIME_DIAGNOSTICS_MAX_CHARS);
    const capped = renderRuntimeDiagnostics(diag, { maxChars: 600 });
    expect(capped.length).toBeLessThanOrEqual(600);
    expect(capped).toContain("[diagnostics truncated]");
    const tiny = renderRuntimeDiagnostics(diag, { maxChars: 40 });
    expect(tiny.length).toBeLessThanOrEqual(40);
    const block = formatRuntimeDiagnosticsBlock(diag, { maxChars: 1400 });
    expect(block).toContain("=== APPLIED RUNTIME DIAGNOSTICS (read-only snapshot) ===");
    expect(block).toContain("=== END APPLIED RUNTIME DIAGNOSTICS ===");
    expect(block).toContain("app-spec/app.json");
  });

  test("redacts secrets from spec, seed samples, and runtime state in diagnostics and prompt blocks", () => {
    const secrets = [
      "supersecret_app_value",
      "dbpassword123",
      "sk-abcdefghijklmnop",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "Bearer abcdefghijklmnop123456",
      "PEM_SECRET_BODY",
      "local-dev-internal-token",
      "raw-seed-api-key",
    ];
    const spec = stockSpec({
      app: {
        name: "Secret SECRET=super_secret_app_value",
        tagline: "postgres://admin:dbpassword123@db.example/app",
        timezone: "UTC",
        currency: "USD",
      },
      entities: [
        {
          ...stockSpec().entities[0]!,
          name: "Bearer abcdefghijklmnop123456",
          fields: [
            ...stockSpec().entities[0]!.fields,
            {
              key: "note",
              label: "Note",
              type: "select",
              options: ["ok", "sk-abcdefghijklmnop"],
            },
          ],
        },
      ],
      navigation: [{ label: "token=raw-seed-api-key", entity: "stock_items" }],
    });
    const diag = buildRuntimeDiagnostics(
      baseInput({
        spec,
        seedRows: [
          {
            entity: "stock_items",
            key: "API_KEY=raw-seed-api-key",
            data: {
              name: "Amoxicillin",
              reorder_needed: "Bearer abcdefghijklmnop123456",
              secret_blob:
                "-----BEGIN PRIVATE KEY-----\nPEM_SECRET_BODY\n-----END PRIVATE KEY-----",
              token: "local-dev-internal-token",
            },
          },
        ],
        state: {
          ...sampleState(),
          recentApply: [
            {
              iterationId: 1,
              attempt: 0,
              stage: "stage",
              versionId: 1,
              specVersion: 1,
              specHash: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
              specChanged: true,
              seedCreated: 1,
              seedUpdated: 0,
              seedSkipped: 0,
            },
          ],
          recentDeploy: {
            activeVersion: {
              versionId: 1,
              commitSha: "postgres://admin:dbpassword123@db.example/app",
              state: "active",
              isActive: true,
              apiPort: 4910,
              webPort: 5910,
            },
            recentVersions: [],
            recentReleases: [],
          },
        },
      })
    );

    const rendered = renderRuntimeDiagnostics(diag);
    const block = formatRuntimeDiagnosticsBlock(diag);
    const serialized = JSON.stringify(diag);
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
      expect(rendered).not.toContain(secret);
      expect(block).not.toContain(secret);
    }
    for (const text of [serialized, rendered, block]) {
      expect(text).toMatch(/\[REDACTED/);
    }
    expect(redactRuntimeDiagnosticsText("password=hunter2 token: abc123")).not.toContain(
      "hunter2"
    );
    expect(redactRuntimeDiagnosticsText("redis://:secret@localhost:6379")).toBe(
      "[REDACTED_URL]"
    );
  });

  test("handles missing spec and empty state safely", () => {
    const diag = buildRuntimeDiagnostics({
      slug: "empty-org",
      kind: "generate",
      spec: null,
      seedRows: [],
    });
    expect(diag.appliedSpec.source).toBe("none");
    expect(diag.appliedSpec.hash).toBeNull();
    expect(diag.appliedSpec.entities).toEqual([]);
    expect(diag.derivedFields).toEqual([]);
    expect(diag.seedSummary).toEqual({ totalRows: 0, entities: [] });
    expect(diag.recentApply).toEqual([]);
    expect(diag.recentDeploy.activeVersion).toBeNull();
    expect(diag.ports.candidate).toEqual({ versionId: null, apiPort: null, webPort: null });
    expect(diag.endpoints.previewUrl).toBe("http://org-empty-org.localhost");
  });
});
