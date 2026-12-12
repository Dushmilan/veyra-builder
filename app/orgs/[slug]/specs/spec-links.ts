import { SPEC_STATUSES, canTransitionSpec, type SpecStatus } from "../../../../lib/specs";

/**
 * Task 3.x customer progress-page helpers (pure, unit-tested).
 *
 * Preview links point at the :4000 proxy (`http://org-<slug>.localhost:4000`),
 * NOT `appUrlFor` from lib/provision.ts (which omits the port — it names the
 * Host the proxy routes on, for server-side use). Browsers reach the preview
 * through the proxy port, and the in-preview feedback overlay POSTs to
 * `/__veyra/feedback` on that same host (intercepted in-process by
 * scripts/proxy.ts via worker/proxy.ts `isFeedbackRequest` — never proxied
 * to the preview proc).
 */

/** Browser-facing preview base URL for one org (proxy port aware). */
export function previewUrlFor(slug: string): string {
  const port = process.env.BUILDER_PROXY_PORT ?? "4000";
  return `http://org-${slug}.localhost:${port}`;
}

/** Where the in-preview feedback overlay submits (same host, POST). */
export function previewFeedbackUrlFor(slug: string): string {
  return `${previewUrlFor(slug)}/__veyra/feedback`;
}

/**
 * Status-chip tone for the progress list/detail. Every spec status maps to
 * exactly one pill class; unknown strings fall back to the neutral pill
 * (defensive — the DB has no CHECK on status, same convention as
 * feedback_items).
 */
export function statusPillClass(status: string): "good" | "bad" | "" {
  if (status === "approved") return "good";
  if (status === "rejected" || status === "superseded") return "bad";
  return "";
}

/** Legal next statuses out of `status` (the transition table, read-only). */
export function allowedNextStatuses(status: SpecStatus): SpecStatus[] {
  return SPEC_STATUSES.filter((to) => canTransitionSpec(status, to));
}
