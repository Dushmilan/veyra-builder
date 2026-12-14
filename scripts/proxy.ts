/**
 * Phase 1.2 standalone preview proxy.
 *
 * Listens on :4000 (BUILDER_PROXY_PORT). Routes by Host:
 *   - exact match in preview_environments.host with an active version
 *     → preview procs (/api/* → api port, else web port)
 *   - anything else → Builder Next on 127.0.0.1:4001 (BUILDER_APP_PORT)
 *
 * Security properties:
 *   - allowlist: only exact host matches route to a preview; no wildcards.
 *   - upstream is always 127.0.0.1:<validated-port>; never client-controlled.
 *   - inbound forwarding headers (X-Forwarded-*, Forwarded) are stripped;
 *     the proxy sets its own X-Forwarded-Host (host:port preserved).
 *   - POST /__veyra/feedback is intercepted in-process via recordFeedback
 *     and never proxied to the preview proc.
 *   - `x-veyra-candidate` (per-version review token) routes only an exact
 *     staged-candidate match, is stripped before forwarding, and is never
 *     trusted for feedback org/version stamping.
 *   - bodies stream through without buffering (SSE-safe).
 */

import { createServer, type IncomingMessage, type ServerResponse, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { isFeedbackRequest, isPortAllowedForOrg, normalizeHost, proxyHeadersFor, recordFeedback, resolveProxy } from "../worker/proxy";
import { ScreenshotUploadError, parseMultipartFeedback } from "../lib/feedback-screenshots";

export function proxyPort(): number {
  return Number(process.env.BUILDER_PROXY_PORT ?? 4000);
}

export function builderAppPort(): number {
  return Number(process.env.BUILDER_APP_PORT ?? 4001);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function sendHtml(res: ServerResponse, status: number, title: string, message: string): void {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">` +
    `<h1>${title}</h1><p>${message}</p></body></html>`;
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
  });
  res.end(html);
}

/**
 * The per-version review token (`x-veyra-candidate`), when the client
 * sent one. It authenticates only this proxy's routing decision
 * (routeForRequest via resolveProxy) — never forwarded upstream and
 * never consulted for feedback stamping.
 */
function candidateTokenOf(req: IncomingMessage): string | undefined {
  const value = req.headers["x-veyra-candidate"];
  return Array.isArray(value) ? value[0] : value;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Pipe the client request to http://127.0.0.1:<port><path> and stream the
 * upstream response straight back. No buffering: SSE chunks flow through.
 */
function pipeUpstream(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
  path: string,
  extraHeaders: Record<string, string>
): void {
  // Defense in depth: upstream host is fixed; only the validated port varies.
  // The review token is stripped here too: req.headers carries it in, and
  // it must never reach the preview app (or the Builder app fallback).
  const forwardedHeaders: Record<string, string | string[] | undefined> = {
    ...req.headers,
    host: `127.0.0.1:${port}`,
    ...extraHeaders,
  };
  delete forwardedHeaders["x-veyra-candidate"];
  const upstream = httpRequest(
    {
      host: "127.0.0.1",
      port,
      path,
      method: req.method,
      headers: forwardedHeaders,
    },
    (up) => {
      // Strip hop-by-hop + any upstream forwarding headers; set our own.
      const headers: Record<string, string | string[] | undefined> = { ...up.headers };
      delete headers["transfer-encoding"];
      delete headers["connection"];
      headers["x-accel-buffering"] = "no";
      res.writeHead(up.statusCode ?? 502, headers);
      up.pipe(res);
    }
  );
  upstream.on("error", (err) => {
    if (!res.headersSent) {
      sendHtml(res, 502, "Preview unavailable", `Upstream on port ${port} refused the connection (${(err as Error).message}). The preview process may have stopped.`);
    } else {
      res.destroy();
    }
  });
  req.pipe(upstream);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const hostHeader = req.headers.host ?? "";
  const host = normalizeHost(hostHeader);
  const method = req.method ?? "GET";
  const path = req.url ?? "/";

  const resolution = resolveProxy(hostHeader, method, path, candidateTokenOf(req));

  // Feedback overlay POST: handle in-process, never proxy.
  if (resolution.intercepted === "feedback" && resolution.target) {
    try {
      const raw = await readBody(req);
      // Upload-based screenshots arrive as multipart/form-data (file field
      // `screenshot` + the same text fields as the JSON shape). The plain
      // JSON flow below is untouched — byte-identical when no file rides.
      const contentType = (req.headers["content-type"] as string | undefined) ?? "";
      if (contentType.includes("multipart/form-data")) {
        let fields: Record<string, string>;
        let screenshot: { bytes: Buffer; filename: string } | null;
        try {
          ({ fields, screenshot } = parseMultipartFeedback(raw, contentType));
        } catch {
          sendJson(res, 400, { error: "invalid multipart body" });
          return;
        }
        const id = recordFeedback({
          host: hostHeader,
          page: typeof fields.page === "string" ? fields.page : "/",
          message: typeof fields.message === "string" ? fields.message : "",
          target: typeof fields.target === "string" ? fields.target : null,
          bboxJson: typeof fields.bboxJson === "string" ? fields.bboxJson : null,
          viewportJson: typeof fields.viewportJson === "string" ? fields.viewportJson : null,
          category: typeof fields.category === "string" ? fields.category : null,
          screenshot:
            screenshot && screenshot.bytes.length > 0
              ? { bytes: screenshot.bytes, filename: screenshot.filename }
              : null,
        });
        sendJson(res, 200, { id });
        return;
      }
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(raw.toString("utf8") || "{}") as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid JSON" });
        return;
      }
      const id = recordFeedback({
        host: hostHeader,
        page: typeof payload.page === "string" ? payload.page : "/",
        message: typeof payload.message === "string" ? payload.message : "",
        target: typeof payload.target === "string" ? payload.target : null,
        bboxJson: typeof payload.bboxJson === "string" ? payload.bboxJson : null,
        viewportJson: typeof payload.viewportJson === "string" ? payload.viewportJson : null,
        category: typeof payload.category === "string" ? payload.category : null,
      });
      sendJson(res, 200, { id });
    } catch (err) {
      if (err instanceof ScreenshotUploadError) {
        // Coded upload failures: wrong magic → 400, oversize → 413,
        // storage error → 500. The non-file flow still falls through to
        // the legacy 400 below, byte-identical.
        if (err.code === "invalid_screenshot_type") {
          sendJson(res, 400, { error: "invalid_screenshot_type" });
          return;
        }
        if (err.code === "screenshot_too_large") {
          sendJson(res, 413, { error: "screenshot_too_large" });
          return;
        }
        sendJson(res, 500, { error: "screenshot_storage_failed" });
        return;
      }
      sendJson(res, 400, { error: (err as Error).message });
    }
    return;
  }

  if (resolution.target && resolution.upstreamUrl) {
    const { target } = resolution;
    const port = resolution.upstreamUrl.match(/:(\d+)(\/|$)/)?.[1];
    const portNum = port ? Number(port) : NaN;
    // SSRF guard: only the org's own allocated/persisted ports may be used.
    if (!Number.isInteger(portNum) || !isPortAllowedForOrg(target.orgSlug, portNum)) {
      sendHtml(res, 502, "Preview unavailable", `The preview for ${target.orgSlug} resolved to an unexpected port. This incident has been blocked.`);
      return;
    }
    const upstreamPath = resolution.upstreamUrl.replace(/^http:\/\/127\.0\.0\.1:\d+/, "") || "/";
    pipeUpstream(req, res, portNum, upstreamPath, resolution.upstreamHeaders);
    return;
  }

  if (resolution.target && !resolution.upstreamUrl) {
    // Host known but no active version (route() returned a target only via
    // the feedback path, or ports missing) — controlled 503.
    sendHtml(
      res,
      503,
      "Preview not running",
      `The preview for ${resolution.target.orgSlug} has no active version right now. Publish a version from the Builder, then reload.`
    );
    return;
  }

  // Not a preview host → Builder app. Preview-looking hosts (org-*.localhost)
  // with no route are a 404, not a silent fallthrough — fail closed so a
  // typo never serves the wrong org.
  if (/^org-.+\.localhost$/.test(host)) {
    sendHtml(res, 404, "Unknown preview", `No preview environment serves ${host}. Check the organization slug.`);
    return;
  }

  // Builder UI itself.
  const appPort = builderAppPort();
  const builderHeaders = proxyHeadersFor(hostHeader);
  pipeUpstream(req, res, appPort, path, builderHeaders);
}

