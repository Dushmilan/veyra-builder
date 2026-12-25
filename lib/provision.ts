import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, type ClientConfig } from "pg";
import { getDb, runMigrations } from "./db";
import { assertValidSlug, ensureMirror, ensureWorktree, resolveSourceSha, sourceRef, veyraPath, worktreePathFor } from "./git";
import { allocatePorts } from "./ports";
import { recordProvisionedBaselineLineage } from "./baseline-evolution";

export interface DatabaseInfo {
  dbName: string;
  appUrl: string;
}

export interface ProvisionedOrg extends DatabaseInfo {
  slug: string;
  worktree: string;
  branch: string;
  apiPort: number;
  webPort: number;
  envFile: string;
  databaseUrl: string;
}

/** Per-org database name: bop_org_<slug> (dashes become underscores). */
export function dbNameFor(slug: string): string {
  return `bop_org_${slug.replace(/-/g, "_")}`;
}

/** Public base URL of the org environment. */
export function appUrlFor(slug: string): string {
  return `http://org-${slug}.localhost`;
}

/** VEYRA_ENV_PREFIX namespace so one shared Redis/S3 backend serves isolated envs. */
export function envPrefixFor(slug: string): string {
  return `org-${slug}`;
}

function pgHost(): string {
  return process.env.BUILDER_PGHOST ?? "localhost";
}

function pgPort(): number {
  return Number(process.env.BUILDER_PGPORT ?? 5440);
}

function pgOwnerUser(): string {
  return process.env.BUILDER_PGUSER ?? "builder";
}

function pgOwnerPassword(): string {
  return process.env.BUILDER_PGPASSWORD ?? "builder";
}

function appDbUser(): string {
  return process.env.BUILDER_APP_DB_USER ?? "bop_app";
}

function appDbPassword(): string {
  return process.env.BUILDER_APP_DB_PASSWORD ?? "devpassword";
}

/** Quote a PG identifier (dbName is slug-derived, but never interpolate raw). */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Owner-connection config for admin work and VEYRA migrations. */
function ownerConfig(database: string): ClientConfig {
  return {
    host: pgHost(),
    port: pgPort(),
    user: pgOwnerUser(),
    password: pgOwnerPassword(),
    database,
  };
}

/** Runtime DATABASE_URL for the org backend (non-superuser app role). */
export function appDatabaseUrl(dbName: string): string {
  return `postgres://${encodeURIComponent(appDbUser())}:${encodeURIComponent(appDbPassword())}@${pgHost()}:${pgPort()}/${dbName}`;
}

export function redisUrl(): string {
  const host = process.env.BUILDER_REDIS_HOST ?? "localhost";
  const port = process.env.BUILDER_REDIS_PORT ?? "6385";
  return `redis://${host}:${port}`;
}

/**
 * Resolve the VEYRA checkout anchor for SQL assets: prefer the org
 * worktree (what the env will actually run) and fall back to VEYRA_PATH.
 */
function veyraAnchor(slug: string): string {
  const worktree = worktreePathFor(slug);
  if (existsSync(join(worktree, "backend", "migrations"))) return worktree;
  return veyraPath();
}

/**
 * Apply deploy/postgres/init/001-app-role.sql connected to the org DB so
 * current_database() grants, schema USAGE and default privileges land in
 * the right database (CREATE DATABASE copies schema but not GRANTs —
 * the template-copy ACL gap). Falls back to an inline equivalent when the
 * file is absent (e.g. fixture checkouts in tests of downstream tasks).
 */
async function applyAppRole(client: Client, anchor: string): Promise<void> {
  const initPath = join(anchor, "deploy", "postgres", "init", "001-app-role.sql");
  if (existsSync(initPath)) {
    await client.query(readFileSync(initPath, "utf8"));
    return;
  }
  await client.query(`DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLiteral(appDbUser())}) THEN
    CREATE ROLE ${quoteIdent(appDbUser())} LOGIN PASSWORD ${quoteLiteral(appDbPassword())}
      NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT;
  END IF;
END
$$;`);
  await client.query(`GRANT CONNECT ON DATABASE ${quoteIdent(client.database ?? "")} TO ${quoteIdent(appDbUser())}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${quoteIdent(appDbUser())}`);
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${quoteIdent(appDbUser())}`
  );
  await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${quoteIdent(appDbUser())}`);
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Run pending VEYRA *.up.sql migrations as the owner, tracking state in the
 * golang-migrate single-row layout (`schema_migrations` holds exactly one
 * row: the highest applied version + dirty flag) so a later
 * `go run ./cmd/migrate up` in the worktree reports no change instead of
 * re-applying. A DB left in the older multi-row layout is collapsed to the
 * single-row form once its migrations are verified complete.
 */
