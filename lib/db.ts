import Database from "better-sqlite3";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

let db: Database.Database | null = null;

export function dbPath(): string {
  return process.env.BUILDER_DB_PATH ?? join(process.cwd(), "data", "builder.db");
}

export function migrationsDir(): string {
  return process.env.BUILDER_MIGRATIONS_DIR ?? join(process.cwd(), "migrations");
}

/** Open (or return the cached) SQLite handle. Enables FK enforcement. */
export function getDb(): Database.Database {
  if (db) return db;
  const path = dbPath();
  // better-sqlite3 does not create missing parent dirs, and data/ is
  // gitignored (never cloned) — ensure it exists for fresh checkouts.
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // Proxy + Builder share this file (feedback writes vs job writes).
  // Without a busy timeout the second writer hits SQLITE_BUSY instantly.
  db.pragma("busy_timeout = 5000");
  return db;
}

/** Apply forward-only migrations in filename order. Idempotent. */
export function runMigrations(target: Database.Database = getDb()): void {
  target.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);
  const applied = new Set(
    target.prepare("SELECT name FROM schema_migrations").all().map((r) => (r as { name: string }).name)
  );
  const files = readdirSync(migrationsDir())
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(migrationsDir(), file), "utf8");
    target.exec(sql);
    target.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(file);
  }
}

/** Close the cached handle (mainly for tests). */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/** Persist a worker job and return its id. */
export function enqueueJob(kind: string, payload: unknown): number {
  const row = getDb()
    .prepare("INSERT INTO jobs (kind, payload_json) VALUES (?, ?) RETURNING id")
    .get(kind, JSON.stringify(payload ?? {})) as { id: number };
  return row.id;
}
