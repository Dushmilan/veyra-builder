import { describe, expect, test, beforeAll, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, lstatSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { lockfileHash, sharedDepsDirFor } from "../lib/deps";
import { appDatabaseUrl, dbNameFor } from "../lib/provision";
import { checkMigrations, recordVersion } from "./validate";
import {
  buildEnvExtra,
  buildHomeDir,
  buildRelease,
  candidateReady,
  discardCandidate,
  previewEnvFor,
  promoteCandidate,
  publishVersion,
  stageCandidate,
  stageWebRelease,
  __resetPublishForTests,
  type PublishDeps,
} from "./publish";
import {
  forwardedHost,
  forwardRequest,
  isFeedbackRequest,
  proxyHeadersFor,
  recordFeedback,
  resetRoutesForTests,
  resolveProxy,
  route,
  routeForRequest,
  targetForRoute,
} from "./proxy";
import { worktreePathFor } from "../lib/git";

// Isolated sqlite root so the task-6 suite never touches the developer
// checkout's data/ dir (same pattern as tasks 3-5).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-task6-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-task6-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
  __resetPublishForTests();
  resetRoutesForTests();
});

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function seedVersion(slug: string, sha: string): number {
  return recordVersion({
    slug,
    commitSha: sha,
    result: { ok: true, checks: [], buildLog: "" },
  });
}

function okDeps(overrides: Partial<PublishDeps> = {}): PublishDeps {
  let nextPort = 4310;
  return {
    buildRelease: async (_worktree, _versionId) => join("releases", String(_versionId)),
    findPorts: async () => {
      nextPort += 2;
      return { apiPort: nextPort, webPort: nextPort + 1000 };
    },
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    // I-1: fake worktrees are not git repos; report HEAD == recorded SHA
    // and a clean tree unless a test overrides readWorktreeState.
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
    ...overrides,
  };
}

function activeVersionId(envId: number): number | null {
  const row = getDb()
    .prepare("SELECT id FROM preview_versions WHERE environment_id = ? AND is_active = 1")
    .get(envId) as { id: number } | undefined;
  return row?.id ?? null;
}

function envIdFor(slug: string): number {
  const row = getDb()
    .prepare(
      `SELECT e.id AS id FROM preview_environments e
       JOIN organizations o ON o.id = e.organization_id
       WHERE o.slug = ? AND e.kind = 'preview'`
    )
    .get(slug) as { id: number };
  return row.id;
}

