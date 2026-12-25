import { describe, expect, test, beforeAll, beforeEach, vi, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../lib/db";
import { recordVersion } from "./validate";
import { dbNameFor } from "../lib/provision";
import { seedUuid, buildSeedPlan } from "../lib/seed";
import { consultingProfile } from "../lib/seed-templates/consulting";
import { createOrganization } from "../lib/orgs";
import type { TaskContract } from "../lib/contracts";
import { SEED_DEV_PASSWORD, SEED_USER_EMAIL } from "../lib/dev-seed-credential";
import { capturesForVersion, recordCapture, referenceCapturesFor } from "../lib/review-captures";
import {
  CapturePreflightError,
  DEFAULT_VIEWPORTS,
  ReviewTargetError,
  capturePreflight,
  captureReviewSet,
  captureTuning,
  defaultReviewTargets,
  findInstalledChromium,
  resolveAppSpecReviewTargets,
  resolveReviewTargets,
  resolveReviewTargetsDetailed,
} from "./capture-review";

// Isolated sqlite + data root (same pattern as worker/screenshots.test.ts).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-capture-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-capture-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

const okPreflightFetch = (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;

beforeEach(() => {
  runMigrations();
  // Most capture tests use fake browsers; stub the preflight transport so
  // they stay hermetic (preflight-specific tests inject their own fetch).
  vi.stubGlobal("fetch", okPreflightFetch);
  // Keep mock-page tests fast by default; readiness/retry tests tune their own.
  process.env.REVIEW_CAPTURE_SETTLE_MS = "0";
  process.env.REVIEW_CAPTURE_RETRY_BACKOFF_MS = "0";
  delete process.env.REVIEW_CAPTURE_RETRIES;
  delete process.env.REVIEW_CAPTURE_CONCURRENCY;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.REVIEW_CAPTURE_SETTLE_MS;
  delete process.env.REVIEW_CAPTURE_RETRY_BACKOFF_MS;
  delete process.env.REVIEW_CAPTURE_RETRIES;
  delete process.env.REVIEW_CAPTURE_CONCURRENCY;
});

const SHA_A = "a".repeat(40);
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function contractWith(affectedPages: string[]): TaskContract {
  return {
    objective: "obj",
    requirements: [],
    affectedPages,
    reuseComponents: [],
    allowedPaths: [],
    protectedPaths: [],
    exclusions: [],
    acceptanceCriteria: [],
    testRequirements: [],
  };
}

/** Record a version for `slug` and mark its preview data seeded. */
function seededVersion(slug: string): number {
  const versionId = recordVersion({
    slug,
    commitSha: SHA_A,
    result: { ok: true, checks: [], buildLog: "" },
  });
  const org = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as { id: number };
  getDb()
    .prepare("INSERT INTO preview_data_environments (organization_id, db_name, status) VALUES (?, ?, 'seeded')")
    .run(org.id, dbNameFor(slug));
  return versionId;
}

/** Record a version WITHOUT the seeded marker (missing-seed scenarios). */
function unseededVersion(slug: string): number {
  return recordVersion({ slug, commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
}

interface FakeCalls {
  urls: string[];
  fills: [string, string][];
  clicks: string[];
  headersSeen: Record<string, string>[];
  viewports: { width: number; height: number }[];
  shots: number;
  contexts: number;
}

function fakeBrowserFactory(calls: FakeCalls, opts: { failLogin?: boolean; redirectTargetsToLogin?: boolean } = {}) {
  return async () => ({
    async newContext(o: { viewport?: unknown; extraHTTPHeaders?: Record<string, string> }) {
      calls.contexts += 1;
      calls.headersSeen.push(o.extraHTTPHeaders ?? {});
      return {
        async newPage() {
          let current = "about:blank";
          return {
            async goto(url: string) {
              current = url;
              if (opts.redirectTargetsToLogin && new URL(url).pathname !== "/login") {
                current = `${new URL(url).origin}/login`;
              }
              calls.urls.push(url);
            },
            async fill(selector: string, value: string) {
              calls.fills.push([selector, value]);
            },
            async click(selector: string) {
              calls.clicks.push(selector);
              // Successful login navigates away from /login (unless failLogin).
              if (selector.includes("submit") && !opts.failLogin) {
                current = `${new URL(current).origin}/`;
              }
            },
            async waitForURL(pred: (url: URL) => boolean) {
              if (!pred(new URL(current))) throw new Error("waitForURL timeout");
            },
            async waitForFunction() {},
            async setViewportSize(vp: { width: number; height: number }) {
              calls.viewports.push(vp);
            },
            async screenshot() {
              calls.shots += 1;
              return PNG_1X1;
            },
            async close() {},
            url() {
              return current;
            },
          };
        },
        async close() {},
      };
    },
    async close() {},
  });
}

function emptyCalls(): FakeCalls {
  return { urls: [], fills: [], clicks: [], headersSeen: [], viewports: [], shots: 0, contexts: 0 };
}

describe("dev seed credential", () => {
  test("SEED_USER_EMAIL is the first seeded user of the consulting profile", () => {
    const plan = buildSeedPlan("acme", consultingProfile);
    expect(SEED_USER_EMAIL).toBe(plan.users[0].email);
    expect(SEED_DEV_PASSWORD.length).toBeGreaterThan(0);
  });
});

describe("review targets", () => {
  test("DEFAULT_VIEWPORTS are desktop 1440x900 + mobile 390x844", () => {
    expect(DEFAULT_VIEWPORTS).toEqual([
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]);
  });

  test("defaultReviewTargets derives seeded-id paths for a seeded org", () => {
    seededVersion("acme");
    const orgId = seedUuid("acme", "org");
    const firstListId = seedUuid("acme", "list", "client", "0");
    expect(defaultReviewTargets("acme")).toEqual([
      { key: "dashboard", path: `/orgs/${orgId}/dashboard` },
      { key: "my-tasks", path: `/orgs/${orgId}/my-tasks` },
      { key: "reports", path: `/orgs/${orgId}/reports` },
      { key: "first-list", path: `/orgs/${orgId}/lists/${firstListId}` },
      { key: "settings", path: `/orgs/${orgId}/settings` },
    ]);
  });

  test("missing seed => defaultReviewTargets [] with a warning", () => {
    unseededVersion("noseed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(defaultReviewTargets("noseed")).toEqual([]);
    expect(defaultReviewTargets("ghost-org")).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  test("affectedPages replaces defaults", () => {
    seededVersion("acme");
    const orgId = seedUuid("acme", "org");
    expect(resolveReviewTargets(contractWith(["settings"]), "acme")).toEqual([
      { key: "settings", path: `/orgs/${orgId}/settings` },
    ]);
  });

  test("null/empty contract falls back to defaults", () => {
    seededVersion("acme");
    expect(resolveReviewTargets(null, "acme").map((t) => t.key)).toEqual(defaultReviewTargets("acme").map((t) => t.key));
    expect(resolveReviewTargets(contractWith([]), "acme").map((t) => t.key)).toEqual([
      "dashboard",
      "my-tasks",
      "reports",
      "first-list",
      "settings",
    ]);
  });

  test("unknown page keys fail closed with an actionable error naming the key", () => {
    seededVersion("acme");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => resolveReviewTargets(contractWith(["settings", "nope-page", "dashboard"]), "acme")).toThrow(
      ReviewTargetError
    );
    expect(() => resolveReviewTargets(contractWith(["settings", "nope-page", "dashboard"]), "acme")).toThrow(
      /nope-page/
    );
    expect(warn.mock.calls.flat().join(" ")).not.toMatch(/unknown review page key/);
  });
});

describe("review target canonicalization", () => {
  const sampleSpec = {
    specVersion: 1,
    app: { name: "Pawclinic", tagline: "Care for pets", timezone: "UTC", currency: "USD" },
    entities: [
      {
        key: "orgs",
        name: "Organization",
        pluralName: "Organizations",
        titleField: "name",
        fields: [{ key: "name", label: "Name", type: "text" }],
        views: [],
      },
      {
        key: "pets",
        name: "Pet",
        pluralName: "Pets",
        titleField: "name",
        fields: [{ key: "name", label: "Name", type: "text" }],
        views: [],
      },
    ],
    rules: [],
    dashboards: [],
    navigation: [
      { label: "Orgs", entity: "orgs" },
      { label: "Pets", entity: "pets" },
    ],
  };

  test("planner route prose from iteration resume resolves to canonical spec targets with zero warnings", () => {
    const orgId = seedUuid("pawclinic", "org");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const contract = contractWith([
      "orgs/[orgId]/app (dashboard metric counts and list cards)",
      "orgs/[orgId]/app/[entityKey] (entity table/list/board/calendar views...)",
      "orgs/[orgId]/app/[entityKey]/[recordId] (record detail state and edit-form relation lookups)",
    ]);
    const targets = resolveReviewTargets(contract, "pawclinic", { spec: sampleSpec });
    expect(targets).toEqual([
      { key: "dashboard", path: `/orgs/${orgId}/app` },
      { key: "entity-orgs", path: `/orgs/${orgId}/app/orgs` },
      { key: "entity-pets", path: `/orgs/${orgId}/app/pets` },
    ]);
    expect(warn.mock.calls.flat().join(" ")).not.toMatch(/unknown review page key/);
    const detailed = resolveReviewTargetsDetailed(contract, "pawclinic", { spec: sampleSpec });
    expect(detailed.rejected).toEqual([]);
    expect(detailed.source).toBe("app-spec");
  });

  test("common planner prose/aliases normalize to canonical legacy targets", () => {
    const orgId = seedUuid("acme", "org");
    const cases: [string, string][] = [
      ["My Tasks page", "my-tasks"],
      ["Reports & analytics", "reports"],
      ["First seeded list", "first-list"],
      ["Settings page", "settings"],
      ["Dashboard route page (src/app/dashboard/page.tsx or app/dashboard/page.tsx)", "dashboard"],
      ["/orgs/[orgId]/reports", "reports"],
    ];
    for (const [raw, key] of cases) {
      const targets = resolveReviewTargets(contractWith([raw]), "acme");
      expect(targets.map((t) => t.key)).toEqual([key]);
    }
    expect(resolveReviewTargets(contractWith(["my_tasks"]), "acme")).toEqual([
      { key: "my-tasks", path: `/orgs/${orgId}/my-tasks` },
    ]);
  });

  test("entity keys, entity prose, and explicit app entity routes resolve against App Spec", () => {
    const orgId = seedUuid("clinic", "org");
    for (const raw of [
      "pets",
      "Pet entity table/list/board/calendar views",
      "entity-pets",
      "entity: pets",
      "/orgs/[orgId]/app/pets",
      "orgs/[orgId]/app/pets/[recordId] (record detail)",
    ]) {
      const targets = resolveReviewTargets(contractWith([raw]), "clinic", { spec: sampleSpec });
      expect(targets).toContainEqual({ key: "entity-pets", path: `/orgs/${orgId}/app/pets` });
    }
  });

  test("generated setup route resolves as an explicit target without joining defaults", () => {
    const slug = "setup-clinic";
    seededVersion(slug);
    const orgId = seedUuid(slug, "org");
    for (const raw of [
      "/orgs/[orgId]/app/setup",
      "/orgs/<orgId>/app/setup",
      "setup",
      "setup page",
    ]) {
      const detailed = resolveReviewTargetsDetailed(contractWith([raw]), slug, { spec: sampleSpec });
      expect(detailed.rejected).toEqual([]);
      expect(detailed.targets).toEqual([
        { key: "dashboard", path: `/orgs/${orgId}/app` },
        { key: "entity-orgs", path: `/orgs/${orgId}/app/orgs` },
        { key: "entity-pets", path: `/orgs/${orgId}/app/pets` },
        { key: "setup", path: `/orgs/${orgId}/app/setup` },
      ]);
    }
    expect(defaultReviewTargets(slug).map((target) => target.key)).not.toContain("setup");
  });

  test("generated setup target does not admit genuinely unknown routes or pages", () => {
    const detailed = resolveReviewTargetsDetailed(
      contractWith(["setup", "/orgs/[orgId]/app/setup/extra", "unknown_page"]),
      "clinic",
      { spec: sampleSpec }
    );
    expect(detailed.targets).toContainEqual({
      key: "setup",
      path: `/orgs/${seedUuid("clinic", "org")}/app/setup`,
    });
    expect(detailed.rejected.map((item) => item.raw)).toEqual([
      "/orgs/[orgId]/app/setup/extra",
      "unknown_page",
    ]);
  });

  test("spec targets merge with requested legacy pages instead of being replaced", () => {
    const orgId = seedUuid("merge-org", "org");
    const targets = resolveReviewTargets(contractWith(["settings"]), "merge-org", { spec: sampleSpec });
    expect(targets.map((t) => t.key)).toEqual(["dashboard", "entity-orgs", "entity-pets", "settings"]);
    expect(targets[3]).toEqual({ key: "settings", path: `/orgs/${orgId}/settings` });
  });

  test("unsupported keys and undeclared spec entities fail closed naming the offending key", () => {
    expect(() => resolveReviewTargets(contractWith(["settings", "bogus-page"]), "acme")).toThrow(ReviewTargetError);
    expect(() => resolveReviewTargets(contractWith(["settings", "bogus-page"]), "acme")).toThrow(/bogus-page/);
    expect(() =>
      resolveReviewTargets(
        contractWith(["/orgs/[orgId]/app/unknown_entity/[recordId]"]),
        "clinic",
        { spec: sampleSpec }
      )
    ).toThrow(/unknown_entity/);
    const detailed = resolveReviewTargetsDetailed(contractWith(["not a real page"]), "acme");
    expect(detailed.rejected).toHaveLength(1);
    expect(detailed.rejected[0]!.raw).toBe("not a real page");
    expect(detailed.rejected[0]!.reason).toMatch(/no canonical page key/);
  });
});

describe("capture preflight", () => {
  const target = { key: "dashboard", path: "/orgs/O/dashboard" };

  function baseOpts(overrides: Partial<Parameters<typeof capturePreflight>[0]> = {}) {
    return {
      slug: "acme",
      versionId: seededVersion("acme"),
      attempt: 1,
      targets: [target],
      token: "tok-preflight",
      baseUrl: "http://org-acme.localhost:4000",
      ...overrides,
    };
  }

  test("sends candidate header to readyz and targets and reports successful checks", async () => {
    const versionId = seededVersion("acme");
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const result = await capturePreflight(
      baseOpts({ versionId, fetchFn, targets: [target, { key: "settings", path: "/orgs/O/settings" }] })
    );
    expect(result.checks.map((c) => c.check)).toEqual([
      "candidate-api-readyz",
      "target-reachability",
      "target-reachability",
    ]);
    expect(seen.map((s) => s.url)).toEqual([
      "http://org-acme.localhost:4000/api/v1/readyz",
      "http://org-acme.localhost:4000/orgs/O/dashboard",
      "http://org-acme.localhost:4000/orgs/O/settings",
    ]);
    expect(seen.every((s) => s.headers["x-veyra-candidate"] === "tok-preflight")).toBe(true);
  });

  test("fails fast on candidate readyz failure with the failing URL and status", async () => {
    const versionId = seededVersion("acme");
    const fetchFn = (async () => new Response("down", { status: 503 })) as typeof fetch;
    await expect(capturePreflight(baseOpts({ versionId, fetchFn }))).rejects.toMatchObject({
      name: "CapturePreflightError",
      check: "candidate-api-readyz",
      url: "http://org-acme.localhost:4000/api/v1/readyz",
      status: 503,
    });
    await expect(capturePreflight(baseOpts({ versionId, fetchFn }))).rejects.toThrow(
      /http:\/\/org-acme\.localhost:4000\/api\/v1\/readyz.*HTTP 503/
    );
  });

  test("fails on target reachability error naming the target and URL", async () => {
    const versionId = seededVersion("acme");
    const fetchFn = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/v1/readyz")) return new Response("ok", { status: 200 });
      return new Response("missing", { status: 404 });
    }) as typeof fetch;
    await expect(
      capturePreflight(baseOpts({ versionId, fetchFn, targets: [{ key: "reports", path: "/orgs/O/reports" }] }))
    ).rejects.toMatchObject({
      check: "target-reachability",
      target: "reports",
      url: "http://org-acme.localhost:4000/orgs/O/reports",
      status: 404,
    });
    await expect(
      capturePreflight(baseOpts({ versionId, fetchFn, targets: [{ key: "reports", path: "/orgs/O/reports" }] }))
    ).rejects.toThrow(/reports.*\/orgs\/O\/reports.*HTTP 404/);
  });

  test("preflight is time-bounded and reports the timed-out URL", async () => {
    const versionId = seededVersion("acme");
    const never = (() => new Promise<Response>(() => {})) as typeof fetch;
    const tuning = { ...captureTuning(), preflightTimeoutMs: 25 };
    const started = Date.now();
    await expect(capturePreflight(baseOpts({ versionId, fetchFn: never, tuning }))).rejects.toThrow(
      /timed out after 25ms/
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("rejects a candidate token that does not route to the staged version", async () => {
    const versionId = seededVersion("acme");
    getDb()
      .prepare("UPDATE preview_versions SET state = 'candidate', review_token = ?, api_port = 4910, web_port = 5910 WHERE id = ?")
      .run("right-token", versionId);
    let fetchCalls = 0;
    const fetchFn = (async () => {
      fetchCalls += 1;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    await expect(capturePreflight(baseOpts({ versionId, token: "wrong-token", fetchFn }))).rejects.toMatchObject({
      check: "candidate-route",
    });
    expect(fetchCalls).toBe(0);
  });

  test("authenticated mode rejects redirects to /login and auth failures", async () => {
    const versionId = seededVersion("acme");
    const redirectFetch = (async () =>
      new Response(null, { status: 307, headers: { location: "/login?next=%2Forgs%2FO%2Fdashboard" } })) as typeof fetch;
    await expect(
      capturePreflight(
        baseOpts({
          versionId,
          fetchFn: redirectFetch,
          authenticated: true,
          checks: { route: false, readyz: false, targets: true },
        })
      )
    ).rejects.toMatchObject({
      check: "authenticated-target-reachability",
      target: "dashboard",
      url: "http://org-acme.localhost:4000/orgs/O/dashboard",
    });
    await expect(
      capturePreflight(
        baseOpts({
          versionId,
          fetchFn: redirectFetch,
          authenticated: true,
          checks: { route: false, readyz: false, targets: true },
        })
      )
    ).rejects.toThrow(/redirected to \/login after seeded login/i);
  });

  test("captureReviewSet aborts before browser launch on preflight failure and records no captures", async () => {
    const versionId = seededVersion("acme");
    const factory = vi.fn(fakeBrowserFactory(emptyCalls()));
    const fetchFn = (async () => new Response("down", { status: 503 })) as typeof fetch;
    await expect(
      captureReviewSet({
        slug: "acme",
        versionId,
        attempt: 1,
        targets: [target],
        token: "tok",
        browserFactory: factory,
        preflightFetch: fetchFn,
      })
    ).rejects.toThrow(/capture preflight failed.*readyz.*HTTP 503/i);
    expect(factory).not.toHaveBeenCalled();
    expect(capturesForVersion(versionId)).toEqual([]);
  });

  test("captureReviewSet checks authenticated targets after seeded login and records nothing on redirect", async () => {
    const versionId = seededVersion("acme");
    const calls = emptyCalls();
    const baseFactory = fakeBrowserFactory(calls);
    const factory = async () => {
      const browser = await baseFactory();
      return {
        ...browser,
        async newContext(opts: { viewport?: unknown; extraHTTPHeaders?: Record<string, string> }) {
          const ctx = await browser.newContext(opts);
          return {
            ...ctx,
            async cookies() {
              return [{ name: "session", value: "seeded-session" }];
            },
          };
        },
      };
    };
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const cookie = ((init?.headers ?? {}) as Record<string, string>).cookie;
      if (url.endsWith("/api/v1/readyz")) return new Response("ok", { status: 200 });
      if (cookie?.includes("session=seeded-session")) {
        return new Response(null, { status: 302, headers: { location: "/login" } });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    await expect(
      captureReviewSet({
        slug: "acme",
        versionId,
        attempt: 2,
        targets: [target],
        token: "tok",
        browserFactory: factory,
        preflightFetch: fetchFn,
        login: async () => {},
      })
    ).rejects.toThrow(/dashboard.*\/orgs\/O\/dashboard.*redirected to \/login/i);
    expect(calls.shots).toBe(0);
    expect(capturesForVersion(versionId)).toEqual([]);
  });
});

describe("captureReviewSet", () => {
  test("sends candidate header, logs in seeded, writes files and records rows", async () => {
    const versionId = seededVersion("acme");
    const orgId = seedUuid("acme", "org");
    const calls = emptyCalls();
    const paths = await captureReviewSet({
      slug: "acme",
      versionId,
      attempt: 1,
      targets: [{ key: "dashboard", path: `/orgs/${orgId}/dashboard` }],
      token: "tok-123",
      browserFactory: fakeBrowserFactory(calls),
    });

    // One authenticated context carrying the candidate token header.
    expect(calls.contexts).toBe(1);
    expect(calls.headersSeen).toEqual([{ "x-veyra-candidate": "tok-123" }]);
    // Seeded login on the real preview host (/login, email+password, submit).
    expect(calls.urls[0]).toBe("http://org-acme.localhost:4000/login");
    expect(calls.fills).toContainEqual(['input[type="email"]', SEED_USER_EMAIL]);
    expect(calls.fills.some(([, v]) => v === SEED_DEV_PASSWORD)).toBe(true);
    expect(calls.clicks).toEqual(['button[type="submit"]']);
    // Both viewports, both targets on the real preview host.
    expect(calls.viewports).toEqual(DEFAULT_VIEWPORTS);
    expect(calls.urls).toContain(`http://org-acme.localhost:4000/orgs/${orgId}/dashboard`);
    expect(calls.shots).toBe(2);

    const dataDir = process.env.BUILDER_DATA_DIR as string;
    expect(paths).toEqual([
      join(dataDir, "reviews", String(versionId), "attempt-1", "dashboard-1440x900.png"),
      join(dataDir, "reviews", String(versionId), "attempt-1", "dashboard-390x844.png"),
    ]);
    for (const p of paths) expect(existsSync(p)).toBe(true);

    const rows = capturesForVersion(versionId);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.kind)).toEqual(["candidate", "candidate"]);
    expect(rows.map((r) => r.page_key)).toEqual(["dashboard", "dashboard"]);
    expect(rows.map((r) => r.path)).toEqual(paths);
    expect(rows.map((r) => JSON.parse(r.viewport_json as string))).toEqual(DEFAULT_VIEWPORTS);
    expect(rows.every((r) => typeof r.sha256 === "string" && /^[0-9a-f]{64}$/.test(r.sha256))).toBe(true);
    // Not labeled reference: promote (Task 10) owns re-labeling.
    expect(referenceCapturesFor("acme")).toEqual([]);
  });

  test("empty targets throws before touching the browser", async () => {
    const versionId = seededVersion("acme");
    const factory = vi.fn(fakeBrowserFactory(emptyCalls()));
    await expect(
      captureReviewSet({ slug: "acme", versionId, attempt: 0, targets: [], token: "tok", browserFactory: factory })
    ).rejects.toThrow(/no review targets/);
    expect(factory).not.toHaveBeenCalled();
  });

  test("login failure throws a clear error and records nothing", async () => {
    const versionId = seededVersion("acme");
    const calls = emptyCalls();
    await expect(
      captureReviewSet({
        slug: "acme",
        versionId,
        attempt: 0,
        targets: [{ key: "dashboard", path: "/orgs/O/dashboard" }],
        token: "tok",
        browserFactory: fakeBrowserFactory(calls, { failLogin: true }),
      })
    ).rejects.toThrow(/capture login failed for acme/);
    expect(capturesForVersion(versionId)).toEqual([]);
    expect(calls.shots).toBe(0);
  });

  test("target redirect to /login throws before writing a screenshot or capture row", async () => {
    const versionId = seededVersion("acme");
    const calls = emptyCalls();
    await expect(
      captureReviewSet({
        slug: "acme",
        versionId,
        attempt: 0,
        targets: [{ key: "dashboard", path: "/orgs/O/dashboard" }],
        token: "tok",
        browserFactory: fakeBrowserFactory(calls, { redirectTargetsToLogin: true }),
      })
    ).rejects.toThrow(/dashboard.*login|login.*dashboard/i);
    expect(calls.shots).toBe(0);
    expect(capturesForVersion(versionId)).toEqual([]);
    expect(existsSync(join(process.env.BUILDER_DATA_DIR as string, "reviews", String(versionId), "attempt-0", "dashboard-1440x900.png"))).toBe(false);
  });

  test("custom login override replaces the seeded login", async () => {
    const versionId = seededVersion("acme");
    const calls = emptyCalls();
    const login = vi.fn(async () => {});
    await captureReviewSet({
      slug: "acme",
      versionId,
      attempt: 2,
      targets: [{ key: "settings", path: "/orgs/O/settings" }],
      token: "tok",
      browserFactory: fakeBrowserFactory(calls),
      login,
    });
    expect(login).toHaveBeenCalledTimes(1);
    expect(calls.fills).toEqual([]);
    expect(capturesForVersion(versionId, { attempt: 2 })).toHaveLength(2);
  });

  test("re-capturing the same version+attempt does not duplicate rows", async () => {
    const versionId = seededVersion("acme");
    const opts = {
      slug: "acme",
      versionId,
      attempt: 1,
      targets: [{ key: "dashboard", path: "/orgs/O/dashboard" }],
      token: "tok",
    };
    await captureReviewSet({ ...opts, browserFactory: fakeBrowserFactory(emptyCalls()) });
    await captureReviewSet({ ...opts, browserFactory: fakeBrowserFactory(emptyCalls()) });
    expect(capturesForVersion(versionId)).toHaveLength(2);
  });

  test("agency org login uses that org's first seeded user email", async () => {
    createOrganization({ name: "Globex Agency", slug: "globex", businessType: "agency", tokenBudget: 1000 });
    const versionId = seededVersion("globex");
    const calls = emptyCalls();
    await captureReviewSet({
      slug: "globex",
      versionId,
      attempt: 0,
      targets: [{ key: "dashboard", path: "/orgs/O/dashboard" }],
      token: "tok",
      browserFactory: fakeBrowserFactory(calls),
    });
    expect(calls.fills).toContainEqual(['input[type="email"]', "june.park@globex-agency.example.com"]);
  });
});

interface FlexibleCalls {
  sequence: string[];
  pageSequences: string[][];
  gotoCalls: string[];
  viewports: { width: number; height: number }[];
  shots: number;
  readinessCalls: number;
  active: number;
  maxActive: number;
}

function flexibleCalls(): FlexibleCalls {
  return {
    sequence: [],
    pageSequences: [],
    gotoCalls: [],
    viewports: [],
    shots: 0,
    readinessCalls: 0,
    active: 0,
    maxActive: 0,
  };
}

function flexibleBrowserFactory(
  calls: FlexibleCalls,
  behavior: {
    waitForFunction?: (pageIndex: number, pageCall: number) => Promise<void> | void;
    onGoto?: (pageIndex: number, url: string, emit: (event: string, ...args: unknown[]) => void) => void;
  } = {}
) {
  return async () => ({
    async newContext() {
      let nextPageIndex = 0;
      return {
        async newPage() {
          const pageIndex = nextPageIndex++;
          let current = "about:blank";
          let counted = false;
          let pageReadinessCalls = 0;
          const pageSequence: string[] = [];
          calls.pageSequences.push(pageSequence);
          const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
          const emit = (event: string, ...args: unknown[]) => {
            for (const handler of handlers.get(event) ?? []) handler(...args);
          };
          return {
            async goto(url: string) {
              calls.sequence.push(`goto:${url}`);
              pageSequence.push("goto");
              calls.gotoCalls.push(url);
              current = url;
              if (!counted) {
                counted = true;
                calls.active += 1;
                calls.maxActive = Math.max(calls.maxActive, calls.active);
              }
              behavior.onGoto?.(pageIndex, url, emit);
            },
            async fill() {},
            async click() {},
            async waitForURL() {},
            async waitForFunction() {
              calls.readinessCalls += 1;
              pageReadinessCalls += 1;
              calls.sequence.push("waitForFunction");
              pageSequence.push("waitForFunction");
              if (behavior.waitForFunction) await behavior.waitForFunction(pageIndex, pageReadinessCalls);
            },
            async setViewportSize(vp: { width: number; height: number }) {
              calls.viewports.push(vp);
            },
            async screenshot() {
              calls.sequence.push("screenshot");
              pageSequence.push("screenshot");
              calls.shots += 1;
              return PNG_1X1;
            },
            on(event: string, handler: (...args: unknown[]) => void) {
              const list = handlers.get(event) ?? [];
              list.push(handler);
              handlers.set(event, list);
            },
            off(event: string, handler: (...args: unknown[]) => void) {
              const list = handlers.get(event) ?? [];
              handlers.set(
                event,
                list.filter((h) => h !== handler)
              );
            },
            async close() {
              if (counted) {
                counted = false;
                calls.active -= 1;
              }
            },
            url() {
              return current;
            },
          };
        },
        async close() {},
      };
    },
    async close() {},
  });
}

function evidencePathFor(versionId: number, attempt: number): string {
  return join(process.env.BUILDER_DATA_DIR as string, "reviews", String(versionId), `attempt-${attempt}`, "evidence.json");
}

describe("truthful capture readiness and evidence", () => {
  test("loading-state readiness timeout throws, takes no screenshot, and records no capture", async () => {
    process.env.REVIEW_CAPTURE_RETRIES = "0";
    const versionId = seededVersion("acme");
    const calls = flexibleCalls();
    const factory = flexibleBrowserFactory(calls, {
      waitForFunction: () => {
        throw new Error("Timeout 20000ms exceeded waiting for function");
      },
    });
    await expect(
      captureReviewSet({
        slug: "acme",
        versionId,
        attempt: 1,
        targets: [{ key: "dashboard", path: "/orgs/O/dashboard" }],
        token: "tok",
        browserFactory: factory,
        login: async () => {},
      })
    ).rejects.toThrow(/readiness timeout/i);
    expect(calls.shots).toBe(0);
    expect(calls.sequence).not.toContain("screenshot");
    expect(capturesForVersion(versionId)).toEqual([]);
    const dir = join(process.env.BUILDER_DATA_DIR as string, "reviews", String(versionId), "attempt-1");
    expect(existsSync(join(dir, "dashboard-1440x900.png"))).toBe(false);
    expect(existsSync(join(dir, "dashboard-390x844.png"))).toBe(false);
    const evidence = JSON.parse(readFileSync(evidencePathFor(versionId, 1), "utf8"));
    // First worker job (or jobs started before abort) recorded the failed readiness.
    expect(evidence.pages.length).toBeGreaterThanOrEqual(1);
    expect(evidence.pages[0].status).toBe("failed");
    expect(evidence.pages[0].ready).toBe(false);
    expect(evidence.pages[0].readinessFailure).toBe(true);
    expect(evidence.pages[0].error).toMatch(/readiness timeout/i);
  });

  test("waits for readiness before taking each screenshot", async () => {
    const versionId = seededVersion("acme");
    const calls = flexibleCalls();
    const paths = await captureReviewSet({
      slug: "acme",
      versionId,
      attempt: 2,
      targets: [{ key: "dashboard", path: "/orgs/O/dashboard" }],
      token: "tok",
      browserFactory: flexibleBrowserFactory(calls),
      login: async () => {},
    });
    expect(paths).toHaveLength(2);
    expect(calls.shots).toBe(2);
    const captureSequences = calls.pageSequences.filter((seq) => seq.length > 0);
    expect(captureSequences).toHaveLength(2);
    for (const seq of captureSequences) {
      // Initial readiness check + post-settle re-check, then the screenshot.
      expect(seq).toEqual(["goto", "waitForFunction", "waitForFunction", "screenshot"]);
    }
  });

  test("retries a transient readiness failure once and succeeds with attempt evidence", async () => {
    process.env.REVIEW_CAPTURE_RETRIES = "1";
    const versionId = seededVersion("acme");
    const calls = flexibleCalls();
    let failedOnce = false;
    const factory = flexibleBrowserFactory(calls, {
      waitForFunction: () => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error("Timeout waiting for loading indicator to clear");
        }
      },
    });
    const paths = await captureReviewSet({
      slug: "acme",
      versionId,
      attempt: 1,
      targets: [{ key: "settings", path: "/orgs/O/settings" }],
      token: "tok",
      browserFactory: factory,
      login: async () => {},
    });
    expect(paths).toHaveLength(2);
    expect(calls.shots).toBe(2);
    const evidence = JSON.parse(readFileSync(evidencePathFor(versionId, 1), "utf8"));
    const retried = evidence.pages.find((p: { attempts: number }) => p.attempts === 2);
    expect(retried).toBeDefined();
    expect(retried.status).toBe("ok");
    expect(retried.ready).toBe(true);
  });

  test("writes evidence.json with console, pageerror, requestfailed, and per-page timings", async () => {
    const versionId = seededVersion("acme");
    const calls = flexibleCalls();
    const factory = flexibleBrowserFactory(calls, {
      onGoto: (_pageIndex, url, emit) => {
        emit("console", { type: () => "error", text: () => "GET /api/orgs 500" });
        emit("console", { type: () => "warning", text: () => "hydration took long" });
        emit("pageerror", new Error("TypeError: cannot read properties of undefined"));
        emit("requestfailed", {
          url: () => `${new URL(url).origin}/api/workspaces`,
          method: () => "GET",
          resourceType: () => "fetch",
          failure: () => ({ errorText: "net::ERR_FAILED" }),
        });
      },
    });
    const paths = await captureReviewSet({
      slug: "acme",
      versionId,
      attempt: 3,
      targets: [{ key: "dashboard", path: "/orgs/O/dashboard" }],
      token: "tok",
      browserFactory: factory,
      login: async () => {},
    });
    expect(paths).toHaveLength(2);
    const evidenceFile = evidencePathFor(versionId, 3);
    expect(existsSync(evidenceFile)).toBe(true);
    const evidence = JSON.parse(readFileSync(evidenceFile, "utf8"));
    expect(evidence.slug).toBe("acme");
    expect(evidence.versionId).toBe(versionId);
    expect(evidence.attempt).toBe(3);
    expect(evidence.pages).toHaveLength(2);
    for (const page of evidence.pages) {
      expect(page.status).toBe("ok");
      expect(page.ready).toBe(true);
      expect(page.console).toContainEqual({ type: "error", text: "GET /api/orgs 500" });
      expect(page.console).toContainEqual({ type: "warning", text: "hydration took long" });
      expect(page.pageErrors).toEqual(["TypeError: cannot read properties of undefined"]);
      expect(page.failedRequests).toEqual([
        {
          url: "http://org-acme.localhost:4000/api/workspaces",
          method: "GET",
          resourceType: "fetch",
          failure: "net::ERR_FAILED",
        },
      ]);
      expect(page.timing.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(typeof page.timing.navigationMs).toBe("number");
      expect(typeof page.timing.readinessMs).toBe("number");
      expect(typeof page.timing.settleMs).toBe("number");
      expect(typeof page.timing.screenshotMs).toBe("number");
      expect(typeof page.timing.totalMs).toBe("number");
      expect(page.timing.totalMs).toBeGreaterThanOrEqual(0);
      expect(page.screenshot).toContain(`${page.target}-`);
    }
  });

  test("captures targets/viewports with bounded parallelism and deterministic return order", async () => {
    process.env.REVIEW_CAPTURE_CONCURRENCY = "2";
    const versionId = seededVersion("acme");
    const orgId = seedUuid("acme", "org");
    const calls = flexibleCalls();
    const targets = [
      { key: "dashboard", path: `/orgs/${orgId}/dashboard` },
      { key: "my-tasks", path: `/orgs/${orgId}/my-tasks` },
      { key: "reports", path: `/orgs/${orgId}/reports` },
      { key: "settings", path: `/orgs/${orgId}/settings` },
    ];
    const factory = flexibleBrowserFactory(calls, {
      waitForFunction: () => new Promise((resolve) => setTimeout(resolve, 15)),
    });
    const paths = await captureReviewSet({
      slug: "acme",
      versionId,
      attempt: 4,
      targets,
      token: "tok",
      browserFactory: factory,
      login: async () => {},
    });
    expect(paths).toHaveLength(targets.length * DEFAULT_VIEWPORTS.length);
    // Parallel, but never above the configured bound.
    expect(calls.maxActive).toBeGreaterThan(1);
    expect(calls.maxActive).toBeLessThanOrEqual(2);
    expect(calls.shots).toBe(targets.length * DEFAULT_VIEWPORTS.length);
    // Deterministic target-major, viewport-minor ordering.
    const dir = join(process.env.BUILDER_DATA_DIR as string, "reviews", String(versionId), "attempt-4");
    expect(paths).toEqual(
      targets.flatMap((target) =>
        DEFAULT_VIEWPORTS.map((vp) => join(dir, `${target.key}-${vp.width}x${vp.height}.png`))
      )
    );
    expect(capturesForVersion(versionId, { attempt: 4 })).toHaveLength(paths.length);
  });
});

describe("review-captures store", () => {
  test("recordCapture + capturesForVersion filters and referenceCapturesFor", () => {
    const v1 = seededVersion("acme");
    const v2 = seededVersion("acme");
    recordCapture({
      versionId: v1,
      attempt: 0,
      kind: "candidate",
      pageKey: "dashboard",
      viewport: { width: 1440, height: 900 },
      path: "reviews/a.png",
      sha256: "a".repeat(64),
    });
    recordCapture({
      versionId: v2,
      attempt: 0,
      kind: "reference",
      pageKey: "dashboard",
      viewport: { width: 1440, height: 900 },
      path: "reviews/b.png",
    });
    recordCapture({
      versionId: v2,
      attempt: 1,
      kind: "reference",
      pageKey: "settings",
      viewport: null,
      path: "reviews/c.png",
    });

    expect(capturesForVersion(v1)).toHaveLength(1);
    expect(capturesForVersion(v2, { kind: "reference" })).toHaveLength(2);
    expect(capturesForVersion(v2, { kind: "reference", attempt: 1 }).map((r) => r.page_key)).toEqual(["settings"]);
    // Reference = the latest version of the org that carries reference rows.
    expect(referenceCapturesFor("acme").map((r) => r.path)).toEqual(["reviews/b.png", "reviews/c.png"]);
    expect(referenceCapturesFor("ghost-org")).toEqual([]);
    expect(() =>
      recordCapture({ versionId: v1, attempt: 0, kind: "bogus" as never, pageKey: "x", path: "p" })
    ).toThrow(/kind/);
  });
});

describe("chromium resolution (real default factory)", () => {
  test("findInstalledChromium picks the newest installed headless shell", () => {
    const dir = join(process.env.BUILDER_DATA_DIR as string, "pw-cache");
    const shell = join(dir, "chromium_headless_shell-1255", "chrome-headless-shell-linux64", "chrome-headless-shell");
    const full = join(dir, "chromium-1255", "chrome-linux64", "chrome");
    const older = join(dir, "chromium_headless_shell-1223", "chrome-headless-shell-linux64", "chrome-headless-shell");
    for (const f of [shell, full, older]) {
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, "fake-binary");
    }
    expect(findInstalledChromium(dir)).toBe(shell);
  });

  test("findInstalledChromium returns null for an empty cache (caller fails loudly)", () => {
    const dir = join(process.env.BUILDER_DATA_DIR as string, "pw-empty");
    mkdirSync(dir, { recursive: true });
    expect(findInstalledChromium(dir)).toBeNull();
  });
});


describe("app-spec derived review targets", () => {
  const sampleSpec = {
    specVersion: 1,
    app: { name: "Clients & Deals", tagline: "Keep clients close", timezone: "UTC", currency: "USD" },
    entities: [
      {
        key: "clients",
        name: "Client",
        pluralName: "Clients",
        titleField: "name",
        fields: [{ key: "name", label: "Name", type: "text" }],
        views: [],
      },
      {
        key: "deals",
        name: "Deal",
        pluralName: "Deals",
        titleField: "title",
        fields: [{ key: "title", label: "Title", type: "text" }],
        views: [],
      },
    ],
    rules: [],
    dashboards: [],
    navigation: [
      { label: "Clients", entity: "clients" },
      { label: "Deals", entity: "deals" },
    ],
  };

  test("dashboard + one list target per navigation entity using seeded org UUID", () => {
    const orgId = seedUuid("acme", "org");
    const targets = resolveAppSpecReviewTargets(null, "acme", sampleSpec);
    expect(targets).toEqual([
      { key: "dashboard", path: `/orgs/${orgId}/app` },
      { key: "entity-clients", path: `/orgs/${orgId}/app/clients` },
      { key: "entity-deals", path: `/orgs/${orgId}/app/deals` },
    ]);
  });

  test("derives entity targets from entities when navigation is absent and dedupes", () => {
    const orgId = seedUuid("spec-fallback-org", "org");
    const targets = resolveAppSpecReviewTargets(null, "spec-fallback-org", {
      version: 1,
      entities: [{ key: "projects" }, { key: "projects" }, { key: "billing" }],
    });
    expect(targets.map((t) => t.key)).toEqual(["dashboard", "entity-projects", "entity-billing"]);
    expect(targets[1]?.path).toBe(`/orgs/${orgId}/app/projects`);
  });

  test("captures every App Spec entity route even when navigation lists only a subset", () => {
    const orgId = seedUuid("spec-nav-subset-org", "org");
    const targets = resolveAppSpecReviewTargets(null, "spec-nav-subset-org", {
      specVersion: 1,
      app: { name: "Subset", tagline: "", timezone: "UTC", currency: "USD" },
      entities: [
        {
          key: "clients",
          name: "Client",
          pluralName: "Clients",
          titleField: "name",
          fields: [{ key: "name", label: "Name", type: "text" }],
          views: [],
        },
        {
          key: "deals",
          name: "Deal",
          pluralName: "Deals",
          titleField: "title",
          fields: [{ key: "title", label: "Title", type: "text" }],
          views: [],
        },
      ],
      rules: [],
      dashboards: [],
      navigation: [{ label: "Clients", entity: "clients" }],
    });
    expect(targets.map((t) => t.key)).toEqual(["dashboard", "entity-clients", "entity-deals"]);
    expect(targets[2]?.path).toBe(`/orgs/${orgId}/app/deals`);
  });

  test("reads app-spec/app.json from the worktree when spec is omitted; invalid/missing yields []", () => {
    const wt = join(process.env.BUILDER_DATA_DIR as string, "spec-wt");
    mkdirSync(join(wt, "app-spec"), { recursive: true });
    writeFileSync(join(wt, "app-spec", "app.json"), JSON.stringify(sampleSpec));
    const orgId = seedUuid("wt-spec-org", "org");
    const targets = resolveAppSpecReviewTargets(wt, "wt-spec-org", null);
    expect(targets[0]).toEqual({ key: "dashboard", path: `/orgs/${orgId}/app` });
    expect(targets.map((t) => t.key)).toEqual(["dashboard", "entity-clients", "entity-deals"]);

    writeFileSync(join(wt, "app-spec", "app.json"), "{broken");
    expect(resolveAppSpecReviewTargets(wt, "wt-spec-org", null)).toEqual([]);
    expect(resolveAppSpecReviewTargets(null, "wt-spec-org", null)).toEqual([]);
    expect(resolveAppSpecReviewTargets(null, "wt-spec-org", "not-an-object")).toEqual([]);
  });
});
