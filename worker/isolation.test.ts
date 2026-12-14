import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, enqueueJob, getDb, runMigrations } from "../lib/db";
import {
  appDatabaseUrl,
  appUrlFor,
  dbNameFor,
  envPrefixFor,
} from "../lib/provision";
import { allocatePorts } from "../lib/ports";
import { branchFor, ensureWorktree, worktreePathFor } from "../lib/git";
import { ledgerTotal, recordActual, reserveTokens } from "../lib/tokens";
import { listFeedback, submitFeedback } from "../lib/feedback";
import { recordVersion } from "./validate";
import {
  __resetPublishForTests,
  discardCandidate,
  previewEnvFor,
  publishVersion,
  releaseDirFor,
  stageCandidate,
  type PublishDeps,
} from "./publish";
import {
  isPortAllowedForOrg,
  resetRouteCacheForTests,
  resetRoutesForTests,
  resolveProxy,
  route,
  routeForRequest,
} from "./proxy";
import { captureScreenshot } from "./screenshots";

// Phase 2.2 organization isolation matrix: nine boundaries between two
// orgs (acme, globex). Hermetic: sqlite + BUILDER_DATA_DIR live under a
// pid-keyed tmpdir (same pattern as proxy-security/publish suites), all
// preview procs/builds stubbed, git worktrees come from a local fixture
// source repo (no network). Never touches data/builder.db.
//
// Coverage gaps (no helper to observe without live infra — noted per test):
// - provisionOrg/recordDataEnvironment need live Postgres; org rows are
//   seeded here through recordVersion (same organizations +
//   preview_environments code path) and pure helpers are asserted directly.
//   recordDataEnvironment itself is module-private (not exported).
// - Per-org Postgres databases (bop_org_*): without PG this suite asserts
//   name/URL distinctness + preview_data_environments bookkeeping scope.

process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-isolation-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-isolation-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  // Fresh DB file per test: session_token_ledger is append-only by trigger
  // (DELETE/UPDATE rejected), so row-deletes cannot reset it.
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  runMigrations();
  __resetPublishForTests();
  resetRoutesForTests();
  resetRouteCacheForTests();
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