describe("atomic publish", () => {
  test("failed publish keeps previous version serving", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    const broken = seedVersion("acme", SHA_B);
    await expect(
      publishVersion(
        broken,
        okDeps({
          buildRelease: async () => {
            throw new Error("next build failed");
          },
        })
      )
    ).rejects.toThrow();
    expect(route("org-acme.localhost")?.version).toBe(v1);
  });

  test("successful publish flips the active version atomically", async () => {
    const v1 = seedVersion("acme", SHA_A);
    const v2 = seedVersion("acme", SHA_B);
    await publishVersion(v1, okDeps());
    expect(activeVersionId(envIdFor("acme"))).toBe(v1);
    await publishVersion(v2, okDeps());
    const envId = envIdFor("acme");
    expect(activeVersionId(envId)).toBe(v2);
    expect(route("org-acme.localhost")?.version).toBe(v2);
    const actives = getDb()
      .prepare("SELECT COUNT(*) AS n FROM preview_versions WHERE environment_id = ? AND is_active = 1")
      .get(envId) as { n: number };
    expect(actives.n).toBe(1);
  });

  test("readiness failure never flips the route and stops the new procs", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    let stopped = 0;
    const v2 = seedVersion("acme", SHA_B);
    await expect(
      publishVersion(
        v2,
        okDeps({
          spawnPreview: async () => ({
            stop: async () => {
              stopped += 1;
            },
          }),
          waitReady: async () => {
            throw new Error("readyz timed out");
          },
        })
      )
    ).rejects.toThrow(/readyz/);
    expect(route("org-acme.localhost")?.version).toBe(v1);
    // Both the new api + web procs are torn down after the failed flip.
    expect(stopped).toBe(2);
  });

  test("concurrent publishes on one env serialize without orphaning procs", async () => {
    const v1 = seedVersion("acme", SHA_A);
    const v2 = seedVersion("acme", SHA_B);
    let releaseV1!: () => void;
    const v1Gate = new Promise<void>((resolve) => {
      releaseV1 = resolve;
    });
    const events: string[] = [];
    let v1Stops = 0;
    let v2Stops = 0;
    const p1 = publishVersion(
      v1,
      okDeps({
        buildRelease: async (_worktree, versionId) => {
          events.push(`build-${versionId}`);
          return `rel-${versionId}`;
        },
        spawnPreview: async () => ({
          stop: async () => {
            v1Stops += 1;
          },
        }),
        waitReady: async () => {
          events.push("ready-v1");
          await v1Gate;
        },
      })
    );
    // Wait until v1 is parked in readyz, then start the overlapping publish.
    await vi.waitFor(() => expect(events).toContain("ready-v1"));
    const p2 = publishVersion(
      v2,
      okDeps({
        buildRelease: async (_worktree, versionId) => {
          events.push(`build-${versionId}`);
          return `rel-${versionId}`;
        },
        spawnPreview: async () => ({
          stop: async () => {
            v2Stops += 1;
          },
        }),
        waitReady: async () => {
          events.push("ready-v2");
        },
      })
    );
    // v2 must wait for v1's publish to finish: nothing built yet.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).not.toContain(`build-${v2}`);
    releaseV1();
    await Promise.all([p1, p2]);
    expect(route("org-acme.localhost")?.version).toBe(v2);
    // Previous version's procs reaped post-flip; live version's untouched.
    expect(v1Stops).toBe(2);
    expect(v2Stops).toBe(0);
  });

  test("db fallback resolves persisted per-version ports after a restart", async () => {
    const v1 = seedVersion("acme", SHA_A);
    const res = await publishVersion(
      v1,
      okDeps({ findPorts: async () => ({ apiPort: 4511, webPort: 4521 }) })
    );
    expect(res.apiPort).toBe(4511);
    // Simulate a Builder restart: the in-memory route table is empty.
    resetRoutesForTests();
    const target = route("org-acme.localhost");
    expect(target?.version).toBe(v1);
    expect(target?.apiPort).toBe(4511);
    expect(target?.webPort).toBe(4521);
    const row = getDb()
      .prepare("SELECT api_port, web_port FROM preview_versions WHERE id = ?")
      .get(v1) as { api_port: number; web_port: number };
    expect(row.api_port).toBe(4511);
    expect(row.web_port).toBe(4521);
  });
});

