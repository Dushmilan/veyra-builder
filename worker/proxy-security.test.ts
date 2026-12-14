import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { recordVersion } from "./validate";
import { publishVersion, stageCandidate, __resetPublishForTests, type PublishDeps } from "./publish";
import {
  forwardRequest,
  isPortAllowedForOrg,
  resetRouteCacheForTests,
  resetRoutesForTests,
  route,
  routeForRequest,
  updateRoute,
} from "./proxy";

// Isolated sqlite root so this suite never touches the developer
// checkout's data/ dir (same pattern as the publish suite).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-proxysec-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-proxysec-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
  __resetPublishForTests();
  resetRoutesForTests();
  resetRouteCacheForTests();
});

const SHA_A = "a".repeat(40);

function seedVersion(slug: string, sha: string): number {
  return recordVersion({
    slug,
    commitSha: sha,
    result: { ok: true, checks: [], buildLog: "" },
  });
}

function okDeps(overrides: Partial<PublishDeps> = {}): PublishDeps {
  let nextPort = 5310;
  return {
    buildRelease: async (_worktree, _versionId) => join("releases", String(_versionId)),
    findPorts: async () => {
      nextPort += 2;
      return { apiPort: nextPort, webPort: nextPort + 1000 };
    },
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    // I-1: fake worktrees are not git repos — report HEAD == recorded SHA, clean tree.
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
    ...overrides,
  };
}

describe("forwardRequest header hygiene", () => {
  test("strips client-controlled forwarding headers, keeps auth + cookies", async () => {
    let seen: Record<string, string> = {};
    const res = await forwardRequest("http://127.0.0.1:9/x", {
      headers: {
        authorization: "Bearer secret",
        cookie: "session=abc",
        "x-forwarded-host": "evil.example.com",
        "x-forwarded-proto": "https",
        "x-forwarded-for": "1.2.3.4",
        forwarded: "for=1.2.3.4;host=evil.example.com",
        "x-veyra-candidate": "deadbeefdeadbeefdeadbeefdeadbeef",
      },
    }, {
      fetchFn: (async (url: string, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        h.forEach((v, k) => {
          seen[k] = v;
        });
        return new Response("ok");
      }) as typeof fetch,
    });
    expect(await res.text()).toBe("ok");
    expect(seen["authorization"]).toBe("Bearer secret");
    expect(seen["cookie"]).toBe("session=abc");
    expect(seen["x-forwarded-host"]).toBeUndefined();
    expect(seen["x-forwarded-proto"]).toBeUndefined();
    expect(seen["x-forwarded-for"]).toBeUndefined();
    expect(seen["forwarded"]).toBeUndefined();
    // The review token authenticates only the proxy's routing decision —
    // it must never reach the preview app.
    expect(seen["x-veyra-candidate"]).toBeUndefined();
  });

  test("token header stripped before forwarding", async () => {
    let seen: Record<string, string> = {};
    const res = await forwardRequest(
      "http://127.0.0.1:9/x",
      { headers: { "x-veyra-candidate": "abc123", authorization: "Bearer s" } },
      {
        fetchFn: (async (_url: string, init?: RequestInit) => {
          const h = new Headers(init?.headers);
          h.forEach((v, k) => {
            seen[k] = v;
          });
          return new Response("ok");
        }) as typeof fetch,
      }
    );
    expect(await res.text()).toBe("ok");
    expect(seen["x-veyra-candidate"]).toBeUndefined();
    expect(seen["authorization"]).toBe("Bearer s");
  });
});

