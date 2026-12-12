diff --git a/worker/publish.test.ts b/worker/publish.test.ts
index db1b848..3f7430c 100644
--- a/worker/publish.test.ts
+++ b/worker/publish.test.ts
@@ -1,18 +1,18 @@
 import { describe, expect, test, beforeAll, beforeEach, vi } from "vitest";
 import { tmpdir } from "node:os";
 import { join } from "node:path";
 import { existsSync, lstatSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
 import { closeDb, getDb, runMigrations } from "../lib/db";
 import { lockfileHash, sharedDepsDirFor } from "../lib/deps";
 import { appDatabaseUrl, dbNameFor } from "../lib/provision";
-import { recordVersion } from "./validate";
+import { checkMigrations, recordVersion } from "./validate";
 import {
   buildEnvExtra,
   buildHomeDir,
   buildRelease,
   previewEnvFor,
   publishVersion,
   stageWebRelease,
   __resetPublishForTests,
   type PublishDeps,
 } from "./publish";
@@ -220,20 +220,74 @@ describe("atomic publish", () => {
     expect(target?.apiPort).toBe(4511);
     expect(target?.webPort).toBe(4521);
     const row = getDb()
       .prepare("SELECT api_port, web_port FROM preview_versions WHERE id = ?")
       .get(v1) as { api_port: number; web_port: number };
     expect(row.api_port).toBe(4511);
     expect(row.web_port).toBe(4521);
   });
 });
 
