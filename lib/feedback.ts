import type { CSSProperties } from "react";
import { getDb, runMigrations } from "./db";
import { enqueueJob } from "./db";
import { previewHostFor } from "../worker/validate";
import { recordFeedback } from "../worker/proxy";

/**
 * Task 8 feedback domain: version pinning, payload normalization, and the
 * operator status machine.
 *
 * Pinning: feedback rows stamp `preview_version_id` at submit time from the
 * live route (org + ACTIVE version resolved server-side, never from client
 * fields). A DB trigger (`trg_feedback_items_version_immutable`) rejects any
 * later reassignment, so rows keep their submit-time version across publishes.
 */

export const FEEDBACK_STATUSES = [
  "pending",
  "analyzing",
  "accepted",
  "implementing",
  "completed",
  "rejected",
  "needs-clarification",
] as const;

export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/** Legal operator transitions out of each status (terminal: none). */
const TRANSITIONS: Record<FeedbackStatus, FeedbackStatus[]> = {
  pending: ["analyzing", "rejected"],
  analyzing: ["accepted", "rejected", "needs-clarification"],
  "needs-clarification": ["analyzing", "rejected", "pending"],
  accepted: ["implementing", "rejected"],
  implementing: ["completed", "needs-clarification"],
  completed: [],
  rejected: [],
};

export function isFeedbackStatus(value: unknown): value is FeedbackStatus {
  return (FEEDBACK_STATUSES as readonly unknown[]).includes(value);
}