async function applyVeyraMigrations(client: Client, anchor: string): Promise<void> {
  const dir = process.env.VEYRA_MIGRATIONS_DIR ?? join(anchor, "backend", "migrations");
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => /^\d+_.*\.up\.sql$/.test(f))
        .sort((a, b) => versionOf(a) - versionOf(b) || (a < b ? -1 : 1))
    : [];
  await client.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version bigint PRIMARY KEY, dirty boolean NOT NULL)"
  );
  const rows = (await client.query("SELECT version, dirty FROM schema_migrations")).rows as {
    version: string;
    dirty: boolean;
  }[];
  const dirty = rows.find((r) => r.dirty);
  if (dirty) {
    throw new Error(
      `veyra migrations for ${client.database} are dirty at version ${dirty.version}; repair manually before re-provisioning`
    );
  }
  const versions = rows.map((r) => Number(r.version));
  // Single-row layout (golang-migrate): everything at or below the recorded
  // version is applied. Multi-row layout (legacy): the set is authoritative.
  const singleRow = rows.length <= 1;
  const current = versions.length > 0 ? Math.max(...versions) : 0;
  const appliedSet = new Set(versions);
  const pending = singleRow
    ? files.filter((f) => versionOf(f) > current)
    : files.filter((f) => !appliedSet.has(versionOf(f)));
  for (const file of pending) {
    const version = versionOf(file);
    const sql = readFileSync(join(dir, file), "utf8");
    await client.query("DELETE FROM schema_migrations");
    await client.query("INSERT INTO schema_migrations (version, dirty) VALUES ($1, true)", [version]);
    try {
      if (sql.trim().length > 0) await client.query(sql);
    } catch (err) {
      throw new Error(
        `veyra migration ${file} failed on ${client.database}: ${(err as Error).message} (left dirty)`
      );
    }
    await client.query("UPDATE schema_migrations SET dirty = false WHERE version = $1", [version]);
  }
  // Collapse any legacy multi-row bookkeeping to the single-row form.
  const remaining = (await client.query("SELECT version FROM schema_migrations")).rows as {
    version: string;
  }[];
  if (remaining.length !== 1) {
    const appliedVersions = new Set(remaining.map((r) => Number(r.version)));
    for (const f of pending) appliedVersions.add(versionOf(f));
    const max = appliedVersions.size > 0 ? Math.max(...appliedVersions) : 0;
    await client.query("DELETE FROM schema_migrations");
    if (files.length > 0 || max > 0) {
      await client.query("INSERT INTO schema_migrations (version, dirty) VALUES ($1, false)", [max]);
    }
  }
}

function versionOf(file: string): number {
  return Number(file.split("_")[0]);
}

function recordDataEnvironment(slug: string, dbName: string): void {
  const db = getDb();
  let org = db.prepare("SELECT id, baseline_sha AS baselineSha FROM organizations WHERE slug = ?").get(slug) as
    | { id: number; baselineSha: string | null }
    | undefined;
  if (!org) {
    org = db
      .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
      .get(slug, slug) as { id: number; baselineSha: string | null };
  }
  // Pin the source SHA at creation; never overwrite — existing orgs stay
  // on their original baseline even as the mirror advances.
  if (!org.baselineSha) {
    try {
      const sha = resolveSourceSha(ensureMirror());
      db.prepare("UPDATE organizations SET baseline_sha = ?, baseline_ref = ? WHERE id = ?").run(
        sha,
        sourceRef(),
        org.id
      );
    } catch {
      // Mirror without the ref (fixture mirrors in tests): leave NULL.
    }
  }
  const existing = db
    .prepare("SELECT id FROM preview_data_environments WHERE organization_id = ? AND db_name = ?")
    .get(org.id, dbName);
  if (!existing) {
    db.prepare(
      "INSERT INTO preview_data_environments (organization_id, db_name, status) VALUES (?, ?, 'provisioned')"
    ).run(org.id, dbName);
  }
}