+describe("destructive-override publish gate", () => {
+  const SHA_C = "c".repeat(40);
+  const SHA_D = "d".repeat(40);
+
+  function seedOverrideVersion(slug: string, sha: string, reason: string): number {
+    const check = checkMigrations([
+      {
+        path: "backend/migrations/0009_rebuild.sql",
+        sql: `-- veyra-allow-destructive: ${reason}\nDROP TABLE legacy;\n`,
+      },
+    ]);
+    expect(check.ok).toBe(true);
+    return recordVersion({
+      slug,
+      commitSha: sha,
+      result: { ok: true, checks: [check], buildLog: check.output },
+    });
+  }
+
+  test("override-blocks-autopublish: override version refused without opt-in", async () => {
+    const v = seedOverrideVersion("ovr-block", SHA_C, "tenant split rebuild");
+    let built = 0;
+    await expect(
+      publishVersion(
+        v,
+        okDeps({
+          buildRelease: async () => {
+            built += 1;
+            return "x";
+          },
+        })
+      )
+    ).rejects.toThrow(/tenant split rebuild/);
+    await expect(
+      publishVersion(v, okDeps())
+    ).rejects.toThrow(/human must review/);
+    // Refusal happens before any build work.
+    expect(built).toBe(0);
+  });
+
+  test("override-publishes-with-opt-in: explicit flag publishes", async () => {
+    const v = seedOverrideVersion("ovr-optin", SHA_D, "tenant split rebuild");
+    const res = await publishVersion(v, okDeps({ allowDestructiveOverride: true }));
+    expect(res.apiPort).toBeGreaterThan(0);
+    expect(route("org-ovr-optin.localhost")?.version).toBe(v);
+  });
+
+  test("plain versions publish without the opt-in", async () => {
+    const v = seedVersion("ovr-plain", SHA_C);
+    const res = await publishVersion(v, okDeps());
+    expect(res.apiPort).toBeGreaterThan(0);
+  });
+});
+
 describe("proxy routing", () => {
   test("route resolves with and without an explicit port", async () => {
     const v1 = seedVersion("acme", SHA_A);
     await publishVersion(v1, okDeps());
     expect(route("org-acme.localhost")?.version).toBe(v1);
     expect(route("org-acme.localhost:4000")?.version).toBe(v1);
     expect(route("unknown.localhost")).toBeNull();
   });
 
   test("X-Forwarded-Host preserves host:port (SameOriginWithTrust compares host+port)", async () => {
diff --git a/worker/publish.ts b/worker/publish.ts
index f00e23e..2e92f52 100644
--- a/worker/publish.ts
+++ b/worker/publish.ts
@@ -15,20 +15,21 @@ import { dataDir, worktreePathFor } from "../lib/git";
 import { allocatePorts } from "../lib/ports";
 import {
   isPortFree,
   spawnPreviewProc,
   waitForReadyz,
   type PreviewProc,
   type Stoppable,
 } from "../lib/process";
 import { appDatabaseUrl, dbNameFor, envPrefixFor, redisUrl } from "../lib/provision";
 import { updateRoute } from "./proxy";
+import { destructiveOverrideOf } from "./validate";
 
 /**
  * Task 6 atomic preview publish.
  *
  * Flow per version: `buildRelease` (go build + next build with the
  * per-version API_URL baked in — Next bakes it into
  * `.next/routes-manifest.json`, so a rebuild per version is expected, not
  * a bug) → start api+web procs on the next free ports → poll
  * `/api/v1/readyz` (PG + Redis + clean migrations) → flip `is_active` in
  * SQLite AND the in-memory route → stop the previous version's procs.
@@ -365,20 +366,27 @@ function defaultSpawnPreview(kind: "api" | "web", opts: SpawnPreviewOpts): Previ
     env: { ...opts.env, PORT: String(opts.webPort) },
   });
 }
 
 export interface PublishDeps {
   buildRelease?: (worktree: string, versionId: number) => Promise<string>;
   worktreeFor?: (slug: string) => string;
   findPorts?: (slug: string) => Promise<VersionPorts>;
   spawnPreview?: SpawnPreviewFn;
   waitReady?: (url: string) => Promise<void>;
+  /**
+   * Human opt-in for versions whose validation passed via an explicit
+   * destructive-migration override. Default false: auto-publish refuses.
+   * A caller passing true asserts a human reviewed the override reason
+   * recorded on the version's validation_result.
+   */
+  allowDestructiveOverride?: boolean;
 }
 
 export interface PublishResult {
   releaseDir: string;
   apiPort: number;
   webPort: number;
 }
 
 /** Live procs keyed by version id; publish stops the previous entry post-flip. */
 const running = new Map<number, { api: Stoppable; web: Stoppable }>();
@@ -413,59 +421,100 @@ function flipActiveVersion(ctx: VersionContext, ports: VersionPorts): { previous
     db.prepare("UPDATE preview_versions SET is_active = 0 WHERE environment_id = ?").run(ctx.envId);
     const res = db
       .prepare("UPDATE preview_versions SET is_active = 1, api_port = ?, web_port = ? WHERE id = ?")
       .run(ports.apiPort, ports.webPort, ctx.versionId);
     if (res.changes !== 1) throw new Error(`cannot activate preview version ${ctx.versionId}`);
   });
   tx();
   return { previous: prev && prev.id !== ctx.versionId ? prev.id : null };
 }
 
+/**
+ * Read the recorded validation_result for one version and return the
+ * destructive-override reason when its migration-safety gate passed via
+ * explicit override, else null. Legacy/unparseable rows yield null.
+ */
+export function destructiveOverrideForVersion(versionId: number): string | null {
+  runMigrations();
+  const row = getDb()
+    .prepare("SELECT validation_result FROM preview_versions WHERE id = ?")
+    .get(versionId) as { validation_result?: string | null } | undefined;
+  if (!row?.validation_result) return null;
+  try {
+    return destructiveOverrideOf(JSON.parse(row.validation_result as string) as {
+      checks?: { name: string; destructiveOverride?: string }[];
+    });
+  } catch {
+    return null;
+  }
+}
+
+/**
+ * Refuse auto-publish of override versions: throws naming the recorded
+ * reason and the human step, unless the caller explicitly opted in.
+ */
+export function assertNoPendingDestructiveOverride(versionId: number, allowed: boolean): void {
+  if (allowed) return;
+  const reason = destructiveOverrideForVersion(versionId);
+  if (reason !== null) {
+    throw new Error(
+      `refusing auto-publish of version ${versionId}: validation passed with an explicit destructive-migration override (${reason}) — a human must review the migration and re-run publish with allowDestructiveOverride: true`
+    );
+  }
+}
+
 /**
  * Atomically publish one validated version: build → start on next free
  * ports → readyz → flip route → stop old procs. Failed builds, failed
  * starts, and failed readyz all throw with the previous version still
  * serving (new procs are torn down, the route is untouched).
  *
  * Same-env publishes serialize on a per-environment lock: an overlapping
  * second publish waits for the first to finish (flip or throw) instead
  * of racing it, so procs are never orphaned or stopped out from under
  * the live route.
+ *
+ * Versions whose validation passed via an explicit destructive-migration
+ * override are refused here unless deps.allowDestructiveOverride is true.
  */
 export async function publishVersion(
   versionId: number,
   deps: PublishDeps = {}
 ): Promise<PublishResult> {
   runMigrations();
   const ctx = getVersionContext(versionId);
+  // Destructive-override enforcement (Phase 4.2 fix): a version whose
+  // validation passed via an explicit migration override never auto-
+  // publishes. Checked before taking the env lock so a refusal costs
+  // nothing and cannot wedge concurrent publishes.
+  assertNoPendingDestructiveOverride(versionId, deps.allowDestructiveOverride === true);
   const prior = publishLocks.get(ctx.envId) ?? Promise.resolve();
   let releaseLock!: () => void;
   const current = new Promise<void>((resolve) => {
     releaseLock = resolve;
   });
   // The tail resolves only after this publish releases the lock, so the
   // next waiter chains behind us. Tails never reject (release is
   // unconditional in `finally`), so waiters cannot inherit a failure.
   const tail = prior.then(() => current);
   publishLocks.set(ctx.envId, tail);
   try {
     await prior;
     return await runPublish(ctx, versionId, deps);
   } finally {
     releaseLock();
     if (publishLocks.get(ctx.envId) === tail) publishLocks.delete(ctx.envId);
   }
 }
 
 /** Publish body: runs under the caller's per-environment lock. */
-async function runPublish(
-  ctx: VersionContext,
+async function runPublish(  ctx: VersionContext,
   versionId: number,
   deps: PublishDeps
 ): Promise<PublishResult> {
   const worktree = (deps.worktreeFor ?? worktreePathFor)(ctx.slug);
   const ports = await (deps.findPorts ?? findVersionPorts)(ctx.slug);
 
   const build = deps.buildRelease ?? ((wt, v) => buildRelease(wt, v, { apiPort: ports.apiPort }));
   const releaseDir = await build(worktree, versionId);
 
   const spawn = deps.spawnPreview ?? defaultSpawnPreview;
diff --git a/worker/validate.ts b/worker/validate.ts
index 43ff208..ec96ce3 100644
--- a/worker/validate.ts
+++ b/worker/validate.ts
@@ -18,20 +18,28 @@ import { dataDir, ensureMirror } from "../lib/git";
  *
  * Validation never runs in the agent worktree: `validateCommit` checks out
  * the SHA detached under `data/validate/<sha>/` with the Builder's own
  * environment (never the agent sandbox env from worker/agent.ts).
  */
 
 export interface CheckResult {
   name: string;
   ok: boolean;
   output: string;
+  /**
+   * Set by the migration-safety gate when it passed via an explicit
+   * `-- veyra-allow-destructive: <reason>` override. Machine-readable
+   * enforcement hook: publish refuses auto-publish while this is set
+   * (audit-echo in output alone is not enforcement). Survives the
+   * validation_result JSON round-trip through recordVersion.
+   */
+  destructiveOverride?: string;
 }
 
 export interface ValidationResult {
   ok: boolean;
   checks: CheckResult[];
   buildLog: string;
 }
 
 /** Runs one toolchain command in `cwd`; injectable so tests skip the toolchain. */
 export type RunCheck = (
@@ -169,33 +177,68 @@ export interface NewMigrationFile {
  * carries an explicit `-- veyra-allow-destructive: <reason>` override
  * (auditable in the diff; echoed into the output). Tenancy
  * (organization_id) is enforced regardless of the override.
  */
 export function checkMigrations(files: NewMigrationFile[]): CheckResult {
   if (files.length === 0) {
     return { name: "migration-safety", ok: true, output: "no new migration files" };
   }
   const notes: string[] = [];
   let ok = true;
+  let override: string | null = null;
   for (const f of files) {
     const res = checkMigrationSafety(f.sql, f.path);
     if (!res.ok) {
       ok = false;
       for (const v of res.violations) notes.push(`- [${v.rule}] ${v.message}`);
     } else if (res.overrideReason !== null) {
       // Auditable pass: the override and its reason stay in the log.
+      // The machine-readable flag below is what publish enforces on.
+      override = res.overrideReason;
       notes.push(`- ${f.path}: PASS with explicit override (${res.overrideReason})`);
+      notes.push(
+        `requires-human-approval: destructive-override (${res.overrideReason})`
+      );
     } else {
       notes.push(`- ${f.path}: additive-only PASS`);
     }
   }
-  return { name: "migration-safety", ok, output: notes.join("\n") };
+  const check: CheckResult = { name: "migration-safety", ok, output: notes.join("\n") };
+  // Last override wins for the message; any override blocks auto-publish.
+  if (ok && override !== null) check.destructiveOverride = override;
+  return check;
+}
+
+/**
+ * Machine-readable destructive-override flag from a recorded validation
+ * result (the shape recordVersion persists: `{ ok, checks }`). Returns the
+ * override reason when the migration-safety gate passed via explicit
+ * override, else null. Unparseable/legacy rows yield null (they predate
+ * the flag and were gated without it).
+ */
+export function destructiveOverrideOf(
+  validation: { checks?: Pick<CheckResult, "name" | "destructiveOverride">[] } | null | undefined
+): string | null {
+  try {
+    for (const c of validation?.checks ?? []) {
+      if (
+        c?.name === "migration-safety" &&
+        typeof c.destructiveOverride === "string" &&
+        c.destructiveOverride.length > 0
+      ) {
+        return c.destructiveOverride;
+      }
+    }
+  } catch {
+    return null;
+  }
+  return null;
 }
 
 /** Absolute path of the Builder-owned clean checkout for one SHA. */
 export function validateWorktreeDir(sha: string): string {
   assertValidSha(sha);
   return join(dataDir(), "validate", sha);
 }
 
 function gitHead(cwd: string): string | null {
   try {
