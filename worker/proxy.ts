import { getDb, runMigrations } from "../lib/db";

/**
 * Task 6 preview proxy routing (Task 6).
 *
 * The Builder fronts every preview host (`org-<slug>.localhost`) and
 * reverse-proxies to the currently active version's procs:
 * `/api/*` → the Go API proc, everything else → the `next start` proc.
 *
 * Correctness points the reviewer checks:
 * - `X-Forwarded-Host` preserves `host:port` (VEYRA's SameOriginWithTrust
 *   compares host+port — forwarding a bare host breaks all mutations).
 * - `POST /__veyra/feedback` is intercepted and handled in the Builder
 *   (stamped with org+version into `feedback_items`); it is NEVER proxied
 *   to the preview proc.
 * - SSE/event-stream responses stream through without buffering.
 */

export interface RouteTarget {
  /** Normalized preview host, e.g. `org-acme.localhost` (no port). */
  host: string;
  orgSlug: string;
  /** Active preview_versions.id — the field Task 9-10 join against. */
  version: number;
  apiPort: number;
  webPort: number;
}

/** In-memory mirror of the live route, flipped by publishVersion. */
const liveRoutes = new Map<string, RouteTarget>();

/** Normalize an incoming Host header for lookup: lowercase, strip :port. */
export function normalizeHost(hostHeader: string): string {
  const host = hostHeader.trim().toLowerCase();
  const idx = host.lastIndexOf(":");
  if (idx > 0 && /^\d+$/.test(host.slice(idx + 1))) return host.slice(0, idx);
  return host;
}

/**
 * The value forwarded as `X-Forwarded-Host`: the Host header verbatim so
 * `host:port` survives. Never derive this from a parsed hostname (which
 * drops the port) — that breaks SameOriginWithTrust on every mutation.
 */
export function forwardedHost(hostHeader: string): string {
  return hostHeader.trim();
}

/** Outbound proxy headers for one incoming Host header value. */
export function proxyHeadersFor(hostHeader: string): Record<string, string> {
  return {
    "X-Forwarded-Host": forwardedHost(hostHeader),
    "X-Forwarded-Proto": "http",
  };
}

/** Publish flips both SQLite (`is_active`) and this in-memory entry. */
export function updateRoute(target: RouteTarget): void {
  liveRoutes.set(target.host, target);
}

export function resetRoutesForTests(): void {
  liveRoutes.clear();
}

function routeFromDb(host: string): RouteTarget | null {
  runMigrations();
  const db = getDb();
  const env = db
    .prepare(
      `SELECT e.id AS envId, o.slug AS slug FROM preview_environments e
       JOIN organizations o ON o.id = e.organization_id
       WHERE e.host = ? AND e.kind = 'preview'`
    )
    .get(host) as { envId: number; slug: string } | undefined;
  if (!env) return null;
  const active = db
    .prepare(
      `SELECT id, api_port AS apiPort, web_port AS webPort
       FROM preview_versions WHERE environment_id = ? AND is_active = 1`
    )
    .get(env.envId) as { id: number; apiPort: number | null; webPort: number | null } | undefined;
  if (!active) return null;
  if (active.apiPort != null && active.webPort != null) {
    // Ports persisted at flip time: exact even after a Builder restart.
    return { host, orgSlug: env.slug, version: active.id, apiPort: active.apiPort, webPort: active.webPort };
  }
  // Pre-port-persistence rows only: best-effort fallback to the org base
  // pair (may be stale when versions scanned upward — publish a new
  // version to record exact ports).
  const ports = db
    .prepare("SELECT api_port AS apiPort, web_port AS webPort FROM org_ports WHERE slug = ? AND kind = 'preview'")
    .get(env.slug) as { apiPort: number; webPort: number } | undefined;
  if (!ports) return null;
  return { host, orgSlug: env.slug, version: active.id, apiPort: ports.apiPort, webPort: ports.webPort };
}

/**
 * Resolve an incoming Host header to its live preview target. Prefers the
 * in-memory route flipped by publishVersion; falls back to the SQLite
 * rows (active version with its persisted flip-time ports) so a fresh
 * boot still routes before any publish in this process.
 */
export function route(hostHeader: string): RouteTarget | null {
  const host = normalizeHost(hostHeader);
  return liveRoutes.get(host) ?? routeFromDb(host);
}

export type RouteKind = "api" | "web";