/**
 * Provision the per-org Postgres database. Idempotent: an existing database
 * whose VEYRA migrations are fully applied is returned as-is; a database
 * left half-migrated by a crashed run is completed in place.
 */
export async function provisionDatabase(slug: string): Promise<DatabaseInfo> {
  assertValidSlug(slug);
  runMigrations();
  const dbName = dbNameFor(slug);
  const anchor = veyraAnchor(slug);

  const admin = new Client(ownerConfig("postgres"));
  await admin.connect();
  try {
    const found = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (found.rowCount === 0) {
      try {
        await admin.query(`CREATE DATABASE ${quoteIdent(dbName)} TEMPLATE template0`);
      } catch (err) {
        // Lost a CREATE race with another provisioner: the database now
        // exists, so provisioning continues against it (42P04 duplicate_database).
        if ((err as { code?: string } | null)?.code !== "42P04") throw err;
      }
    }
  } finally {
    await admin.end();
  }

  const owner = new Client(ownerConfig(dbName));
  await owner.connect();
  try {
    await applyAppRole(owner, anchor);
    await applyVeyraMigrations(owner, anchor);
  } finally {
    await owner.end();
  }

  recordDataEnvironment(slug, dbName);
  return { dbName, appUrl: appUrlFor(slug) };
}

/**
 * Apply the app role + pending VEYRA migrations to an EXISTING database
 * (production deploys): the release path provisions `bop_prod_<slug>`
 * bare (`CREATE DATABASE` only), so schema + app-role grants land here,
 * anchored at the checkout being shipped (its `backend/migrations` are
 * the code under release).
 */
export async function applyMigrationsToDatabase(dbName: string, anchor: string): Promise<void> {
  const owner = new Client(ownerConfig(dbName));
  await owner.connect();
  try {
    await applyAppRole(owner, anchor);
    await applyVeyraMigrations(owner, anchor);
  } finally {
    await owner.end();
  }
}

function escapeEnvValue(value: string): string {
  if (/^[A-Za-z0-9_@+./:=~-]+$/.test(value) && value.length > 0) return value;
  return JSON.stringify(value);
}

/** Write KEY=value lines to <worktree>/.env; returns the file path. */
export function writeEnvFile(worktree: string, vars: Record<string, string>): string {
  mkdirSync(worktree, { recursive: true });
  const body = Object.keys(vars)
    .sort()
    .map((k) => `${k}=${escapeEnvValue(vars[k])}`)
    .join("\n");
  const path = join(worktree, ".env");
  writeFileSync(path, `${body}\n`, "utf8");
  return path;
}

/**
 * Full per-org provisioning: bare mirror, worktree, database + VEYRA
 * migrations, port allocation, env file. Idempotent: re-provisioning the
 * same slug returns the same database, worktree and ports.
 */
export async function provisionOrg(slug: string, kind = "preview"): Promise<ProvisionedOrg> {
  assertValidSlug(slug);
  runMigrations();
  const { path: worktree, branch, baselineCommit } = ensureWorktree(slug);
  const { dbName, appUrl } = await provisionDatabase(slug);
  const { apiPort, webPort } = allocatePorts(slug, kind);
  const databaseUrl = appDatabaseUrl(dbName);
  const envFile = writeEnvFile(worktree, {
    API_URL: `http://localhost:${apiPort}`,
    APP_BASE_URL: appUrl,
    DATABASE_URL: databaseUrl,
    PORT: String(apiPort),
    REDIS_URL: redisUrl(),
    VEYRA_ENV_PREFIX: envPrefixFor(slug),
    WEB_PORT: String(webPort),
  });
  try {
    const org = getDb()
      .prepare("SELECT id FROM organizations WHERE slug = ?")
      .get(slug) as { id: number } | undefined;
    recordProvisionedBaselineLineage({
      slug,
      organizationId: org?.id ?? null,
      baselineCommit,
    });
  } catch {
    // Baseline lineage is traceability metadata; provisioning must not fail
    // because the builder DB is unavailable or git metadata is missing.
  }
  return { slug, dbName, appUrl, worktree, branch, apiPort, webPort, envFile, databaseUrl };
}

/** Absolute path of the org worktree (used by downstream tasks). */
export function worktreeDir(slug: string): string {
  assertValidSlug(slug);
  return worktreePathFor(slug);
}
