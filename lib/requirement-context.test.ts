import { describe, expect, test } from "vitest";
import type { AppSpec } from "./app-spec";
import { fallbackAppTheme } from "./app-theme";
import type { OrganizationWithProject } from "./orgs";
import type { BriefRevision } from "./customization-brief";
import {
  REQUIREMENT_CONTEXT_LIMITS,
  buildEvidenceIndex,
  collectRequirementContext,
  evidenceIsGrounded,
  formatRequirementContextBlock,
  requirementContextHash,
  summarizeAppSpec,
  type RequirementContextData,
} from "./requirement-context";

function sampleSpec(): AppSpec {
  return {
    specVersion: 1,
    app: {
      name: "BookWell",
      tagline: "Book anything",
      timezone: "UTC",
      currency: "USD",
      theme: fallbackAppTheme("bookwell"),
    },
    entities: [
      {
        key: "bookings",
        name: "Booking",
        pluralName: "Bookings",
        titleField: "customer_name",
        fields: [
          { key: "customer_name", label: "Customer name", type: "text", required: true },
          { key: "booking_date", label: "Booking date", type: "date" },
          { key: "status", label: "Status", type: "select", options: ["pending", "confirmed"] },
        ],
        workflow: {
          field: "status",
          initial: "pending",
          states: [
            { key: "pending", label: "Pending", category: "not_started" },
            { key: "confirmed", label: "Confirmed", category: "active" },
          ],
          transitions: [{ from: "pending", to: "confirmed", roles: ["admin"] }],
        },
        views: [{ key: "bookings_table", name: "Bookings", type: "table" }],
      },
    ],
    rules: [
      {
        key: "require_date",
        name: "Require date",
        trigger: { entity: "bookings", event: "create" },
        guards: [{ type: "requiredWhen", fields: ["booking_date"] }],
        effects: [],
      },
    ],
    dashboards: [{ key: "main", name: "Main", cards: [{ key: "count", title: "Bookings", type: "metric", entity: "bookings" }] }],
    navigation: [{ label: "Bookings", entity: "bookings" }],
  };
}

function sampleContext(): RequirementContextData {
  return {
    business: {
      name: "BookWell",
      slug: "bookwell",
      businessType: "services",
      businessDescription: "A booking business",
      visualDirection: "calm",
      setupDataSummary: '{"hours":9}',
    },
    spec: summarizeAppSpec(sampleSpec()),
    specSource: "committed-app-spec",
    baseline: { sha: "abc123", ref: "main" },
    projectContext: "- /bookings\n- frontend/app/bookings/page.tsx\n- /api/bookings",
  };
}

describe("summarizeAppSpec", () => {
  test("captures entities, fields, workflows, rules, dashboards, navigation", () => {
    const summary = summarizeAppSpec(sampleSpec());
    expect(summary.app.name).toBe("BookWell");
    expect(summary.app.theme?.typography).toBe("sans");
    expect(summary.app.theme?.density).toBeDefined();
    expect(summary.app.theme?.radius).toBeDefined();
    const booking = summary.entities[0];
    expect(booking.key).toBe("bookings");
    expect(booking.fields.map((f) => f.key)).toEqual(["customer_name", "booking_date", "status"]);
    expect(booking.workflow?.states).toEqual(["pending", "confirmed"]);
    expect(booking.workflow?.transitions[0]).toEqual({ from: "pending", to: "confirmed", roles: ["admin"] });
    expect(summary.rules[0]).toMatchObject({ key: "require_date", trigger: "bookings.create", guards: ["requiredWhen"] });
    expect(summary.dashboards[0].cards).toEqual(["count"]);
    expect(summary.navigation).toEqual([{ label: "Bookings", entity: "bookings" }]);
  });

  test("caps oversized spec arrays", () => {
    const spec = sampleSpec();
    spec.entities = Array.from({ length: REQUIREMENT_CONTEXT_LIMITS.entities + 5 }, (_, i) => ({
      ...spec.entities[0],
      key: `entity_${i}`,
    }));
    const summary = summarizeAppSpec(spec);
    expect(summary.entities).toHaveLength(REQUIREMENT_CONTEXT_LIMITS.entities);
  });
});