/** True when `to` is a legal move out of `from`. */
export function canTransition(from: FeedbackStatus, to: FeedbackStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FeedbackViewport {
  width: number;
  height: number;
}

export interface FeedbackRow {
  id: number;
  organization_id: number;
  preview_version_id: number;
  page: string;
  target: string | null;
  bbox_json: string | null;
  viewport_json: string | null;
  message: string;
  category: string | null;
  status: FeedbackStatus;
  created_at: string;
  /** Data-root-relative upload path (`feedback/<slug>/<id>.<ext>`), null when none attached. */
  screenshot_path: string | null;
}

export interface SubmitFeedbackInput {
  /** Builder org slug. The host, org id, and active version all derive from this. */
  slug: string;
  page?: string | null;
  target?: string | null;
  bbox?: BBox | string | null;
  viewport?: FeedbackViewport | string | null;
  message: string;
  category?: string | null;
  /**
   * Optional customer screenshot upload. Validated and stored by
   * recordFeedback (PNG/JPEG magic, 5 MiB cap); when present the Playwright
   * capture job is skipped — the item already has its image.
   */
  screenshot?: { bytes: Buffer | Uint8Array; filename?: string } | null;
}

/**
 * Max stored lengths for free-text feedback fields. The table has no
 * CHECK constraints, so parsing is the enforcement point: anything over
 * the cap throws and the HTTP layer answers 400.
 */
export const FEEDBACK_LIMITS = {
  message: 10_000,
  page: 500,
  target: 500,
  category: 500,
} as const;

function checkLength(field: "message" | "page" | "target" | "category", value: string | null): void {
  const limit = FEEDBACK_LIMITS[field];
  if (value !== null && value.length > limit) {
    throw new Error(`feedback ${field} exceeds ${limit} characters`);
  }
}

function toJsonString(value: BBox | FeedbackViewport | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

export interface ParsedFeedbackBody {
  page: string;
  target: string | null;
  bboxJson: string | null;
  viewportJson: string | null;
  message: string;
  category: string | null;
}

/** Extract the path of a URL string; fall back to the raw value. */
function pageFromUrl(pageUrl: unknown): string | null {
  if (typeof pageUrl !== "string" || pageUrl.length === 0) return null;
  try {
    return new URL(pageUrl).pathname;
  } catch {
    return pageUrl;
  }
}

/**
 * Normalize one feedback POST body. Accepts both the Task-1 overlay shape
 * (`{message, page_url, user_agent}`) and the extended brief shape
 * (`{page, target, bbox, viewport, message, category}`). `user_agent` is
 * accepted and dropped (no column); any `organization_id` /
 * `preview_version_id` fields are ignored — stamping is server-side only.
 *
 * Free-text lengths are capped (message ≤ 10000, page/target/category ≤
 * 500); over-long input throws and the HTTP layer answers 400.
 */
export function parseFeedbackBody(raw: unknown): ParsedFeedbackBody {
  const body = (raw ?? {}) as Record<string, unknown>;
  const message = typeof body.message === "string" ? body.message : "";
  const page =
    (typeof body.page === "string" && body.page.length > 0 ? body.page : null) ??
    pageFromUrl(body.page_url) ??
    "/";
  const target = typeof body.target === "string" ? body.target : null;
  const category = typeof body.category === "string" ? body.category : null;
  checkLength("message", message);
  checkLength("page", page);
  checkLength("target", target);
  checkLength("category", category);
  return {
    page,
    target,
    bboxJson: toJsonString(body.bbox as BBox | string | null | undefined),
    viewportJson: toJsonString(body.viewport as FeedbackViewport | string | null | undefined),
    message,
    category,
  };
}

/**
 * Submit feedback for an org's live preview. Resolves the org + ACTIVE
 * preview version server-side from the routing table via the org's preview
 * host — client-supplied org/version ids are not part of the input type and
 * are never consulted. Returns the new row id and enqueues a screenshot job,
 * unless the caller attached an upload (the item already has its image, so
 * no Playwright capture is queued).
 */
export function submitFeedback(input: SubmitFeedbackInput): { id: number } {
  if (!input.slug || typeof input.slug !== "string") {
    throw new Error("submitFeedback requires slug");
  }
  const parsed = parseFeedbackBody(input);
  const id = recordFeedback({
    host: previewHostFor(input.slug),
    page: parsed.page,
    target: parsed.target,
    bboxJson: parsed.bboxJson,
    viewportJson: parsed.viewportJson,
    message: parsed.message,
    category: parsed.category,
    screenshot: input.screenshot ?? null,
  });
  if (!input.screenshot?.bytes || input.screenshot.bytes.length === 0) {
    enqueueJob("screenshot", { feedbackId: id, slug: input.slug });
  }
  return { id };
}

/**
 * BBox (submit-time pixels over the reporter's viewport) → CSS percentages
 * for the inbox screenshot highlight. Fractional bboxes (all values <= 1)
 * are treated as unit-space; otherwise values scale against the stored
 * viewport (defaulting to the capture fallback 1280x800). Null on missing
 * or malformed input — the inbox renders the bare screenshot instead.
 */
export function bboxOverlayStyle(bboxJson: string | null, viewportJson: string | null): CSSProperties | null {
  if (!bboxJson) return null;
  try {
    const b = JSON.parse(bboxJson) as { x?: unknown; y?: unknown; width?: unknown; height?: unknown };
    if (
      typeof b.x !== "number" ||
      typeof b.y !== "number" ||
      typeof b.width !== "number" ||
      typeof b.height !== "number"
    ) {
      return null;
    }
    let vw = 1280;
    let vh = 800;
    try {
      const v = JSON.parse(viewportJson ?? "") as { width?: unknown; height?: unknown };
      if (typeof v.width === "number" && typeof v.height === "number" && v.width > 0 && v.height > 0) {
        vw = v.width;
        vh = v.height;
      }
    } catch {
      // Fall back to the capture default; the highlight still renders approximately.
    }
    // Fractional bboxes (all values <= 1) are already unit-space.
    const unit = Math.max(Math.abs(b.x), Math.abs(b.y), Math.abs(b.width), Math.abs(b.height)) <= 1;
    const pct = (n: number): number => Math.min(100, Math.max(0, n));
    return {
      position: "absolute",
      left: `${pct(unit ? b.x * 100 : (b.x / vw) * 100)}%`,
      top: `${pct(unit ? b.y * 100 : (b.y / vh) * 100)}%`,
      width: `${pct(unit ? b.width * 100 : (b.width / vw) * 100)}%`,
      height: `${pct(unit ? b.height * 100 : (b.height / vh) * 100)}%`,
      border: "2px solid #e11d48",
      background: "rgba(225, 29, 72, 0.12)",
      boxSizing: "border-box",
      pointerEvents: "none",
    };
  } catch {
    return null;
  }
}

/** Fetch one feedback row by id (null when unknown). */
export function getFeedback(id: number): FeedbackRow | null {
  runMigrations();
  const row = getDb().prepare("SELECT * FROM feedback_items WHERE id = ?").get(id) as FeedbackRow | undefined;
  return row ?? null;
}

export interface ListFeedbackFilter {
  slug?: string;
  status?: FeedbackStatus;
}

/** List feedback newest-first, optionally filtered by org slug and/or status. */
export function listFeedback(filter: ListFeedbackFilter = {}): FeedbackRow[] {
  runMigrations();
  const db = getDb();
  if (filter.status !== undefined && !isFeedbackStatus(filter.status)) {
    throw new Error(`unknown feedback status ${JSON.stringify(filter.status)}`);
  }
  if (filter.slug !== undefined) {
    return db
      .prepare(
        `SELECT f.* FROM feedback_items f
         JOIN organizations o ON o.id = f.organization_id
         WHERE o.slug = ? AND (? IS NULL OR f.status = ?)
         ORDER BY f.created_at DESC, f.id DESC`
      )
      .all(filter.slug, filter.status ?? null, filter.status ?? null) as FeedbackRow[];
  }
  if (filter.status !== undefined) {
    return db
      .prepare("SELECT * FROM feedback_items WHERE status = ? ORDER BY created_at DESC, id DESC")
      .all(filter.status) as FeedbackRow[];
  }
  return db.prepare("SELECT * FROM feedback_items ORDER BY created_at DESC, id DESC").all() as FeedbackRow[];
}

/**
 * Move one feedback row through the operator status machine. Throws when the
 * id is unknown, the target status is unknown, or the transition is illegal
 * (skips, backward moves, and exits from terminal states).
 */
export function transitionFeedback(id: number, to: FeedbackStatus): FeedbackRow {
  if (!isFeedbackStatus(to)) {
    throw new Error(`unknown feedback status ${JSON.stringify(to)}`);
  }
  const current = getFeedback(id);
  if (!current) throw new Error(`unknown feedback id ${id}`);
  if (!canTransition(current.status, to)) {
    throw new Error(`illegal feedback transition ${current.status} -> ${to}`);
  }
  runMigrations();
  getDb().prepare("UPDATE feedback_items SET status = ? WHERE id = ?").run(to, id);
  const updated = getFeedback(id);
  if (!updated) throw new Error(`unknown feedback id ${id}`);
  return updated;
}
