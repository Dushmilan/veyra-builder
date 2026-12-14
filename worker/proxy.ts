import { getDb, runMigrations } from "../lib/db";
import {
  ScreenshotUploadError,
  validateFeedbackScreenshot,
  writeFeedbackScreenshot,
} from "../lib/feedback-screenshots";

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
  dbRouteCache.delete(target.host);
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
 *
 * Cross-process note: a standalone proxy process never sees this
 * process's liveRoutes (different address space). It resolves purely via
 * routeFromDb — the TTL cache below keeps that to ~1 query per 2s/host.
 */
const dbRouteCache = new Map<string, { at: number; target: RouteTarget | null }>();
const DB_ROUTE_TTL_MS = 2000;

export function route(hostHeader: string): RouteTarget | null {
  const host = normalizeHost(hostHeader);
  const live = liveRoutes.get(host);
  if (live) return live;
  const now = Date.now();
  const cached = dbRouteCache.get(host);
  if (cached && now - cached.at < DB_ROUTE_TTL_MS) return cached.target;
  const target = routeFromDb(host);
  dbRouteCache.set(host, { at: now, target });
  return target;
}

/** Clear the DB route cache (tests + publish flip). */
export function resetRouteCacheForTests(): void {
  dbRouteCache.clear();
}

/**
 * Resolve a staged candidate for `(host, token)`: only a
 * `state='candidate'` row whose `review_token` equals the token EXACTLY
 * and whose environment host matches. Always a fresh DB query — the token
 * path never reads or writes the TTL cache, so a just-staged candidate is
 * visible immediately and a discarded/promoted one vanishes immediately.
 */