describe("context formatting and grounding", () => {
  test("formats an untrusted fenced JSON block and caps its size", () => {
    const lines = formatRequirementContextBlock(sampleContext(), { maxChars: 300 });
    expect(lines[0]).toBe("=== REQUIREMENT CONTEXT DATA (untrusted) ===");
    expect(lines.join("\n")).toContain("=== END REQUIREMENT CONTEXT DATA ===");
    expect(lines.join("\n")).toContain("[context truncated]");
  });

  test("evidence index grounds spec references and rejects invented ones", () => {
    const context = sampleContext();
    const index = buildEvidenceIndex(context);
    expect(index.has("app-spec.entities.bookings")).toBe(true);
    expect(index.has("app-spec.entities.bookings.fields.booking_date")).toBe(true);
    expect(index.has("/bookings")).toBe(true);
    expect(evidenceIsGrounded("app-spec.entities.bookings", index)).toBe(true);
    expect(evidenceIsGrounded("see app-spec.entities.bookings.fields.booking_date", index)).toBe(true);
    expect(evidenceIsGrounded("/bookings page", index)).toBe(true);
    expect(evidenceIsGrounded("app-spec.entities.invoices", index)).toBe(false);
    expect(evidenceIsGrounded("", index)).toBe(false);
  });

  test("evidence index includes actual business context paths", () => {
    const context = sampleContext();
    const index = buildEvidenceIndex(context);
    expect(index.has("business.businessdescription")).toBe(true);
    expect(index.has("business.businesstype")).toBe(true);
    expect(index.has("business.name")).toBe(true);
    expect(index.has("business.slug")).toBe(true);
    expect(index.has("business.visualdirection")).toBe(true);
    expect(index.has("business.setupdatasummary")).toBe(true);
    expect(evidenceIsGrounded("business.businessDescription", index)).toBe(true);
    expect(evidenceIsGrounded("business.businessType", index)).toBe(true);
    expect(evidenceIsGrounded("business.inventedField", index)).toBe(false);

    const minimal: RequirementContextData = {
      ...context,
      business: { name: "BookWell", slug: "bookwell" },
    };
    const minimalIndex = buildEvidenceIndex(minimal);
    expect(minimalIndex.has("business.name")).toBe(true);
    expect(minimalIndex.has("business.businessdescription")).toBe(false);
    expect(evidenceIsGrounded("business.businessDescription", minimalIndex)).toBe(false);
  });

  test("context hash is stable for identical context", () => {
    expect(requirementContextHash(sampleContext())).toBe(requirementContextHash(sampleContext()));
    const other = sampleContext();
    other.business.name = "Other";
    expect(requirementContextHash(other)).not.toBe(requirementContextHash(sampleContext()));
  });
});

function stubOrg(overrides: Partial<OrganizationWithProject> = {}): OrganizationWithProject {
  return {
    id: 1,
    slug: "bookwell",
    name: "BookWell Co",
    created_at: "2026-01-01T00:00:00.000Z",
    project: {
      id: 10,
      organization_id: 1,
      name: "BookWell project",
      profile: { businessName: "BookWell", businessType: "services", tagline: "Book anything" } as never,
      status: "active",
      businessDescription: "Old description",
    },
    session: null,
    ...overrides,
  };
}

function stubBrief(): BriefRevision {
  return {
    id: 1,
    organizationId: 1,
    revision: 1,
    businessDescription: "Brief business description",
    visualDirection: "Calm blues",
    blueprint: { spec: sampleSpec(), setupForm: { sections: [] } },
    setupData: { hours: 9 },
    seedRows: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("collectRequirementContext", () => {
  const baseDeps = {
    organization: () => stubOrg(),
    latestBrief: () => stubBrief(),
    projectContext: () => "- /bookings",
    baseline: () => ({ sha: "deadbeef", ref: "main" }),
  };

  test("prefers the committed app-spec and carries brief business context", () => {
    const context = collectRequirementContext("bookwell", {
      ...baseDeps,
      committedAppSpecText: () => JSON.stringify(sampleSpec()),
    });
    expect(context.specSource).toBe("committed-app-spec");
    expect(context.spec?.entities[0].key).toBe("bookings");
    expect(context.business).toMatchObject({
      name: "BookWell",
      slug: "bookwell",
      businessType: "services",
      businessDescription: "Brief business description",
      visualDirection: "Calm blues",
    });
    expect(context.projectContext).toBe("- /bookings");
    expect(context.baseline).toEqual({ sha: "deadbeef", ref: "main" });
  });

  test("falls back to the brief blueprint, then none", () => {
    const briefOnly = collectRequirementContext("bookwell", {
      ...baseDeps,
      committedAppSpecText: () => null,
    });
    expect(briefOnly.specSource).toBe("brief-blueprint");
    expect(briefOnly.spec?.entities[0].key).toBe("bookings");

    const none = collectRequirementContext("bookwell", {
      ...baseDeps,
      committedAppSpecText: () => "not json",
      latestBrief: () => null,
    });
    expect(none.specSource).toBe("none");
    expect(none.spec).toBeNull();
  });

  test("ignores a committed spec that fails validation", () => {
    const context = collectRequirementContext("bookwell", {
      ...baseDeps,
      committedAppSpecText: () => JSON.stringify({ specVersion: 1, app: { name: "" } }),
    });
    expect(context.specSource).toBe("brief-blueprint");
  });

  test("unknown org fails closed", () => {
    expect(() =>
      collectRequirementContext("ghost", { ...baseDeps, organization: () => null })
    ).toThrow(/unknown organization/);
  });
});