export function startProxy(port: number = proxyPort()): ReturnType<typeof createServer> {
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) sendHtml(res, 500, "Proxy error", (err as Error).message);
      else res.destroy();
    });
  });

  // WebSocket / HMR upgrades: tunnel raw bytes to the same target the HTTP
  // path would use. Preview HMR goes to the web proc; Builder HMR to Next.
  server.on("upgrade", (req, socket) => {
    const hostHeader = (req.headers.host ?? "") as string;
    const resolution = resolveProxy(hostHeader, "GET", req.url ?? "/", candidateTokenOf(req));
    let port: number | null = null;
    if (resolution.target && resolution.upstreamUrl) {
      const m = resolution.upstreamUrl.match(/:(\d+)(\/|$)/);
      const p = m ? Number(m[1]) : NaN;
      if (Number.isInteger(p) && isPortAllowedForOrg(resolution.target.orgSlug, p)) port = p;
    } else if (resolution.target) {
      socket.end("HTTP/1.1 503 Preview not running\r\n\r\n");
      return;
    } else if (/^org-.+\.localhost$/.test(normalizeHost(hostHeader))) {
      socket.end("HTTP/1.1 404 Unknown preview\r\n\r\n");
      return;
    } else {
      port = builderAppPort();
    }
    if (port == null) {
      socket.end("HTTP/1.1 502 Bad gateway\r\n\r\n");
      return;
    }
    const upstream = netConnect(port, "127.0.0.1", () => {
      const lines = [
        `${req.method} ${req.url} HTTP/${req.httpVersion}`,
        `host: 127.0.0.1:${port}`,
        ...Object.entries(req.headers)
          .filter(([k]) => !["host", "connection", "upgrade", "x-veyra-candidate"].includes(k.toLowerCase()))
          .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : [`${k}: ${v}`])),
        `x-forwarded-host: ${hostHeader}`,
        "x-forwarded-proto: http",
        "connection: upgrade",
        `upgrade: ${req.headers.upgrade ?? "websocket"}`,
        "",
        "",
      ];
      upstream.write(lines.join("\r\n"));
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.end("HTTP/1.1 502 Bad gateway\r\n\r\n"));
  });

  server.listen(port, () => {
    console.log(`[proxy] listening on :${port} → builder :${builderAppPort()}`);
  });
  return server;
}

// tsx entrypoint: `tsx scripts/proxy.ts`
if (require.main === module) {
  startProxy();
}
