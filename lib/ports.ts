import { getDb, runMigrations } from "./db";

export interface AllocatedPorts {
  apiPort: number;
  webPort: number;
}

export function apiPortBase(): number {
  return Number(process.env.BUILDER_API_PORT_BASE ?? 8200);
}

export function webPortBase(): number {
  return Number(process.env.BUILDER_WEB_PORT_BASE ?? 3200);
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "SQLITE_CONSTRAINT_UNIQUE";
}

/**
 * Allocate (or return the existing) per-org port pair for a given kind.
 * Idempotent per (slug, kind): repeat calls return the stored pair.
 * The UNIQUE indexes on api_port/web_port guard racing allocators, which
 * retry with the next free offset on SQLITE_CONSTRAINT_UNIQUE.
 */
export function allocatePorts(slug: string, kind = "preview"): AllocatedPorts {
  runMigrations();
  const db = getDb();
  const existing = db
    .prepare(
      "SELECT api_port AS apiPort, web_port AS webPort FROM org_ports WHERE slug = ? AND kind = ?"
    )
    .get(slug, kind) as AllocatedPorts | undefined;
  if (existing) return { apiPort: existing.apiPort, webPort: existing.webPort };

  for (let n = 0; n < 10000; n++) {
    const apiPort = apiPortBase() + n;
    const webPort = webPortBase() + n;
    try {
      db.prepare(
        "INSERT INTO org_ports (slug, kind, api_port, web_port) VALUES (?, ?, ?, ?)"
      ).run(slug, kind, apiPort, webPort);
      return { apiPort, webPort };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Lost a race (or the offset is taken): try the next pair.
    }
  }
  throw new Error(`port pool exhausted for slug ${JSON.stringify(slug)} kind ${JSON.stringify(kind)}`);
}