/** One shared stubbed dep set so two orgs hold distinct ports. */
function sharedOkDeps(): PublishDeps {
  let nextPort = 5410;
  return {
    buildRelease: async (_worktree, versionId) => join("releases", String(versionId)),
    findPorts: async () => {
      nextPort += 2;
      return { apiPort: nextPort, webPort: nextPort + 1000 };
    },
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-iso-${process.pid}-${slug}`),
    // I-1: fake worktrees are not git repos — report HEAD == recorded SHA, clean tree.
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
  };
}

function orgId(slug: string): number {
  const row = getDb().prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as
    | { id: number }
    | undefined;
  if (!row) throw new Error(`missing org ${slug}`);
  return row.id;
}

function seedProjectWithSession(slug: string): { projectId: number; sessionId: number } {
  const db = getDb();
  const project = db
    .prepare("INSERT INTO customization_projects (organization_id, name) VALUES (?, ?) RETURNING id")
    .get(orgId(slug), `${slug}-project`) as { id: number };
  const session = db
    .prepare(
      "INSERT INTO customization_sessions (project_id, status, token_budget) VALUES (?, 'open', 100000) RETURNING id"
    )
    .get(project.id) as { id: number };
  return { projectId: project.id, sessionId: session.id };
}

function fakeBrowserFactory() {
  return async () => ({
    async newContext(_opts: unknown) {
      return {
        async newPage() {
          return {
            async goto(_url: string) {},
            async screenshot() {
              return Buffer.from(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
                "base64"
              );
            },
          };
        },
        async close() {},
      };
    },
    async close() {},
  });
}

describe("1. git branches/worktrees", () => {
  test("org/acme HEAD != org/globex HEAD after independent commits; worktree paths distinct", () => {
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    };
    const git = (args: string[], cwd: string): string =>
      execFileSync("git", args, { encoding: "utf8", cwd, env: gitEnv }).trim();
    // Local fixture source: no network, mirrors git.test.ts makeSource.
    const src = join(tmpdir(), `veyra-iso-src-${process.pid}`);
    rmSync(src, { recursive: true, force: true });
    mkdirSync(src, { recursive: true });
    git(["init", "-b", "feat/builder-prereqs"], src);
    git(["commit", "--allow-empty", "-m", "base"], src);
    const savedRepo = process.env.BUILDER_SOURCE_REPO;
    const savedRef = process.env.BUILDER_SOURCE_REF;
    process.env.BUILDER_SOURCE_REPO = src;
    delete process.env.BUILDER_SOURCE_REF;
    try {
      const a = ensureWorktree("acme");
      const b = ensureWorktree("globex");
      expect(a.branch).toBe(branchFor("acme"));
      expect(b.branch).toBe(branchFor("globex"));
      expect(a.branch).not.toBe(b.branch);
      // Worktree paths are namespaced per slug under data/worktrees/.
      expect(a.path).toBe(worktreePathFor("acme"));
      expect(b.path).toBe(worktreePathFor("globex"));
      expect(a.path).not.toBe(b.path);

      // Independent commits diverge the two org branches.
      writeFileSync(join(a.path, "acme.txt"), "acme-1\n", "utf8");
      git(["add", "acme.txt"], a.path);
      git(["commit", "-m", "acme work"], a.path);
      writeFileSync(join(b.path, "globex.txt"), "globex-1\n", "utf8");
      git(["add", "globex.txt"], b.path);
      git(["commit", "-m", "globex work"], b.path);

      const headA = git(["rev-parse", "HEAD"], a.path);
      const headB = git(["rev-parse", "HEAD"], b.path);
      expect(headA).not.toBe(headB);
      // The worktrees really are on their own branches.
      expect(git(["branch", "--show-current"], a.path)).toBe("org/acme");
      expect(git(["branch", "--show-current"], b.path)).toBe("org/globex");
      expect(existsSync(join(b.path, "acme.txt"))).toBe(false);
      expect(existsSync(join(a.path, "globex.txt"))).toBe(false);
    } finally {
      if (savedRepo === undefined) delete process.env.BUILDER_SOURCE_REPO;
      else process.env.BUILDER_SOURCE_REPO = savedRepo;
      if (savedRef === undefined) delete process.env.BUILDER_SOURCE_REF;
      else process.env.BUILDER_SOURCE_REF = savedRef;
      rmSync(src, { recursive: true, force: true });
    }
  });
});

describe("2. env vars", () => {
  test("preview env / app url / db name distinct per slug; no shared secret leakage", () => {
    const secrets: Record<string, string> = {
      BUILDER_PGPASSWORD: "owner-pg-secret",
      BUILDER_PGUSER: "owner-user",
      DATABASE_URL: "postgres://owner:secret@localhost:5440/owner",
      AWS_SECRET_ACCESS_KEY: "aws-owner-secret",
      MINIO_SECRET_KEY: "minio-owner-secret",
    };
    const saved = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(secrets)) {
      saved.set(k, process.env[k]);
      process.env[k] = v;
    }
    try {
      const a = previewEnvFor("acme", 5401, 6401);
      const b = previewEnvFor("globex", 5402, 6402);
      expect(a.DATABASE_URL).toBe(appDatabaseUrl(dbNameFor("acme")));
      expect(b.DATABASE_URL).toBe(appDatabaseUrl(dbNameFor("globex")));
      expect(a.DATABASE_URL).not.toBe(b.DATABASE_URL);
      expect(a.VEYRA_ENV_PREFIX).toBe(envPrefixFor("acme"));
      expect(b.VEYRA_ENV_PREFIX).toBe(envPrefixFor("globex"));
      expect(a.VEYRA_ENV_PREFIX).toBe("org-acme");
      expect(b.VEYRA_ENV_PREFIX).not.toBe(a.VEYRA_ENV_PREFIX);
      expect(appUrlFor("acme")).not.toBe(appUrlFor("globex"));
      expect(dbNameFor("acme")).not.toBe(dbNameFor("globex"));
      // Owner-side secrets never leak into either org's preview env.
      for (const env of [a, b]) {
        expect(env.BUILDER_PGPASSWORD).toBeUndefined();
        expect(env.BUILDER_PGUSER).toBeUndefined();
        expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
        expect(env.MINIO_SECRET_KEY).toBeUndefined();
      }
      // A DATABASE_URL set on the Builder never flows through either.
      expect(a.DATABASE_URL).not.toContain("owner");
      expect(b.DATABASE_URL).not.toContain("owner");
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("3. sqlite org data", () => {
  test("feedback / projects / sessions scoped by organization_id; A queries never return B rows", async () => {
    const deps = sharedOkDeps();
    await publishVersion(seedVersion("acme", SHA_A), deps);
    await publishVersion(seedVersion("globex", SHA_A), deps);
    seedProjectWithSession("acme");
    seedProjectWithSession("globex");
    const fa = submitFeedback({ slug: "acme", message: "acme note" });
    const fb = submitFeedback({ slug: "globex", message: "globex note" });
    expect(fa.id).not.toBe(fb.id);

    const db = getDb();
    const asOrg = (slug: string) =>
      db
        .prepare(
          `SELECT f.id FROM feedback_items f
           JOIN organizations o ON o.id = f.organization_id
           WHERE o.slug = ?`
        )
        .all(slug) as { id: number }[];
    expect(asOrg("acme").map((r) => r.id)).toEqual([fa.id]);
    expect(asOrg("globex").map((r) => r.id)).toEqual([fb.id]);

    const projectsA = db
      .prepare(
        `SELECT p.id FROM customization_projects p
         JOIN organizations o ON o.id = p.organization_id WHERE o.slug = 'acme'`
      )
      .all() as { id: number }[];
    const sessionsA = db
      .prepare(
        `SELECT s.id FROM customization_sessions s
         JOIN customization_projects p ON p.id = s.project_id
         JOIN organizations o ON o.id = p.organization_id WHERE o.slug = 'acme'`
      )
      .all() as { id: number }[];
    expect(projectsA).toHaveLength(1);
    expect(sessionsA).toHaveLength(1);
    // Cross-org join in the other direction finds nothing of A's.
    const leak = db
      .prepare(
        `SELECT f.id FROM feedback_items f
         JOIN organizations o ON o.id = f.organization_id
         WHERE o.slug = 'globex' AND f.id = ?`
      )
      .get(fa.id) as { id: number } | undefined;
    expect(leak).toBeUndefined();
    // listFeedback slug filter agrees.
    expect(listFeedback({ slug: "acme" }).map((r) => r.id)).toEqual([fa.id]);
    expect(listFeedback({ slug: "globex" }).map((r) => r.id)).toEqual([fb.id]);
  });
});

describe("4. preview databases", () => {
  test("db names/URLs distinct; bookkeeping rows scoped per org", () => {
    // NOTE gap: real per-org Postgres DBs need live PG (provisionDatabase);
    // unit scope covers the naming contract + preview_data_environments
    // bookkeeping rows, which is what the Builder itself observes.
    expect(dbNameFor("acme")).toBe("bop_org_acme");
    expect(dbNameFor("globex")).toBe("bop_org_globex");
    expect(appDatabaseUrl(dbNameFor("acme"))).not.toBe(appDatabaseUrl(dbNameFor("globex")));
    expect(appDatabaseUrl(dbNameFor("acme"))).toContain("bop_org_acme");

    const db = getDb();
    for (const slug of ["acme", "globex"]) {
      seedVersion(slug, SHA_A);
    }
    // recordDataEnvironment is module-private; mirror its bookkeeping insert
    // (organization_id, db_name) directly.
    for (const slug of ["acme", "globex"]) {
      db.prepare(
        "INSERT INTO preview_data_environments (organization_id, db_name, status) VALUES (?, ?, 'provisioned')"
      ).run(orgId(slug), dbNameFor(slug));
    }
    const forOrg = (slug: string) =>
      db
        .prepare(
          `SELECT d.db_name AS dbName FROM preview_data_environments d
           JOIN organizations o ON o.id = d.organization_id WHERE o.slug = ?`
        )
        .all(slug) as { dbName: string }[];
    expect(forOrg("acme").map((r) => r.dbName)).toEqual(["bop_org_acme"]);
    expect(forOrg("globex").map((r) => r.dbName)).toEqual(["bop_org_globex"]);
    // One org's row is invisible from the other's scoped query.
    const cross = db
      .prepare(
        `SELECT d.id FROM preview_data_environments d
         JOIN organizations o ON o.id = d.organization_id
         WHERE o.slug = 'globex' AND d.db_name = 'bop_org_acme'`
      )
      .get() as { id: number } | undefined;
    expect(cross).toBeUndefined();
  });
});

describe("5. screenshots/feedback attachments", () => {
  test("attachment rows resolve only through their own org's feedback; A never sees B's file", async () => {
    const deps = sharedOkDeps();
    await publishVersion(seedVersion("acme", SHA_A), deps);
    await publishVersion(seedVersion("globex", SHA_A), deps);
    const fa = submitFeedback({ slug: "acme", message: "shot me" });
    const fb = submitFeedback({ slug: "globex", message: "shot me too" });

    const pathA = await captureScreenshot(fa.id, { browserFactory: fakeBrowserFactory(), now: () => 1001 });
    const pathB = await captureScreenshot(fb.id, { browserFactory: fakeBrowserFactory(), now: () => 1002 });
    expect(pathA).not.toBe(pathB);
    expect(existsSync(pathA)).toBe(true);
    expect(existsSync(pathB)).toBe(true);

    const db = getDb();
    const attachmentsForOrg = (slug: string) =>
      db
        .prepare(
          `SELECT a.path AS path FROM feedback_attachments a
           JOIN feedback_items f ON f.id = a.feedback_id
           JOIN organizations o ON o.id = f.organization_id
           WHERE o.slug = ?`
        )
        .all(slug) as { path: string }[];
    expect(attachmentsForOrg("acme").map((r) => r.path)).toEqual([pathA]);
    expect(attachmentsForOrg("globex").map((r) => r.path)).toEqual([pathB]);
    // B's stored file is on disk but unreachable from A's scoped query.
    const rawB = readFileSync(pathB);
    expect(rawB.length).toBeGreaterThan(0);
    expect(attachmentsForOrg("acme").some((r) => r.path === pathB)).toBe(false);
    // NOTE gap: filenames are globally unique by feedback id
    // (fb-<id>-<stamp>.png under shared data/screenshots/), not
    // org-prefixed; isolation is enforced by the org-scoped join above,
    // not by path namespacing.
  });
});

describe("6. release dirs", () => {
  test("per-version web dirs distinct; v1 bytes identical after v2 rebuild", async () => {
    const markerDeps = (): PublishDeps => {
      let nextPort = 5510;
      return {
        buildRelease: async (_worktree, versionId) => {
          const dir = releaseDirFor(versionId);
          const web = join(dir, "web");
          mkdirSync(web, { recursive: true });
          writeFileSync(join(web, "index.html"), `<h1>version-${versionId}</h1>\n`, "utf8");
          return dir;
        },
        findPorts: async () => {
          nextPort += 2;
          return { apiPort: nextPort, webPort: nextPort + 1000 };
        },
        spawnPreview: async () => ({ stop: async () => {} }),
        waitReady: async () => {},
        worktreeFor: (slug) => join(tmpdir(), `wt-iso-rel-${process.pid}-${slug}`),
        // I-1: fake worktrees are not git repos — report HEAD == recorded SHA, clean tree.
        readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
      };
    };
    const deps = markerDeps();
    const v1 = seedVersion("acme", SHA_A);
    await publishVersion(v1, deps);
    const v1File = join(releaseDirFor(v1), "web", "index.html");
    const v1Bytes = readFileSync(v1File);
    expect(v1Bytes.toString()).toContain(`version-${v1}`);

    const v2 = seedVersion("acme", SHA_B);
    await publishVersion(v2, deps);
    // v2 rebuilt into its own dir; the live v1 bundle is byte-identical.
    expect(releaseDirFor(v2)).not.toBe(releaseDirFor(v1));
    expect(readFileSync(v1File)).toEqual(v1Bytes);
    expect(readFileSync(join(releaseDirFor(v2), "web", "index.html")).toString()).toContain(
      `version-${v2}`
    );

    // Another org's version lands in yet another distinct dir.
    const g1 = seedVersion("globex", SHA_A);
    await publishVersion(g1, deps);
    expect(releaseDirFor(g1)).not.toBe(releaseDirFor(v1));
    expect(releaseDirFor(g1)).not.toBe(releaseDirFor(v2));
  });
});

describe("7. agent sessions", () => {
  test("sessions/runs scoped per org; A session cannot drive B's run", () => {
    for (const slug of ["acme", "globex"]) seedVersion(slug, SHA_A);
    const a = seedProjectWithSession("acme");
    const b = seedProjectWithSession("globex");
    expect(a.sessionId).not.toBe(b.sessionId);
    const db = getDb();
    const runA = db
      .prepare("INSERT INTO agent_runs (session_id) VALUES (?) RETURNING id")
      .get(a.sessionId) as { id: number };
    const runB = db
      .prepare("INSERT INTO agent_runs (session_id) VALUES (?) RETURNING id")
      .get(b.sessionId) as { id: number };

    // Scoped lookup: B's run is invisible through A's session id.
    const scoped = (runId: number, sessionId: number) =>
      db
        .prepare("SELECT id FROM agent_runs WHERE id = ? AND session_id = ?")
        .get(runId, sessionId) as { id: number } | undefined;
    expect(scoped(runA.id, a.sessionId)).toBeDefined();
    expect(scoped(runB.id, a.sessionId)).toBeUndefined();
    expect(scoped(runA.id, b.sessionId)).toBeUndefined();

    // Usage charged against B's run lands only in B's session ledger.
    recordActual(runB.id, { input: 7, output: 3 });
    expect(ledgerTotal(b.sessionId)).toBe(10);
    expect(ledgerTotal(a.sessionId)).toBe(0);
    reserveTokens(a.sessionId, 50);
    expect(ledgerTotal(a.sessionId)).toBe(50);
    expect(ledgerTotal(b.sessionId)).toBe(10);
  });
});

describe("8. logs + token ledger", () => {
  test("ledger and jobs rows carry org/session; no cross-attribution", () => {
    for (const slug of ["acme", "globex"]) seedVersion(slug, SHA_A);
    const a = seedProjectWithSession("acme");
    const b = seedProjectWithSession("globex");
    reserveTokens(a.sessionId, 100);
    reserveTokens(b.sessionId, 200);
    const ja = enqueueJob("screenshot", { slug: "acme", sessionId: a.sessionId });
    const jb = enqueueJob("screenshot", { slug: "globex", sessionId: b.sessionId });
    expect(ja).not.toBe(jb);

    const db = getDb();
    const ledgerFor = (sessionId: number) =>
      db
        .prepare("SELECT id FROM session_token_ledger WHERE session_id = ?")
        .all(sessionId) as { id: number }[];
    expect(ledgerFor(a.sessionId)).toHaveLength(1);
    expect(ledgerFor(b.sessionId)).toHaveLength(1);
    const crossLedger = db
      .prepare(
        "SELECT id FROM session_token_ledger WHERE session_id = ? AND (input_tokens = 200 OR output_tokens = 200)"
      )
      .get(a.sessionId) as { id: number } | undefined;
    expect(crossLedger).toBeUndefined();

    const jobsFor = (slug: string) =>
      db
        .prepare("SELECT id FROM jobs WHERE json_extract(payload_json, '$.slug') = ?")
        .all(slug) as { id: number }[];
    expect(jobsFor("acme").map((r) => r.id)).toEqual([ja]);
    expect(jobsFor("globex").map((r) => r.id)).toEqual([jb]);
  });
});

describe("9. ports/routes", () => {
  test("distinct ports per org; host routes resolve distinctly; cross-org port rejected", async () => {
    const baseA = allocatePorts("acme", "preview");
    const baseB = allocatePorts("globex", "preview");
    expect(baseA.apiPort).not.toBe(baseB.apiPort);
    expect(baseA.webPort).not.toBe(baseB.webPort);

    const deps = sharedOkDeps();
    await publishVersion(seedVersion("acme", SHA_A), deps);
    await publishVersion(seedVersion("globex", SHA_A), deps);
    const targetA = route("org-acme.localhost");
    const targetB = route("org-globex.localhost");
    expect(targetA).not.toBeNull();
    expect(targetB).not.toBeNull();
    expect(targetA!.orgSlug).toBe("acme");
    expect(targetB!.orgSlug).toBe("globex");
    expect(targetA!.apiPort).not.toBe(targetB!.apiPort);
    expect(targetA!.webPort).not.toBe(targetB!.webPort);

    // Cross-org checks fail: neither org may use the other's ports.
    expect(isPortAllowedForOrg("acme", targetB!.apiPort)).toBe(false);
    expect(isPortAllowedForOrg("acme", targetB!.webPort)).toBe(false);
    expect(isPortAllowedForOrg("globex", targetA!.apiPort)).toBe(false);
    // ...while each org's own ports are allowed.
    expect(isPortAllowedForOrg("acme", targetA!.apiPort)).toBe(true);
    expect(isPortAllowedForOrg("globex", targetB!.webPort)).toBe(true);
  });
});

describe("10. candidate review-token routing", () => {
  test("org A candidate token never reaches A's ports from org B's host; no token means A's active", async () => {
    const deps = sharedOkDeps();
    const activeA = seedVersion("acme", SHA_A);
    await publishVersion(activeA, deps);
    const activeB = seedVersion("globex", SHA_A);
    await publishVersion(activeB, deps);
    const routeA = route("org-acme.localhost")!;
    const routeB = route("org-globex.localhost")!;
    expect(routeA.version).toBe(activeA);
    expect(routeB.version).toBe(activeB);

    // Real staging (build/spawn stubbed): candidate row + token + bound
    // ports, NO flip — A's active keeps serving the host.
    const candidateVersion = seedVersion("acme", SHA_B);
    const staged = await stageCandidate(candidateVersion, deps);
    expect(staged.reviewToken.length).toBeGreaterThan(0);
    expect(staged.apiPort).not.toBe(routeA.apiPort);
    expect(staged.webPort).not.toBe(routeA.webPort);
    expect(route("org-acme.localhost")?.version).toBe(activeA);

    const plain = (t: ReturnType<typeof routeForRequest>) => ({
      version: t?.version,
      orgSlug: t?.orgSlug,
      apiPort: t?.apiPort,
      webPort: t?.webPort,
    });

    // Correct token on the owning host ⇒ the candidate.
    expect(plain(routeForRequest("org-acme.localhost", staged.reviewToken))).toEqual({
      version: candidateVersion,
      orgSlug: "acme",
      apiPort: staged.apiPort,
      webPort: staged.webPort,
    });
    // Org A's token presented on org B's host ⇒ B's ACTIVE (never A's
    // candidate ports/version).
    expect(plain(routeForRequest("org-globex.localhost", staged.reviewToken))).toEqual({
      version: activeB,
      orgSlug: "globex",
      apiPort: routeB.apiPort,
      webPort: routeB.webPort,
    });
    // No token on A's host ⇒ A's active (candidate invisible).
    expect(plain(routeForRequest("org-acme.localhost"))).toEqual({
      version: activeA,
      orgSlug: "acme",
      apiPort: routeA.apiPort,
      webPort: routeA.webPort,
    });
    // A wrong token is equally invisible on both hosts.
    expect(routeForRequest("org-acme.localhost", "not-the-token")?.version).toBe(activeA);
    expect(routeForRequest("org-globex.localhost", "not-the-token")?.version).toBe(activeB);
    // The SSRF guard agrees: B may not use A's candidate ports.
    expect(isPortAllowedForOrg("globex", staged.apiPort)).toBe(false);
    expect(isPortAllowedForOrg("globex", staged.webPort)).toBe(false);
    expect(isPortAllowedForOrg("acme", staged.apiPort)).toBe(true);

    // Routing-level end to end: the upstream URL follows the same rule —
    // A's path with A's token goes to candidate ports; B's host with A's
    // token still goes to B's active ports.
    expect(resolveProxy("org-acme.localhost", "GET", "/", staged.reviewToken).upstreamUrl).toBe(
      `http://127.0.0.1:${staged.webPort}/`
    );
    expect(resolveProxy("org-acme.localhost", "GET", "/api/v1/x", staged.reviewToken).upstreamUrl).toBe(
      `http://127.0.0.1:${staged.apiPort}/api/v1/x`
    );
    expect(resolveProxy("org-globex.localhost", "GET", "/", staged.reviewToken).upstreamUrl).toBe(
      `http://127.0.0.1:${routeB.webPort}/`
    );
    expect(resolveProxy("org-acme.localhost", "GET", "/").upstreamUrl).toBe(
      `http://127.0.0.1:${routeA.webPort}/`
    );

    // After discard the token dies with the candidate: A's host falls
    // back to the active version even with the (now stale) token.
    await discardCandidate(candidateVersion);
    expect(routeForRequest("org-acme.localhost", staged.reviewToken)?.version).toBe(activeA);
    expect(routeForRequest("org-acme.localhost", staged.reviewToken)?.apiPort).toBe(routeA.apiPort);
  });
});
