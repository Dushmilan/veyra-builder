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

  test("previewInternalToken defaults deterministically and honors VEYRA_INTERNAL_TOKEN", () => {
    expect(previewInternalToken({})).toBe(DEFAULT_INTERNAL_TOKEN);
    expect(previewInternalToken({ VEYRA_INTERNAL_TOKEN: "custom-token" })).toBe("custom-token");
    expect(previewInternalToken({ VEYRA_INTERNAL_TOKEN: "  " })).toBe(DEFAULT_INTERNAL_TOKEN);
  });
});
