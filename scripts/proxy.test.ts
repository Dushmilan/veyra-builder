import { describe, expect, test, beforeAll, beforeEach, afterAll } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import {
  createServer as netServer,
  connect as netConnect,
  type AddressInfo,
  type Socket,
} from "node:net";
import { request as httpRequest } from "node:http";
import { closeDb, runMigrations } from "../lib/db";
import { recordVersion } from "../worker/validate";
import { publishVersion, stageCandidate, __resetPublishForTests, type PublishDeps } from "../worker/publish";
import { resetRouteCacheForTests, resetRoutesForTests } from "../worker/proxy";
import { startProxy } from "./proxy";

// Socket-level pin for the REAL proxy entry point (scripts/proxy.ts): the
// unit suites exercise routeForRequest/forwardRequest in-process, but the
// production capture path is this standalone server's raw pipeUpstream /
// upgrade tunnel, which bypasses forwardRequest entirely. These tests
// drive startProxy over real sockets with fake upstreams that record the
// exact request head they receive, asserting the candidate token (a)
// routes to the staged candidate and (b) never reaches any upstream.
//
// Isolated sqlite root (same pattern as worker/proxy-security.test.ts).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-scriptproxy-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-scriptproxy-${process.pid}`);

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

interface FakeUpstream {
  port: number;
  /** Raw request heads (request line + headers) exactly as received. */
  requests: string[];
  close: () => Promise<void>;
}

/**
 * Minimal raw-TCP upstream speaking just enough HTTP: records the request
 * head verbatim, answers 101 when the request is a websocket upgrade and
 * a plain 200 otherwise. One fake serves both the proxy's HTTP piping
 * (httpRequest) and its raw upgrade tunnel (netConnect).
 */
