import type Database from "better-sqlite3";

/**
 * SQLite immediate transaction helper for check-then-claim guards. Plain
 * `db.transaction` defers to SQLite's default transaction mode; R-006
 * checkpoint/claim and ledger write boundaries require explicit
 * `BEGIN IMMEDIATE` to serialize writers and close TOCTOU windows.
 */
export function withImmediateTransaction<T>(
  db: Database.Database,
  fn: () => T,
): T {
  if (db.inTransaction) {
    return db.transaction(fn)();
  }
  return db.transaction(fn).immediate();
}
