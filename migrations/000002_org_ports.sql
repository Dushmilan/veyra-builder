-- Per-org port allocations for preview/prod environments.
-- The UNIQUE indexes make concurrent allocation safe: losers of a race get
-- SQLITE_CONSTRAINT_UNIQUE and retry with the next free offset.

CREATE TABLE IF NOT EXISTS org_ports (
  slug TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'preview',
  api_port INTEGER NOT NULL,
  web_port INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (slug, kind)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_ports_api_port ON org_ports(api_port);
CREATE UNIQUE INDEX IF NOT EXISTS idx_org_ports_web_port ON org_ports(web_port);