async function startFakeUpstream(): Promise<FakeUpstream> {
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server = netServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buf = "";
    let recorded = false;
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (recorded) return;
      const headEnd = buf.indexOf("\r\n\r\n");
      if (headEnd === -1) return;
      recorded = true;
      const head = buf.slice(0, headEnd + 4);
      requests.push(head);
      if (/^upgrade:\s*websocket/im.test(head)) {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
        );
      } else {
        socket.end(
          "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function depsFor(ports: { apiPort: number; webPort: number }): PublishDeps {
  return {
    buildRelease: async (_worktree, versionId) => join("releases", String(versionId)),
    findPorts: async () => ports,
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    // Fake worktrees are not git repos — report HEAD == recorded SHA, clean tree.
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
  };
}

let proxyServer: ReturnType<typeof startProxy>;
let proxyPort = 0;
let activeApi: FakeUpstream;
let activeWeb: FakeUpstream;
let candidateApi: FakeUpstream;
let candidateWeb: FakeUpstream;
let builderApp: FakeUpstream;
let candidateToken = "";
let savedBuilderAppPort: string | undefined;

function getViaProxy(
  path: string,
  headers: Record<string, string>
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: proxyPort, path, headers },
      (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c.toString();
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Send one raw HTTP upgrade request over a socket and resolve with the
 * response head bytes the proxy tunnels back. Destroys the client socket
 * once the head arrives (or after a bounded wait, so a broken proxy fails
 * the assertions instead of hanging the suite).
 */
function upgradeViaProxy(opts: {
  host: string;
  path: string;
  headerName: string;
  token: string;
}): Promise<string> {
  return new Promise((resolve) => {
    const socket = netConnect(proxyPort, "127.0.0.1");
    let received = "";
    const finish = () => {
      socket.destroy();
      resolve(received);
    };
    const timer = setTimeout(finish, 3000);
    socket.on("connect", () => {
      socket.write(
        [
          `GET ${opts.path} HTTP/1.1`,
          `Host: ${opts.host}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          `${opts.headerName}: ${opts.token}`,
          "",
          "",
        ].join("\r\n")
      );
    });
    socket.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (received.includes("\r\n\r\n")) {
        clearTimeout(timer);
        finish();
      }
    });
    socket.on("error", () => {
      clearTimeout(timer);
      resolve(received);
    });
  });
}

beforeAll(async () => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });

  activeApi = await startFakeUpstream();
  activeWeb = await startFakeUpstream();
  candidateApi = await startFakeUpstream();
  candidateWeb = await startFakeUpstream();
  builderApp = await startFakeUpstream();

  // The Builder-app fallback target is env-driven (builderAppPort());
  // point it at the fake builder upstream for this suite, restore after.
  savedBuilderAppPort = process.env.BUILDER_APP_PORT;
  process.env.BUILDER_APP_PORT = String(builderApp.port);

  proxyServer = startProxy(0);
  await new Promise<void>((resolve) => proxyServer.once("listening", resolve));
  proxyPort = (proxyServer.address() as AddressInfo).port;

  runMigrations();
  const oldId = recordVersion({
    slug: "acme",
    commitSha: SHA_A,
    result: { ok: true, checks: [], buildLog: "" },
  });
  await publishVersion(oldId, depsFor({ apiPort: activeApi.port, webPort: activeWeb.port }));
  const newId = recordVersion({
    slug: "acme",
    commitSha: SHA_B,
    result: { ok: true, checks: [], buildLog: "" },
  });
  const staged = await stageCandidate(
    newId,
    depsFor({ apiPort: candidateApi.port, webPort: candidateWeb.port })
  );
  candidateToken = staged.reviewToken;
});

beforeEach(() => {
  runMigrations();
  __resetPublishForTests();
  resetRoutesForTests();
  resetRouteCacheForTests();
  for (const fake of [activeApi, activeWeb, candidateApi, candidateWeb, builderApp]) {
    fake.requests.length = 0;
  }
});

afterAll(async () => {
  proxyServer.closeAllConnections?.();
  await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  await Promise.all([
    activeApi.close(),
    activeWeb.close(),
    candidateApi.close(),
    candidateWeb.close(),
    builderApp.close(),
  ]);
  if (savedBuilderAppPort === undefined) delete process.env.BUILDER_APP_PORT;
  else process.env.BUILDER_APP_PORT = savedBuilderAppPort;
  closeDb();
});

describe("real proxy entry point (scripts/proxy.ts)", () => {
  test("HTTP preview path: token routes to candidate and is stripped upstream", async () => {
    // Contrast first: without the token the same host/path serves ACTIVE.
    const plain = await getViaProxy("/pricing", { host: "org-acme.localhost" });
    expect(plain.status).toBe(200);
    expect(activeWeb.requests).toHaveLength(1);
    expect(candidateWeb.requests).toHaveLength(0);

    const res = await getViaProxy("/pricing", {
      host: "org-acme.localhost",
      "x-veyra-candidate": candidateToken,
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe("ok");
    // Routed to the candidate's web proc — and only there.
    expect(candidateWeb.requests).toHaveLength(1);
    expect(activeWeb.requests).toHaveLength(1);
    const raw = candidateWeb.requests[0];
    expect(raw).toMatch(/^GET \/pricing HTTP\/1\.1/im);
    expect(raw).toMatch(/^x-forwarded-host: org-acme\.localhost/im);
    // The token itself never reached the preview app.
    expect(raw).not.toMatch(/^x-veyra-candidate:/im);
    expect(raw).not.toContain(candidateToken);

    // /api/* with the token goes to the candidate's API proc instead.
    const api = await getViaProxy("/api/v1/readyz", {
      host: "org-acme.localhost",
      "x-veyra-candidate": candidateToken,
    });
    expect(api.status).toBe(200);
    expect(candidateApi.requests).toHaveLength(1);
    expect(activeApi.requests).toHaveLength(0);
    expect(candidateApi.requests[0]).not.toMatch(/^x-veyra-candidate:/im);
    expect(candidateApi.requests[0]).not.toContain(candidateToken);
  });

  test("Builder-app fallback path: token is stripped", async () => {
    const res = await getViaProxy("/", {
      host: "localhost",
      "x-veyra-candidate": candidateToken,
    });
    expect(res.status).toBe(200);
    expect(builderApp.requests).toHaveLength(1);
    const raw = builderApp.requests[0];
    expect(raw).not.toMatch(/^x-veyra-candidate:/im);
    expect(raw).not.toContain(candidateToken);
  });

  test("WebSocket upgrade path: token routes to candidate and is stripped", async () => {
    const received = await upgradeViaProxy({
      host: "org-acme.localhost",
      path: "/_next/webpack-hmr",
      headerName: "x-veyra-candidate",
      token: candidateToken,
    });
    // The fake candidate upstream answered 101 and the proxy tunneled it back.
    expect(received).toContain("101");
    // The upgrade reached the candidate's web proc…
    expect(candidateWeb.requests).toHaveLength(1);
    expect(activeWeb.requests).toHaveLength(0);
    const raw = candidateWeb.requests[0];
    expect(raw).toMatch(/^GET \/_next\/webpack-hmr HTTP\/1\.1/im);
    // …with the token filtered out of the raw tunneled request head.
    expect(raw).not.toMatch(/^x-veyra-candidate:/im);
    expect(raw).not.toContain(candidateToken);
  });

  test("mixed-case header name over a real socket still routes and is stripped", async () => {
    // What actually happens over the socket: the client sends the casing
    // as given below, but Node's HTTP parser lowercases inbound header
    // names into req.headers — so candidateTokenOf reads the lowercased
    // key, and pipeUpstream forwards (minus the deleted key) header names
    // in that lowercased form. Both assertions therefore hold regardless
    // of wire casing: routing proves the token was READ, absence in the
    // recorded raw head proves it was STRIPPED. The /im regexes keep the
    // strip assertion honest about either casing.
    const res = await getViaProxy("/pricing", {
      host: "org-acme.localhost",
      "X-VEYRA-CANDIDATE": candidateToken,
    });
    expect(res.status).toBe(200);
    expect(candidateWeb.requests).toHaveLength(1);
    expect(activeWeb.requests).toHaveLength(0);
    const raw = candidateWeb.requests[0];
    expect(raw).not.toMatch(/^x-veyra-candidate:/im);
    expect(raw).not.toContain(candidateToken);
  });
});