describe("candidate staging (stage/promote split)", () => {
  function versionRow(id: number) {
    return getDb()
      .prepare("SELECT state, review_token, is_active, api_port, web_port FROM preview_versions WHERE id = ?")
      .get(id) as {
      state: string;
      review_token: string | null;
      is_active: number;
      api_port: number | null;
      web_port: number | null;
    };
  }

  test("staging never flips active; token routes only to the candidate", async () => {
    const oldId = seedVersion("acme", SHA_A);
    await publishVersion(oldId, okDeps({ findPorts: async () => ({ apiPort: 4601, webPort: 4602 }) }));
    const newId = seedVersion("acme", SHA_B);
    const staged = await stageCandidate(
      newId,
      okDeps({ findPorts: async () => ({ apiPort: 4611, webPort: 4612 }) })
    );
    expect(staged.versionId).toBe(newId);
    expect(staged.reviewToken).toMatch(/^[0-9a-f]{32}$/);
    expect(staged.apiPort).toBe(4611);
    expect(staged.webPort).toBe(4612);
    // The customer host without the token still serves the reviewed active.
    expect(route("org-acme.localhost")?.version).toBe(oldId);
    const candidate = routeForRequest("org-acme.localhost", staged.reviewToken);
    expect(candidate?.version).toBe(newId);
    expect(candidate?.apiPort).toBe(4611);
    expect(candidate?.webPort).toBe(4612);
    const row = versionRow(newId);
    expect(row.state).toBe("candidate");
    expect(row.review_token).toBe(staged.reviewToken);
    expect(row.is_active).toBe(0);
    expect(row.api_port).toBe(4611);
    expect(row.web_port).toBe(4612);
  });

  test("wrong and cross-org tokens fall back to the host's active version", async () => {
    const oldId = seedVersion("acme", SHA_A);
    await publishVersion(oldId, okDeps({ findPorts: async () => ({ apiPort: 4621, webPort: 4622 }) }));
    // Org B stages its own candidate; its token must never route org A's host
    // (controller ruling: mismatch ⇒ host's active version, never B's ports).
    const otherId = seedVersion("globex", SHA_A);
    const otherStaged = await stageCandidate(
      otherId,
      okDeps({ findPorts: async () => ({ apiPort: 4631, webPort: 4632 }) })
    );
    expect(routeForRequest("org-acme.localhost", "deadbeef")?.version).toBe(oldId);
    const cross = routeForRequest("org-acme.localhost", otherStaged.reviewToken);
    expect(cross?.version).toBe(oldId);
    expect(cross?.apiPort).toBe(4621);
    expect(cross?.webPort).toBe(4622);
    // Absent token ⇒ normal route.
    expect(routeForRequest("org-acme.localhost")?.version).toBe(oldId);
    expect(routeForRequest("org-acme.localhost", undefined)?.version).toBe(oldId);
    // Org B's own host with its token DOES reach its candidate.
    expect(routeForRequest("org-globex.localhost", otherStaged.reviewToken)?.version).toBe(otherId);
  });

  test("promote flips active, clears token, stops previous procs", async () => {
    const oldId = seedVersion("acme", SHA_A);
    let oldStops = 0;
    await publishVersion(
      oldId,
      okDeps({
        findPorts: async () => ({ apiPort: 4641, webPort: 4642 }),
        spawnPreview: async () => ({
          stop: async () => {
            oldStops += 1;
          },
        }),
      })
    );
    const newId = seedVersion("acme", SHA_B);
    const staged = await stageCandidate(
      newId,
      okDeps({ findPorts: async () => ({ apiPort: 4651, webPort: 4652 }) })
    );
    await promoteCandidate(newId);
    expect(route("org-acme.localhost")?.version).toBe(newId);
    const row = versionRow(newId);
    expect(row.state).toBe("active");
    expect(row.is_active).toBe(1);
    expect(row.review_token).toBeNull();
    const prev = versionRow(oldId);
    expect(prev.is_active).toBe(0);
    expect(prev.state).toBe("superseded");
    expect(oldStops).toBe(2);
    // The cleared token no longer special-routes; it falls back to active.
    expect(routeForRequest("org-acme.localhost", staged.reviewToken)?.version).toBe(newId);
  });

  test("failed promote keeps previous active", async () => {
    const oldId = seedVersion("acme", SHA_A);
    await publishVersion(oldId, okDeps({ findPorts: async () => ({ apiPort: 4661, webPort: 4662 }) }));
    const brokenId = seedVersion("acme", SHA_B);
    await stageCandidate(
      brokenId,
      okDeps({ findPorts: async () => ({ apiPort: 4671, webPort: 4672 }) })
    );
    // Tamper: the staged candidate loses its bound ports → promote refuses.
    getDb().prepare("UPDATE preview_versions SET api_port = NULL WHERE id = ?").run(brokenId);
    await expect(promoteCandidate(brokenId)).rejects.toThrow(/candidate/i);
    expect(route("org-acme.localhost")?.version).toBe(oldId);
    // A never-staged version cannot promote either.
    const freshId = seedVersion("acme", SHA_A);
    await expect(promoteCandidate(freshId)).rejects.toThrow(/candidate/i);
    expect(route("org-acme.localhost")?.version).toBe(oldId);
  });

  test("candidateReady probes both persisted preview ports and fails closed", async () => {
    const id = seedVersion("ready-candidate", SHA_A);
    await stageCandidate(id, okDeps({ findPorts: async () => ({ apiPort: 4695, webPort: 4696 }) }));
    const urls: string[] = [];
    await expect(candidateReady(id, async (url) => {
      urls.push(url);
    })).resolves.toBe(true);
    expect(urls).toEqual([
      "http://127.0.0.1:4695/api/v1/readyz",
      "http://127.0.0.1:4696/api/v1/readyz",
    ]);
    await expect(candidateReady(id, async () => {
      throw new Error("connection refused");
    })).resolves.toBe(false);
  });

  test("discard stops candidate procs, clears token, keeps active", async () => {
    const oldId = seedVersion("acme", SHA_A);
    await publishVersion(oldId, okDeps({ findPorts: async () => ({ apiPort: 4681, webPort: 4682 }) }));
    const newId = seedVersion("acme", SHA_B);
    let candidateStops = 0;
    const staged = await stageCandidate(
      newId,
      okDeps({
        findPorts: async () => ({ apiPort: 4691, webPort: 4692 }),
        spawnPreview: async () => ({
          stop: async () => {
            candidateStops += 1;
          },
        }),
      })
    );
    await discardCandidate(newId);
    expect(candidateStops).toBe(2);
    const row = versionRow(newId);
    expect(row.state).toBe("discarded");
    expect(row.review_token).toBeNull();
    expect(row.is_active).toBe(0);
    expect(route("org-acme.localhost")?.version).toBe(oldId);
    expect(routeForRequest("org-acme.localhost", staged.reviewToken)?.version).toBe(oldId);
    await expect(promoteCandidate(newId)).rejects.toThrow(/candidate/i);
    expect(route("org-acme.localhost")?.version).toBe(oldId);
  });

  test("restaging one version stops the prior candidate pair exactly once", async () => {
    const id = seedVersion("restage-candidate", SHA_A);
    const stops = [0, 0];
    let pair = 0;
    const deps = okDeps({
      spawnPreview: async () => {
        const current = pair;
        return {
          stop: async () => {
            stops[current] += 1;
          },
        };
      },
    });
    await stageCandidate(id, deps);
    pair = 1;
    await stageCandidate(id, deps);
    expect(stops).toEqual([2, 0]);
  });

  test("discarding an already-discarded candidate is a no-op", async () => {
    const id = seedVersion("discard-idempotent", SHA_A);
    let stops = 0;
    await stageCandidate(id, okDeps({
      spawnPreview: async () => ({ stop: async () => { stops += 1; } }),
    }));
    await discardCandidate(id);
    expect(stops).toBe(2);
    await expect(discardCandidate(id)).resolves.toBeUndefined();
    expect(stops).toBe(2);
    expect(versionRow(id).state).toBe("discarded");
  });

  test("discard refuses active and superseded rows without stopping their procs", async () => {
    const active = seedVersion("discard-guards", SHA_A);
    let activeStops = 0;
    await publishVersion(active, okDeps({
      spawnPreview: async () => ({ stop: async () => { activeStops += 1; } }),
    }));
    await expect(discardCandidate(active)).rejects.toThrow(/active|candidate/i);
    expect(versionRow(active).state).toBe("active");
    expect(versionRow(active).is_active).toBe(1);
    expect(activeStops).toBe(0);

    const next = seedVersion("discard-guards", SHA_B);
    await publishVersion(next, okDeps());
    expect(versionRow(active).state).toBe("superseded");
    await expect(discardCandidate(active)).rejects.toThrow(/superseded|candidate/i);
    expect(versionRow(active).state).toBe("superseded");
    expect(versionRow(next).state).toBe("active");
  });

  test("candidate token never influences feedback stamping", async () => {
    const oldId = seedVersion("acme", SHA_A);
    await publishVersion(oldId, okDeps({ findPorts: async () => ({ apiPort: 4701, webPort: 4702 }) }));
    const newId = seedVersion("acme", SHA_B);
    const staged = await stageCandidate(
      newId,
      okDeps({ findPorts: async () => ({ apiPort: 4711, webPort: 4712 }) })
    );
    // Feedback interception resolves the ACTIVE version even with a token.
    const resolution = resolveProxy(
      "org-acme.localhost:4000",
      "POST",
      "/__veyra/feedback",
      staged.reviewToken
    );
    expect(resolution.intercepted).toBe("feedback");
    expect(resolution.target?.version).toBe(oldId);
    const id = recordFeedback({
      host: "org-acme.localhost:4000",
      page: "/",
      message: "stamped against active",
    });
    const row = getDb()
      .prepare("SELECT preview_version_id FROM feedback_items WHERE id = ?")
      .get(id) as { preview_version_id: number };
    expect(row.preview_version_id).toBe(oldId);
    // Non-feedback with the token resolves to the candidate's ports.
    const page = resolveProxy("org-acme.localhost:4000", "GET", "/pricing", staged.reviewToken);
    expect(page.target?.version).toBe(newId);
    expect(page.upstreamUrl).toBe(`http://127.0.0.1:${staged.webPort}/pricing`);
  });
});

