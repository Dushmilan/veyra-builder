import { afterEach, describe, expect, test } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  applyAppSpecToCandidate,
  appSeedId,
  INTERNAL_TOKEN_HEADER,
  previewInternalToken,
  DEFAULT_INTERNAL_TOKEN,
} from "./app-apply";
import { seedUuid } from "./seed";

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop() as Server;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: unknown;
}

async function startApplyServer(
  handler: (req: CapturedRequest, res: ServerResponse) => void
): Promise<{ baseUrl: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body: unknown = null;
      if (raw.trim().length > 0) body = JSON.parse(raw);
      const captured: CapturedRequest = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      };
      requests.push(captured);
      handler(captured, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

const SAMPLE_SPEC = {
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

const SEED_ROWS = [
  { entity: "clients", key: "acme", data: { name: "Acme" } },
  { entity: "clients", key: "globex", data: { name: "Globex" } },
];

function okResult(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      specVersion: 1,
      specHash: "a".repeat(64),
      specChanged: true,
      seedCreated: 2,
      seedUpdated: 0,
      seedSkipped: 0,
      ...overrides,
    },
  };
}

describe("applyAppSpecToCandidate", () => {
  test("POSTs the canonical payload with deterministic seed ids to the apply endpoint", async () => {
    const { baseUrl, requests } = await startApplyServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(okResult()));
    });
    const result = await applyAppSpecToCandidate({
      apiBaseUrl: `${baseUrl}/`,
      internalToken: "secret-token",
      organizationId: "org-uuid-1",
      spec: SAMPLE_SPEC,
      seedRows: SEED_ROWS,
      mode: "apply",
      slug: "acme",
    });

    expect(result).toEqual({
      specVersion: 1,
      specHash: "a".repeat(64),
      specChanged: true,
      seedCreated: 2,
      seedUpdated: 0,
      seedSkipped: 0,
    });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/api/v1/internal/app/apply");
    expect(req.headers[INTERNAL_TOKEN_HEADER.toLowerCase()]).toBe("secret-token");
    expect(req.headers["content-type"]).toMatch(/application\/json/);
    expect(req.body).toEqual({
      organizationId: "org-uuid-1",
      spec: SAMPLE_SPEC,
      seed: SEED_ROWS.map((row) => ({
        entity: row.entity,
        id: seedUuid("acme", "app-seed", row.entity, row.key),
        data: row.data,
      })),
      mode: "apply",
    });
    expect(
      (req.body as { seed: { id: string }[] }).seed.map((s) => s.id)
    ).toEqual([
      appSeedId("acme", "clients", "acme"),
      appSeedId("acme", "clients", "globex"),
    ]);
  });

  test("is idempotent: repeated sync calls send identical deterministic ids and mode", async () => {
    const stored = new Set<string>();
    const { baseUrl, requests } = await startApplyServer((_req, res) => {
      const body = _req.body as { seed: { id: string }[] };
      let created = 0;
      let skipped = 0;
      for (const row of body.seed) {
        if (stored.has(row.id)) skipped += 1;
        else {
          stored.add(row.id);
          created += 1;
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          okResult({
            specChanged: created > 0,
            seedCreated: created,
            seedUpdated: 0,
            seedSkipped: skipped,
          })
        )
      );
    });
    const input = {
      apiBaseUrl: baseUrl,
      internalToken: "tok",
      organizationId: "org-uuid-1",
      spec: SAMPLE_SPEC,
      seedRows: SEED_ROWS,
      mode: "sync" as const,
      slug: "acme",
    };
    const a = await applyAppSpecToCandidate(input);
    const b = await applyAppSpecToCandidate(input);
    expect(a).toMatchObject({ specChanged: true, seedCreated: 2, seedSkipped: 0 });
    expect(b).toMatchObject({ specChanged: false, seedCreated: 0, seedSkipped: 2 });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body).toEqual(requests[1]!.body);
    expect((requests[0]!.body as { mode: string }).mode).toBe("sync");
  });

  test("uses organizationId as deterministic fallback when no slug is supplied", async () => {
    const { baseUrl, requests } = await startApplyServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(okResult()));
    });
    await applyAppSpecToCandidate({
      apiBaseUrl: baseUrl,
      internalToken: "tok",
      organizationId: "org-uuid-fallback",
      spec: SAMPLE_SPEC,
      seedRows: [SEED_ROWS[0]!],
      mode: "apply",
    });
    const body = requests[0]!.body as { seed: { id: string }[] };
    expect(body.seed[0]!.id).toBe(seedUuid("org-uuid-fallback", "app-seed", "clients", "acme"));
  });

  test("throws a clear error with the canonical error envelope on non-2xx", async () => {
    const { baseUrl } = await startApplyServer((_req, res) => {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            code: "invalid_spec",
            message: "app spec failed validation",
            details: { path: "entities.0.key" },
          },
        })
      );
    });
    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: baseUrl,
        internalToken: "tok",
        organizationId: "org-1",
        spec: SAMPLE_SPEC,
        seedRows: [],
        mode: "apply",
        slug: "acme",
      })
    ).rejects.toThrow(/HTTP 422.*invalid_spec.*app spec failed validation.*entities\.0\.key/);
  });

  test("throws on 5xx plain-text response and network failures (fail closed)", async () => {
    const { baseUrl } = await startApplyServer((_req, res) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("database unavailable");
    });
    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: baseUrl,
        internalToken: "tok",
        organizationId: "org-1",
        spec: SAMPLE_SPEC,
        seedRows: [],
        mode: "apply",
      })
    ).rejects.toThrow(/HTTP 500.*database unavailable/);

    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: "http://127.0.0.1:1",
        internalToken: "tok",
        organizationId: "org-1",
        spec: SAMPLE_SPEC,
        seedRows: [],
        mode: "apply",
      })
    ).rejects.toThrow(/apply app spec request failed/);
  });

  test("fails closed on malformed 200 responses and invalid local inputs", async () => {
    const { baseUrl } = await startApplyServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: baseUrl,
        internalToken: "tok",
        organizationId: "org-1",
        spec: SAMPLE_SPEC,
        seedRows: [],
        mode: "apply",
      })
    ).rejects.toThrow(/malformed apply response/);

    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: "",
        internalToken: "tok",
        organizationId: "org-1",
        spec: SAMPLE_SPEC,
        seedRows: [],
        mode: "apply",
      })
    ).rejects.toThrow(/apiBaseUrl/);
    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: baseUrl,
        internalToken: "  ",
        organizationId: "org-1",
        spec: SAMPLE_SPEC,
        seedRows: [],
        mode: "apply",
      })
    ).rejects.toThrow(/internalToken/);
    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: baseUrl,
        internalToken: "tok",
        organizationId: "org-1",
        spec: SAMPLE_SPEC,
        seedRows: [],
        mode: "merge" as never,
      })
    ).rejects.toThrow(/invalid mode/);
  });

  test("resolves relation seed names to deterministic target ids (single, multiple, and UUID passthrough)", async () => {
    const relationSpec = {
      specVersion: 1,
      app: { name: "Clinic", tagline: "Care", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "customers",
          name: "Customer",
          pluralName: "Customers",
          titleField: "name",
          fields: [{ key: "name", label: "Name", type: "text" }],
          views: [],
        },
        {
          key: "pets",
          name: "Pet",
          pluralName: "Pets",
          titleField: "name",
          fields: [
            { key: "name", label: "Name", type: "text" },
            {
              key: "customer",
              label: "Customer",
              type: "relation",
              relation: { entity: "customers" },
            },
            {
              key: "pinned_vet",
              label: "Pinned vet",
              type: "relation",
              relation: { entity: "staff" },
            },
          ],
          views: [],
        },
        {
          key: "staff",
          name: "Staff",
          pluralName: "Staff",
          titleField: "name",
          fields: [{ key: "name", label: "Name", type: "text" }],
          views: [],
        },
        {
          key: "appointments",
          name: "Appointment",
          pluralName: "Appointments",
          titleField: "reason",
          fields: [
            { key: "reason", label: "Reason", type: "text" },
            { key: "pet", label: "Pet", type: "relation", relation: { entity: "pets" } },
            { key: "doctor", label: "Doctor", type: "relation", relation: { entity: "staff" } },
            {
              key: "care_team",
              label: "Care team",
              type: "relation",
              relation: { entity: "staff", multiple: true },
            },
          ],
          views: [],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Appointments", entity: "appointments" }],
    };
    const existingUuid = "11111111-1111-4111-8111-111111111111";
    const { baseUrl, requests } = await startApplyServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(okResult({ seedCreated: 5 })));
    });
    await applyAppSpecToCandidate({
      apiBaseUrl: baseUrl,
      internalToken: "tok",
      organizationId: "org-1",
      spec: relationSpec,
      seedRows: [
        { entity: "customers", key: "c1", data: { name: "Alice Rivera" } },
        {
          entity: "pets",
          key: "p1",
          data: { name: "Bella", customer: "Alice Rivera", pinned_vet: existingUuid },
        },
        { entity: "staff", key: "s1", data: { name: "Dr. Maya Chen" } },
        { entity: "staff", key: "s2", data: { name: "Sam Lee" } },
        {
          entity: "appointments",
          key: "a1",
          data: {
            reason: "Wellness Exam",
            pet: "bella",
            doctor: "Dr. Maya Chen",
            care_team: ["Dr. Maya Chen", "Sam Lee"],
          },
        },
      ],
      mode: "apply",
      slug: "pawclinic",
    });
    const body = requests[0]!.body as {
      seed: { entity: string; key?: string; id: string; data: Record<string, unknown> }[];
    };
    const byEntity = (entity: string) => body.seed.filter((row) => row.entity === entity);
    const customerId = appSeedId("pawclinic", "customers", "c1");
    const petId = appSeedId("pawclinic", "pets", "p1");
    const doctorId = appSeedId("pawclinic", "staff", "s1");
    const techId = appSeedId("pawclinic", "staff", "s2");
    expect(byEntity("pets")[0]!.data).toEqual({
      name: "Bella",
      customer: customerId,
      pinned_vet: existingUuid,
    });
    expect(byEntity("appointments")[0]!.data).toEqual({
      reason: "Wellness Exam",
      pet: petId,
      doctor: doctorId,
      care_team: [doctorId, techId],
    });
    expect(byEntity("pets")[0]!.id).toBe(petId);
  });

  test("fails closed on unknown or ambiguous relation seed names before posting", async () => {
    const relationSpec = {
      specVersion: 1,
      app: { name: "Clinic", tagline: "Care", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "staff",
          name: "Staff",
          pluralName: "Staff",
          titleField: "name",
          fields: [{ key: "name", label: "Name", type: "text" }],
          views: [],
        },
        {
          key: "appointments",
          name: "Appointment",
          pluralName: "Appointments",
          titleField: "reason",
          fields: [
            { key: "reason", label: "Reason", type: "text" },
            { key: "doctor", label: "Doctor", type: "relation", relation: { entity: "staff" } },
          ],
          views: [],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Appointments", entity: "appointments" }],
    };
    const { baseUrl, requests } = await startApplyServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(okResult()));
    });
    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: baseUrl,
        internalToken: "tok",
        organizationId: "org-1",
        spec: relationSpec,
        seedRows: [
          { entity: "staff", key: "s1", data: { name: "Dr. Maya Chen" } },
          { entity: "appointments", key: "a1", data: { reason: "Exam", doctor: "Dr. Nobody" } },
        ],
        mode: "apply",
        slug: "pawclinic",
      })
    ).rejects.toThrow(/references unknown staff "Dr\. Nobody"/);
    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: baseUrl,
        internalToken: "tok",
        organizationId: "org-1",
        spec: relationSpec,
        seedRows: [
          { entity: "staff", key: "s1", data: { name: "Dr. Maya Chen" } },
          { entity: "staff", key: "s2", data: { name: "Dr. Maya Chen" } },
          { entity: "appointments", key: "a1", data: { reason: "Exam", doctor: "Dr. Maya Chen" } },
        ],
        mode: "apply",
        slug: "pawclinic",
      })
    ).rejects.toThrow(/has ambiguous staff "Dr\. Maya Chen"/);
    expect(requests).toHaveLength(0);
  });

  test("evaluates create rules on seed rows before posting (Amoxicillin reorder_needed=true)", async () => {
    const inventorySpec = {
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
            { key: "category", label: "Category", type: "select", options: ["Vaccine", "Medication"] },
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
          conditions: {
            field: "quantity_on_hand",
            op: "lte",
            otherField: "reorder_threshold",
          },
          effects: [{ type: "setField", field: "reorder_needed", value: true }],
        },
      ],
      dashboards: [],
      navigation: [{ label: "Inventory", entity: "inventory_items" }],
    };
    const { baseUrl, requests } = await startApplyServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(okResult({ seedCreated: 2 })));
    });
    await applyAppSpecToCandidate({
      apiBaseUrl: baseUrl,
      internalToken: "tok",
      organizationId: "org-1",
      spec: inventorySpec,
      seedRows: [
        {
          entity: "inventory_items",
          key: "rabies",
          data: {
            name: "Rabies Vaccine",
            category: "Vaccine",
            quantity_on_hand: 12,
            reorder_threshold: 5,
          },
        },
        {
          entity: "inventory_items",
          key: "amoxicillin",
          data: {
            name: "Amoxicillin 250mg",
            category: "Medication",
            quantity_on_hand: 3,
            reorder_threshold: 5,
          },
        },
      ],
      mode: "apply",
      slug: "pawclinic",
    });
    const body = requests[0]!.body as {
      seed: { entity: string; id: string; data: Record<string, unknown> }[];
    };
    expect(body.seed).toHaveLength(2);
    expect(body.seed[0]!.data).toEqual({
      name: "Rabies Vaccine",
      category: "Vaccine",
      quantity_on_hand: 12,
      reorder_threshold: 5,
    });
    expect(body.seed[1]!.data).toEqual({
      name: "Amoxicillin 250mg",
      category: "Medication",
      quantity_on_hand: 3,
      reorder_threshold: 5,
      reorder_needed: true,
    });
  });

  test("fails closed with actionable diagnostics before posting when seed rows violate rules", async () => {
    const rejectingSpec = {
      ...SAMPLE_SPEC,
      rules: [
        {
          key: "reject_blank_client",
          trigger: { entity: "clients", event: "create" },
          guards: [
            {
              type: "requiredWhen",
              fields: ["name"],
              when: { field: "name", op: "is_not_empty" },
            },
          ],
          effects: [{ type: "reject", message: "no clients allowed" }],
        },
      ],
    };
    const { baseUrl, requests } = await startApplyServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(okResult()));
    });
    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: baseUrl,
        internalToken: "tok",
        organizationId: "org-1",
        spec: rejectingSpec,
        seedRows: SEED_ROWS,
        mode: "apply",
        slug: "acme",
      })
    ).rejects.toThrow(/seed validation failed.*rule reject_blank_client rejected: no clients allowed/);
    expect(requests).toHaveLength(0);

    await expect(
      applyAppSpecToCandidate({
        apiBaseUrl: baseUrl,
        internalToken: "tok",
        organizationId: "org-1",
        spec: SAMPLE_SPEC,
        seedRows: [{ entity: "clients", key: "bad", data: { name: "Bad", unknown_field: 1 } }],
        mode: "apply",
        slug: "acme",
      })
    ).rejects.toThrow(/seed validation failed.*unknown field/);
    expect(requests).toHaveLength(0);
  });

  test("previewInternalToken defaults deterministically and honors VEYRA_INTERNAL_TOKEN", () => {
    expect(previewInternalToken({})).toBe(DEFAULT_INTERNAL_TOKEN);
    expect(previewInternalToken({ VEYRA_INTERNAL_TOKEN: "custom-token" })).toBe("custom-token");
    expect(previewInternalToken({ VEYRA_INTERNAL_TOKEN: "  " })).toBe(DEFAULT_INTERNAL_TOKEN);
  });
});