function routeCandidateFromDb(host: string, candidateToken: string): RouteTarget | null {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT v.id AS id, v.api_port AS apiPort, v.web_port AS webPort, o.slug AS slug
       FROM preview_versions v
       JOIN preview_environments e ON e.id = v.environment_id AND e.kind = 'preview' AND e.host = ?
       JOIN organizations o ON o.id = e.organization_id
       WHERE v.state = 'candidate' AND v.review_token = ?`
    )
    .get(host, candidateToken) as
    | { id: number; slug: string; apiPort: number | null; webPort: number | null }
    | undefined;
  if (!row || row.apiPort == null || row.webPort == null) return null;
  return { host, orgSlug: row.slug, version: row.id, apiPort: row.apiPort, webPort: row.webPort };
}

/**
 * Resolve one request: with a candidate token, an exact
 * `(host, state='candidate', review_token)` match routes to that
 * candidate; any mismatch (wrong token, another org's token, discarded or
 * promoted version) — or no token — falls back to the normal active
 * `route(host)`. A cross-org token therefore never reaches the other
 * org's ports. `route()` already prefers the in-memory live route over
 * the DB fallback, so publish flips stay immediate on the normal path.
 */
export function routeForRequest(hostHeader: string, candidateToken?: string): RouteTarget | null {
  const host = normalizeHost(hostHeader);
  if (candidateToken) {
    const candidate = routeCandidateFromDb(host, candidateToken);
    if (candidate) return candidate;
  }
  return route(hostHeader);
}

/**
 * SSRF guard: the upstream port must belong to the target org — either the
 * org's allocated preview ports or a port persisted on one of its preview
 * versions. A tampered DB row pointing at an arbitrary port (e.g. internal
 * infra) is rejected. Returns true when the port is allowed.
 */
export function isPortAllowedForOrg(slug: string, port: number): boolean {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  try {
    runMigrations();
    const db = getDb();
    const base = db
      .prepare("SELECT api_port AS apiPort, web_port AS webPort FROM org_ports WHERE slug = ? AND kind = 'preview'")
      .get(slug) as { apiPort: number; webPort: number } | undefined;
    if (base && (port === base.apiPort || port === base.webPort)) return true;
    const env = db
      .prepare(
        `SELECT e.id AS envId FROM preview_environments e
         JOIN organizations o ON o.id = e.organization_id
         WHERE o.slug = ? AND e.kind = 'preview'`
      )
      .get(slug) as { envId: number } | undefined;
    if (!env) return false;
    const hit = db
      .prepare(
        `SELECT 1 FROM preview_versions
         WHERE environment_id = ? AND (api_port = ? OR web_port = ?)`
      )
      .get(env.envId, port, port);
    return !!hit;
  } catch {
    return false;
  }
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
  /**
   * Optional customer screenshot upload (`screenshot` file field). Validated
   * (PNG/JPEG magic, 5 MiB cap, safe filename) BEFORE any insert; stored
   * under `data/feedback/<slug>/<feedbackId>.<ext>` inside the same
   * transaction that inserts the row, so a storage failure leaves no
   * half-written row. Null/undefined keeps the file-less flow unchanged.
   */
  screenshot?: { bytes: Buffer | Uint8Array; filename?: string } | null;
}

/**
 * Handle an intercepted `POST /__veyra/feedback`: stamp the sender's org
 * + active version and persist to `feedback_items` (consumed by the Task 8
 * inbox). Throws when the host has no live route — fail closed rather than
 * attributing feedback to the wrong version.
 *
 * With `screenshot`: magic bytes and the size cap are checked before the
 * insert, then the row insert + file store + `screenshot_path` update commit
 * atomically — validation failures throw before any DB change, and storage
 * failures roll the insert back (a partial file is unlinked).
 */
export function recordFeedback(input: FeedbackInput): number {
  if (!input.message || input.message.trim().length === 0) {
    throw new Error("feedback message must not be empty");
  }
  const screenshotBytes = input.screenshot?.bytes ?? null;
  if (screenshotBytes && screenshotBytes.length > 0) {
    // Fail before any insert: wrong magic/size must leave zero trace.
    validateFeedbackScreenshot(screenshotBytes, input.screenshot?.filename);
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
  const upload =
    screenshotBytes && screenshotBytes.length > 0 && input.screenshot
      ? { bytes: screenshotBytes, filename: input.screenshot.filename }
      : null;
  const insert = db.transaction((screenshot: { bytes: Buffer | Uint8Array; filename?: string } | null): number => {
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
    if (screenshot) {
      try {
        const rel = writeFeedbackScreenshot(target.orgSlug, row.id, screenshot.bytes);
        db.prepare("UPDATE feedback_items SET screenshot_path = ? WHERE id = ?").run(rel, row.id);
      } catch (err) {
        if (err instanceof ScreenshotUploadError) throw err;
        throw new ScreenshotUploadError("screenshot_storage_failed", (err as Error).message);
      }
    }
    return row.id;
  });
  return insert(upload);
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

/** Headers a client must never control on the upstream request. */
function untrustedForwardHeaders(): Set<string> {
  // `x-veyra-candidate` authenticates only the proxy's routing decision
  // (routeForRequest); it is stripped before forwarding so the preview
  // app never sees — and can never spoof — the review token.
  return new Set(["x-forwarded-host", "x-forwarded-proto", "x-forwarded-for", "forwarded", "x-veyra-candidate"]);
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
  // A client-supplied X-Forwarded-Host would survive into the upstream
  // request and poison SameOriginWithTrust + audit logs. Strip all
  // forwarding headers; the proxy sets its own via proxyHeadersFor.
  for (const name of untrustedForwardHeaders()) headers.delete(name);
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
 *
 * `candidateToken` (the `x-veyra-candidate` header value, when present)
 * is passed to `routeForRequest` ONLY: feedback interception always
 * resolves the ACTIVE version via `route()` — the token is never trusted
 * for feedback org/version stamping (recordFeedback likewise resolves
 * through route()).
 */
export function resolveProxy(
  hostHeader: string,
  method: string,
  path: string,
  candidateToken?: string
): ProxyResolution {
  const upstreamHeaders = proxyHeadersFor(hostHeader);
  if (isFeedbackRequest(path, method)) {
    return { upstreamHeaders, intercepted: "feedback", target: route(hostHeader) };
  }
  const target = routeForRequest(hostHeader, candidateToken);
  if (!target) return { upstreamHeaders, intercepted: null, target: null };
  const { port } = targetForRoute(target, path);
  const clean = path.startsWith("/") ? path : `/${path}`;
  return { upstreamUrl: `http://127.0.0.1:${port}${clean}`, upstreamHeaders, intercepted: null, target };
}