describe("live worktree assertion (I-1)", () => {
  test("refuses before build when HEAD has moved past the recorded SHA", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    let built = 0;
    const v2 = seedVersion("acme", SHA_B);
    await expect(
      publishVersion(
        v2,
        okDeps({
          readWorktreeState: () => ({ head: SHA_A, porcelain: "" }),
          buildRelease: async () => {
            built += 1;
            return "x";
          },
        })
      )
    ).rejects.toThrow(/does not match|moved|refusing/i);
    // Fail-closed BEFORE any build work; previous version still serving.
    expect(built).toBe(0);
    expect(route("org-acme.localhost")?.version).toBe(v1);
  });

  test("refuses before build when the worktree is dirty", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    let built = 0;
    const v2 = seedVersion("acme", SHA_B);
    await expect(
      publishVersion(
        v2,
        okDeps({
          readWorktreeState: (_wt, ctx) => ({ head: ctx.commitSha, porcelain: " M frontend/src/x.tsx" }),
          buildRelease: async () => {
            built += 1;
            return "x";
          },
        })
      )
    ).rejects.toThrow(/dirty/i);
    expect(built).toBe(0);
    expect(route("org-acme.localhost")?.version).toBe(v1);
  });

  test("refuses before flip when HEAD moves during the build, tearing procs down", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    const v2 = seedVersion("acme", SHA_B);
    let reads = 0;
    let stopped = 0;
    await expect(
      publishVersion(
        v2,
        okDeps({
          readWorktreeState: (_wt, ctx) => {
            reads += 1;
            // Pre-build: matches. Pre-flip re-assert: HEAD moved mid-build.
            return reads === 1
              ? { head: ctx.commitSha, porcelain: "" }
              : { head: SHA_A, porcelain: "" };
          },
          spawnPreview: async () => ({
            stop: async () => {
              stopped += 1;
            },
          }),
        })
      )
    ).rejects.toThrow(/moved|does not match|refusing/i);
    // No flip, both new procs torn down, previous version still serving.
    expect(route("org-acme.localhost")?.version).toBe(v1);
    expect(stopped).toBe(2);
  });
});