describe("candidate token routing", () => {
  test("token path never serves the TTL-cached active route", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps({ findPorts: async () => ({ apiPort: 5311, webPort: 5312 }) }));
    // Drop the in-memory route so route() resolves (and caches) via the DB
    // fallback — the exact state a standalone proxy process lives in.
    resetRoutesForTests();
    expect(route("org-acme.localhost")?.version).toBe(v1);
    const v2 = seedVersion("acme", "b".repeat(40));
    const staged = await stageCandidate(
      v2,
      okDeps({ findPorts: async () => ({ apiPort: 5321, webPort: 5322 }) })
    );
    // The token path queries the candidate row directly — a fresh cache
    // entry for the active version must not shadow it.
    const candidate = routeForRequest("org-acme.localhost", staged.reviewToken);
    expect(candidate?.version).toBe(v2);
    expect(candidate?.apiPort).toBe(5321);
    // Plain routing still serves the cached active version untouched.
    expect(route("org-acme.localhost")?.version).toBe(v1);
    // A wrong token falls back to that same active version (never null,
    // never another org's ports).
    expect(routeForRequest("org-acme.localhost", "deadbeef")?.version).toBe(v1);
  });
});

describe("SSRF port guard", () => {
  test("allows only the org's own allocated/persisted ports", async () => {
    // One shared deps so the two orgs hold distinct ports (each okDeps()
    // closure restarts its counter — separate instances would collide).
    const shared = okDeps();
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, shared);
    const target = route("org-acme.localhost");
    expect(target).not.toBeNull();
    expect(isPortAllowedForOrg("acme", target!.apiPort)).toBe(true);
    expect(isPortAllowedForOrg("acme", target!.webPort)).toBe(true);
    // Arbitrary ports — including internal infra — are rejected.
    expect(isPortAllowedForOrg("acme", 5432)).toBe(false);
    expect(isPortAllowedForOrg("acme", 22)).toBe(false);
    expect(isPortAllowedForOrg("acme", 80)).toBe(false);
    expect(isPortAllowedForOrg("acme", 0)).toBe(false);
    expect(isPortAllowedForOrg("acme", -1)).toBe(false);
    expect(isPortAllowedForOrg("acme", 99999)).toBe(false);
    // Another org's ports are not valid for this org.
    const other = seedVersion("globex", SHA_A);
    await publishVersion(other, shared);
    const globex = route("org-globex.localhost");
    expect(globex).not.toBeNull();
    expect(isPortAllowedForOrg("acme", globex!.apiPort)).toBe(false);
  });

  test("unknown org allows nothing", () => {
    expect(isPortAllowedForOrg("nope", 8200)).toBe(false);
  });
});

describe("route cache", () => {
  test("updateRoute invalidates the DB cache so flips are immediate", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    expect(route("org-acme.localhost")?.version).toBe(v1);

    // Simulate a second process flipping the active version in SQLite
    // without touching this process's in-memory map.
    const db = getDb();
    const env = db
      .prepare(
        `SELECT e.id AS id FROM preview_environments e
         JOIN organizations o ON o.id = e.organization_id
         WHERE o.slug = 'acme' AND e.kind = 'preview'`
      )
      .get() as { id: number };
    const SHA_B = "b".repeat(40);
    const v2 = recordVersion({ slug: "acme", commitSha: SHA_B, result: { ok: true, checks: [], buildLog: "" } });
    db.prepare("UPDATE preview_versions SET is_active = 0 WHERE environment_id = ?").run(env.id);
    // The stubbed publish path never calls allocatePorts, so there is no
    // org_ports row in this suite — carry the known-good ports forward on
    // the version row itself (publishVersion persists them the same way).
    const ports = db
      .prepare("SELECT api_port AS apiPort, web_port AS webPort FROM preview_versions WHERE id = ?")
      .get(v1) as { apiPort: number; webPort: number };
    db.prepare("UPDATE preview_versions SET is_active = 1, api_port = ?, web_port = ? WHERE id = ?").run(
      ports.apiPort,
      ports.webPort,
      v2
    );

    // The cached entry still points at v1 until updateRoute (the publish
    // flip path) invalidates it.
    updateRoute({ host: "org-acme.localhost", orgSlug: "acme", version: v2, apiPort: ports.apiPort, webPort: ports.webPort });
    expect(route("org-acme.localhost")?.version).toBe(v2);
  });
});