/** `/api/*` is served by the Go proc; all other paths by `next start`. */
export function targetForRoute(target: RouteTarget, path: string): { port: number; kind: RouteKind } {
  const clean = path.split("?", 1)[0] ?? path;
  if (clean === "/api" || clean.startsWith("/api/")) {
    return { port: target.apiPort, kind: "api" };
  }
  return { port: target.webPort, kind: "web" };
}

const FEEDBACK_PATH = "/__veyra/feedback";

/**
 * True only for the overlay's same-origin feedback POST. The proxy
 * intercepts these (see recordFeedback) instead of proxying them — the
 * preview proc must never see them.
 */
export function isFeedbackRequest(path: string, method: string): boolean {
  const clean = path.split("?", 1)[0] ?? path;
  const normalized = clean.endsWith("/") && clean.length > 1 ? clean.slice(0, -1) : clean;
  return normalized === FEEDBACK_PATH && method.toUpperCase() === "POST";
}

export interface FeedbackInput {
  /** Raw Host header (port preserved for route lookup, any form). */
  host: string;
  page?: string;
  message: string;
  target?: string | null;
  bboxJson?: string | null;
  viewportJson?: string | null;
  category?: string | null;
}

/**
 * Handle an intercepted `POST /__veyra/feedback`: stamp the sender's org
 * + active version and persist to `feedback_items` (consumed by the Task 8
 * inbox). Throws when the host has no live route — fail closed rather than
 * attributing feedback to the wrong version.
 */
export function recordFeedback(input: FeedbackInput): number {
  if (!input.message || input.message.trim().length === 0) {
    throw new Error("feedback message must not be empty");
  }
  const target = route(input.host);
  if (!target) {
    throw new Error(`no live preview route for host ${JSON.stringify(input.host)}`);
  }
  runMigrations();
  const db = getDb();
  const org = db.prepare("SELECT id FROM organizations WHERE slug = ?").get(target.orgSlug) as
    | { id: number }
    | undefined;
  if (!org) throw new Error(`unknown org for host ${JSON.stringify(input.host)}`);
  const row = db
    .prepare(
      `INSERT INTO feedback_items
         (organization_id, preview_version_id, page, target, bbox_json, viewport_json, message, category)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
    )
    .get(
      org.id,
      target.version,
      input.page ?? "/",
      input.target ?? null,
      input.bboxJson ?? null,
      input.viewportJson ?? null,
      input.message,
      input.category ?? null
    ) as { id: number };
  return row.id;
}

export interface ForwardDeps {
  /** Injectable fetch (tests stub the upstream without sockets). */
  fetchFn?: typeof fetch;
}

function hopByHopHeaders(): Set<string> {
  return new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]);
}

/**
 * Forward one request to the preview proc and return the upstream
 * Response untouched: the body stream is NEVER buffered, so SSE /
 * `text/event-stream` responses pass through chunk-by-chunk. Callers pipe
 * the returned body straight to the downstream socket and add
 * `X-Accel-Buffering: no` on their side.
 */
export async function forwardRequest(
  upstreamUrl: string,
  init: RequestInit,
  deps: ForwardDeps = {}
): Promise<Response> {
  const doFetch = deps.fetchFn ?? fetch;
  const headers = new Headers(init.headers);
  headers.delete("host");
  headers.delete("content-length");
  for (const name of hopByHopHeaders()) headers.delete(name);
  return doFetch(upstreamUrl, {
    ...init,
    headers,
    // Required by undici when init.body is a stream.
    ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);
}

export interface ProxyResolution {
  /** Upstream URL to forward to — absent when the request is intercepted. */
  upstreamUrl?: string;
  /** Extra headers to set on the upstream request. */
  upstreamHeaders: Record<string, string>;
  /** True when the proxy must handle the request itself (feedback). */
  intercepted: "feedback" | null;
  target: RouteTarget | null;
}

/**
 * Pure routing decision for one `(Host, method, path)` triple: intercept
 * feedback, otherwise resolve the upstream URL (`/api/*` → api port).
 * Returns `target: null` when no live route exists (caller answers 502/404).
 */
export function resolveProxy(
  hostHeader: string,
  method: string,
  path: string
): ProxyResolution {
  const upstreamHeaders = proxyHeadersFor(hostHeader);
  if (isFeedbackRequest(path, method)) {
    return { upstreamHeaders, intercepted: "feedback", target: route(hostHeader) };
  }
  const target = route(hostHeader);
  if (!target) return { upstreamHeaders, intercepted: null, target: null };
  const { port } = targetForRoute(target, path);
  const clean = path.startsWith("/") ? path : `/${path}`;
  return { upstreamUrl: `http://127.0.0.1:${port}${clean}`, upstreamHeaders, intercepted: null, target };
}