describe("destructive-override publish gate", () => {
  const SHA_C = "c".repeat(40);
  const SHA_D = "d".repeat(40);

  function seedOverrideVersion(slug: string, sha: string, reason: string): number {
    const check = checkMigrations([
      {
        path: "backend/migrations/0009_rebuild.sql",
        sql: `-- veyra-allow-destructive: ${reason}\nDROP TABLE legacy;\n`,
      },
    ]);
    expect(check.ok).toBe(true);
    return recordVersion({
      slug,
      commitSha: sha,
      result: { ok: true, checks: [check], buildLog: check.output },
    });
  }

  test("override-blocks-autopublish: override version refused without opt-in", async () => {
    const v = seedOverrideVersion("ovr-block", SHA_C, "tenant split rebuild");
    let built = 0;
    await expect(
      publishVersion(
        v,
        okDeps({
          buildRelease: async () => {
            built += 1;
            return "x";
          },
        })
      )
    ).rejects.toThrow(/tenant split rebuild/);
    await expect(
      publishVersion(v, okDeps())
    ).rejects.toThrow(/human must review/);
    // Refusal happens before any build work.
    expect(built).toBe(0);
  });

  test("override-publishes-with-opt-in: explicit flag publishes", async () => {
    const v = seedOverrideVersion("ovr-optin", SHA_D, "tenant split rebuild");
    const res = await publishVersion(v, okDeps({ allowDestructiveOverride: true }));
    expect(res.apiPort).toBeGreaterThan(0);
    expect(route("org-ovr-optin.localhost")?.version).toBe(v);
  });

  test("plain versions publish without the opt-in", async () => {
    const v = seedVersion("ovr-plain", SHA_C);
    const res = await publishVersion(v, okDeps());
    expect(res.apiPort).toBeGreaterThan(0);
  });
});

describe("proxy routing", () => {
  test("route resolves with and without an explicit port", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    expect(route("org-acme.localhost")?.version).toBe(v1);
    expect(route("org-acme.localhost:4000")?.version).toBe(v1);
    expect(route("unknown.localhost")).toBeNull();
  });

  test("X-Forwarded-Host preserves host:port (SameOriginWithTrust compares host+port)", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    const headers = proxyHeadersFor("org-acme.localhost:4000");
    expect(headers["X-Forwarded-Host"]).toBe("org-acme.localhost:4000");
    expect(headers["X-Forwarded-Proto"]).toBe("http");
    // Bare host (no port) passes through unchanged — never invent a port.
    expect(forwardedHost("org-acme.localhost")).toBe("org-acme.localhost");
  });

  test("api paths target the api port, everything else the web port", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    const target = route("org-acme.localhost:4000");
    expect(target).not.toBeNull();
    expect(targetForRoute(target!, "/api/v1/readyz").port).toBe(target!.apiPort);
    expect(targetForRoute(target!, "/").port).toBe(target!.webPort);
    expect(targetForRoute(target!, "/_next/static/x.js").port).toBe(target!.webPort);
  });

  test("feedback posts are intercepted, never proxied to the preview", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    expect(isFeedbackRequest("/__veyra/feedback", "POST")).toBe(true);
    expect(isFeedbackRequest("/__veyra/feedback", "GET")).toBe(false);
    expect(isFeedbackRequest("/api/v1/readyz", "POST")).toBe(false);
    const id = recordFeedback({
      host: "org-acme.localhost:4000",
      page: "/pricing",
      message: "headline too small",
    });
    expect(typeof id).toBe("number");
    const row = getDb()
      .prepare("SELECT organization_id, preview_version_id, page, message FROM feedback_items WHERE id = ?")
      .get(id) as {
      organization_id: number;
      preview_version_id: number;
      page: string;
      message: string;
    };
    expect(row.preview_version_id).toBe(v1);
    expect(row.page).toBe("/pricing");
    expect(row.message).toBe("headline too small");
  });

  test("resolveProxy never assigns an upstream URL to feedback posts", async () => {
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, okDeps());
    const intercepted = resolveProxy("org-acme.localhost:4000", "POST", "/__veyra/feedback");
    expect(intercepted.intercepted).toBe("feedback");
    expect(intercepted.upstreamUrl).toBeUndefined();
    const api = resolveProxy("org-acme.localhost:4000", "GET", "/api/v1/readyz");
    expect(api.intercepted).toBeNull();
    expect(api.upstreamUrl).toBe(`http://127.0.0.1:${api.target!.apiPort}/api/v1/readyz`);
    expect(api.upstreamHeaders["X-Forwarded-Host"]).toBe("org-acme.localhost:4000");
    const page = resolveProxy("org-acme.localhost:4000", "GET", "/pricing");
    expect(page.upstreamUrl).toBe(`http://127.0.0.1:${page.target!.webPort}/pricing`);
  });

describe("preview env hygiene", () => {
  test("owner secrets in Builder env never reach preview procs or builds", async () => {
    const secrets: Record<string, string> = {
      BUILDER_PGPASSWORD: "owner-pg-secret",
      BUILDER_PGUSER: "owner-user",
      DATABASE_URL: "postgres://owner:secret@localhost:5440/owner",
      AWS_SECRET_ACCESS_KEY: "aws-owner-secret",
      MINIO_SECRET_KEY: "minio-owner-secret",
    };
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(secrets)) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    try {
      const env = previewEnvFor("acme", 4312, 5312);
      expect(env.DATABASE_URL).toBe(appDatabaseUrl(dbNameFor("acme")));
      expect(env.BUILDER_PGPASSWORD).toBeUndefined();
      expect(env.BUILDER_PGUSER).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.MINIO_SECRET_KEY).toBeUndefined();
      // Candidate runtime shares the internal apply token with lib/app-apply.
      expect(typeof env.VEYRA_INTERNAL_TOKEN).toBe("string");
      expect((env.VEYRA_INTERNAL_TOKEN as string).length).toBeGreaterThan(0);
      // The toolchain env passed to `go build` / `next build` is clean too.
      const v1 = seedVersion("acme", SHA_A);
      const seen: NodeJS.ProcessEnv[] = [];
      // Minimal frontend so web staging has something to copy; the stubbed
      // `next build` materializes `.next` instead of compiling.
      const wt = join(tmpdir(), `wt-acme-${process.pid}`);
      const frontend = join(wt, "frontend");
      mkdirSync(join(frontend, ".next"), { recursive: true });
      writeFileSync(join(frontend, "package.json"), JSON.stringify({ name: "frontend" }), "utf8");
      await buildRelease(wt, v1, {
        ensureDeps: () => null,
        runCmd: (cmd, cwd, e) => {
          seen.push(e);
          if (cmd[0] === "next") {
            mkdirSync(join(cwd, ".next"), { recursive: true });
            writeFileSync(join(cwd, ".next", "BUILD_ID"), "test", "utf8");
          }
        },
      });
      expect(seen).toHaveLength(2);
      for (const e of seen) {
        expect(e.BUILDER_PGPASSWORD).toBeUndefined();
        expect(e.BUILDER_PGUSER).toBeUndefined();
        expect(e.DATABASE_URL).toBeUndefined();
        expect(e.AWS_SECRET_ACCESS_KEY).toBeUndefined();
        expect(e.MINIO_SECRET_KEY).toBeUndefined();
      }
      expect(seen[1].API_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(seen[1].NEXT_PUBLIC_VEYRA_PREVIEW).toBe("1");
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("preview builds run under a dedicated HOME with warm Go caches", () => {
    // Fixture frontend so the shared-deps PATH resolves deterministically.
    const frontend = join(worktreePathFor("acme"), "frontend");
    mkdirSync(frontend, { recursive: true });
    writeFileSync(join(frontend, "package.json"), JSON.stringify({ name: "frontend" }), "utf8");
    const expectedBin = join(
      sharedDepsDirFor(lockfileHash(frontend)),
      "node_modules",
      ".bin"
    );
    const env = previewEnvFor("acme", 4312, 5312);
    expect(env.HOME).toBe(buildHomeDir());
    expect(buildHomeDir().startsWith(process.env.BUILDER_DATA_DIR as string)).toBe(true);
    expect(env.HOME).not.toBe(process.env.HOME);
    expect(env.NODE_ENV).toBe("production");
    // Web proc PATH: the lockfile-pinned shared Next — never the
    // worktree's own node_modules (a rebuild wipes it) or the Builder's.
    expect(env.PATH?.startsWith(expectedBin)).toBe(true);
    expect(env.PATH).not.toContain(join(worktreePathFor("acme"), "frontend", "node_modules"));
    expect(env.GOCACHE).toBeTruthy();
    expect(env.GOMODCACHE).toBeTruthy();
    expect(buildEnvExtra().HOME).toBe(buildHomeDir());
    // Same-host Next rewrite fronts the API: trust X-Forwarded-Host so the
    // SameOrigin check compares the browser-facing host, not the API port.
    expect(env.TRUST_PROXY_HEADERS).toBe("1");
  });
});

describe("staged web releases", () => {
  function makeWorktree(): { wt: string; frontend: string } {
    const wt = join(tmpdir(), `wt-stage-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    const frontend = join(wt, "frontend");
    mkdirSync(join(frontend, ".next"), { recursive: true });
    mkdirSync(join(frontend, "public"), { recursive: true });
    writeFileSync(join(frontend, ".next", "BUILD_ID"), "test-build", "utf8");
    writeFileSync(join(frontend, "package.json"), JSON.stringify({ name: "frontend" }), "utf8");
    writeFileSync(join(frontend, "next.config.ts"), "export default {};\n", "utf8");
    writeFileSync(join(frontend, "public", "logo.svg"), "<svg/>", "utf8");
    return { wt, frontend };
  }

  test("stageWebRelease copies the bundle and clones shared node_modules", () => {
    const { wt } = makeWorktree();
    const releaseDir = join(tmpdir(), `rel-stage-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(releaseDir, { recursive: true });
    const fakeShared = join(tmpdir(), `shared-nm-${process.pid}`);
    mkdirSync(fakeShared, { recursive: true });
    writeFileSync(join(fakeShared, "marker.txt"), "shared", "utf8");
    const webDir = stageWebRelease(wt, releaseDir, fakeShared);
    expect(webDir).toBe(join(releaseDir, "web"));
    expect(existsSync(join(webDir, ".next", "BUILD_ID"))).toBe(true);
    expect(existsSync(join(webDir, "package.json"))).toBe(true);
    expect(existsSync(join(webDir, "next.config.ts"))).toBe(true);
    expect(existsSync(join(webDir, "public", "logo.svg"))).toBe(true);
    // Real directory (Turbopack rejects symlinks), sharing inodes with
    // the store.
    const nm = join(webDir, "node_modules");
    expect(lstatSync(nm).isSymbolicLink()).toBe(false);
    expect(existsSync(join(nm, "marker.txt"))).toBe(true);
    expect(statSync(join(nm, "marker.txt")).ino).toBe(statSync(join(fakeShared, "marker.txt")).ino);
    rmSync(wt, { recursive: true, force: true });
    rmSync(releaseDir, { recursive: true, force: true });
    rmSync(fakeShared, { recursive: true, force: true });
  });

  test("stageWebRelease fails closed without a build output", () => {
    const wt = join(tmpdir(), `wt-nobuild-${process.pid}`);
    mkdirSync(join(wt, "frontend"), { recursive: true });
    writeFileSync(join(wt, "frontend", "package.json"), JSON.stringify({ name: "frontend" }), "utf8");
    const releaseDir = join(tmpdir(), `rel-nobuild-${process.pid}`);
    mkdirSync(releaseDir, { recursive: true });
    expect(() => stageWebRelease(wt, releaseDir, null)).toThrow(/no \.next build output/);
    rmSync(wt, { recursive: true, force: true });
    rmSync(releaseDir, { recursive: true, force: true });
  });

  test("buildRelease removes the partial dir when the build fails", async () => {
    const v1 = seedVersion("acme", SHA_A);
    const wt = join(tmpdir(), `wt-fail-${process.pid}`);
    mkdirSync(join(wt, "frontend"), { recursive: true });
    writeFileSync(join(wt, "frontend", "package.json"), JSON.stringify({ name: "frontend" }), "utf8");
    await expect(
      buildRelease(wt, v1, {
        ensureDeps: () => null,
        runCmd: () => {
          throw new Error("next build failed");
        },
      })
    ).rejects.toThrow(/next build failed/);
    const { releaseDirFor } = await import("./publish");
    expect(existsSync(releaseDirFor(v1))).toBe(false);
    rmSync(wt, { recursive: true, force: true });
  });
});

describe("proxy streaming", () => {
  test("SSE responses stream through without buffering", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    // Upstream yields chunk 1, then stalls until the consumer has read it.
    // A buffering forwarder would hang the first read on the gate.
    let pulls = 0;
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: 1\n\n"));
      },
      async pull(controller) {
        pulls += 1;
        await gate;
        controller.enqueue(new TextEncoder().encode("data: 2\n\n"));
        controller.close();
      },
    });
    const upstream = new Response(upstreamBody, {
      headers: { "content-type": "text/event-stream" },
    });
    const res = await forwardRequest(
      "http://127.0.0.1:1/events",
      { headers: { "X-Forwarded-Host": "org-acme.localhost:4000" } },
      { fetchFn: (async () => upstream) as typeof fetch }
    );
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("buffered: first SSE chunk withheld")), 2000)
      ),
    ]);
    expect(decoder.decode(first.value)).toBe("data: 1\n\n");
    releaseGate();
    let rest = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += decoder.decode(chunk.value);
    }
    expect(rest).toBe("data: 2\n\n");
    expect(pulls).toBeGreaterThanOrEqual(1);
  });
});
});
