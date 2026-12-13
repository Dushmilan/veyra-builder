import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { dataDir } from "./git";

/**
 * Customer screenshot attachments on feedback items (upload-based).
 *
 * No headless browser, no screenshot service, no new dependencies: uploads
 * arrive as an optional `screenshot` file field alongside the existing
 * JSON/text feedback fields and are validated here before anything touches
 * the database.
 *
 * Validation rules (the enforcement point for the `screenshot_path` column
 * added by `migrations/000008_feedback_screenshots.sql`):
 * - Magic bytes only: PNG (`89 50 4E 47`) or JPEG (`FF D8 FF`). The
 *   extension/MIME sniffing is NOT consulted — type derives from content.
 * - Size cap: exactly 5 * 1024 * 1024 bytes.
 * - Server-chosen filename `<feedbackId>.<png|jpg>` — the client filename is
 *   never used for storage, and filenames containing path separators
 *   (`/`, `\`) or `..` are rejected outright (fail closed on traversal).
 * - Storage root `data/feedback/<slug>/` (BUILDER_DATA_DIR-aware), dirs
 *   created with mode 0700. The DB stores the data-root-relative path
 *   (`feedback/<slug>/<id>.<ext>`); absolute paths never persist.
 */

/** Exact size cap for uploaded screenshots: 5 MiB. */
export const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;

/** Multipart/form field name carrying the optional screenshot upload. */
export const SCREENSHOT_FIELD = "screenshot";

export type ScreenshotExt = "png" | "jpg";

export type ScreenshotCode = "invalid_screenshot_type" | "screenshot_too_large" | "screenshot_storage_failed";

/** Coded failure for screenshot validation/storage (HTTP layers map codes to statuses). */
export class ScreenshotUploadError extends Error {
  readonly code: ScreenshotCode;
  constructor(code: ScreenshotCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ScreenshotUploadError";
    this.code = code;
  }
}

/**
 * Detect the image type from magic bytes. Returns the server-side extension,
 * or null when the bytes are neither PNG nor JPEG. GIF (`47 49 46 38`),
 * text, truncated headers, and empty input all return null.
 */
export function detectScreenshotExt(bytes: Uint8Array): ScreenshotExt | null {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpg";
  }
  return null;
}

/**
 * Reject client filenames that could escape the storage dir. The filename is
 * never used for storage (the name is always `<feedbackId>.<ext>`), so any
 * separator or dot-dot segment is hostile, not useful — fail closed.
 */
export function assertSafeClientFilename(filename: string | undefined): void {
  if (filename === undefined || filename === "") return;
  if (filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    throw new ScreenshotUploadError("invalid_screenshot_type", `unsafe client filename ${JSON.stringify(filename)}`);
  }
}

/** Validate one upload: filename, size cap, then magic bytes. Throws coded errors. */
export function validateFeedbackScreenshot(bytes: Uint8Array, filename?: string): ScreenshotExt {
  assertSafeClientFilename(filename);
  if (bytes.length > SCREENSHOT_MAX_BYTES) {
    throw new ScreenshotUploadError("screenshot_too_large", `${bytes.length} bytes exceeds ${SCREENSHOT_MAX_BYTES}`);
  }
  const ext = detectScreenshotExt(bytes);
  if (!ext) {
    throw new ScreenshotUploadError("invalid_screenshot_type", "want PNG or JPEG magic bytes");
  }
  return ext;
}

/** Data-root-relative path for one feedback screenshot (never absolute). */
export function screenshotRelPath(slug: string, feedbackId: number, ext: ScreenshotExt): string {
  if (!Number.isInteger(feedbackId) || feedbackId <= 0) {
    throw new ScreenshotUploadError("invalid_screenshot_type", `bad feedback id ${JSON.stringify(feedbackId)}`);
  }
  if (slug.includes("/") || slug.includes("\\") || slug.includes("..")) {
    throw new ScreenshotUploadError("screenshot_storage_failed", `unsafe slug ${JSON.stringify(slug)}`);
  }
  return join("feedback", slug, `${feedbackId}.${ext}`);
}

/** Absolute storage dir for one org's uploads. Created with mode 0700. */
export function feedbackUploadDir(slug: string): string {
  return join(dataDir(), "feedback", slug);
}

/**
 * Persist validated upload bytes under `data/feedback/<slug>/<id>.<ext>`
 * and return the data-root-relative path for the `screenshot_path` column.
 * Creates dirs with mode 0700 (and re-chmods pre-existing dirs — mode only
 * applies at creation). Stale sibling files for the same id with the other
 * extension are removed so a re-upload never leaves two images behind.
 * Storage failures throw `screenshot_storage_failed`; a partial file is
 * unlinked before throwing so no half-written bytes linger.
 */
export function writeFeedbackScreenshot(slug: string, feedbackId: number, bytes: Uint8Array): string {
  const ext = validateFeedbackScreenshot(bytes);
  const rel = screenshotRelPath(slug, feedbackId, ext);
  const dir = feedbackUploadDir(slug);
  const abs = join(dataDir(), rel);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(abs, bytes);
  } catch (err) {
    try {
      unlinkSync(abs);
    } catch {
      // Best effort: the write itself already failed.
    }
    throw new ScreenshotUploadError("screenshot_storage_failed", (err as Error).message);
  }
  // A re-upload with the other extension must not orphan the previous file.
  const other: ScreenshotExt = ext === "png" ? "jpg" : "png";
  try {
    unlinkSync(join(dataDir(), screenshotRelPath(slug, feedbackId, other)));
  } catch {
    // Absent sibling: nothing to clean.
  }
  return rel;
}

/**
 * Resolve a stored `screenshot_path` to an absolute file path, or null when
 * the value is missing or escapes the Builder data root (never serve
 * absolute paths or `..` traversals, even if a row was tampered with).
 */
export function resolveStoredScreenshotPath(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (stored.startsWith("/") || stored.includes("..")) return null;
  const abs = resolve(join(dataDir(), stored));
  const root = resolve(dataDir()) + sep;
  if (abs !== resolve(dataDir()) && !abs.startsWith(root)) return null;
  return abs;
}

/** Content type for a stored screenshot, derived from its server-side extension. */
export function screenshotContentType(stored: string): string {
  return stored.endsWith(".jpg") ? "image/jpeg" : "image/png";
}

export interface ParsedFeedbackUpload {
  /** Text fields from the multipart body (same names as the JSON shape). */
  fields: Record<string, string>;
  /** The `screenshot` file part, when present. Bytes exclude the CRLF terminator. */
  screenshot: { bytes: Buffer; filename: string } | null;
}

/**
 * Minimal multipart/form-data parser for the proxy's `POST /__veyra/feedback`
 * intercept (Node `IncomingMessage` — no `request.formData()` there, and no
 * new dependencies allowed). Handles text fields plus one optional file field
 * named `screenshot`; anything else is ignored. Throws `Error("invalid
 * multipart body")` on malformed input — the caller answers 400.
 *
 * Binary-safe: the body is carried as latin1 (one char per byte) so
 * boundaries split exactly and file bytes round-trip via Buffer.from(latin1).
 */
export function parseMultipartFeedback(body: Buffer, contentType: string | null): ParsedFeedbackUpload {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType ?? "");
  const boundary = (match?.[1] ?? match?.[2] ?? "").trim();
  if (!boundary) throw new Error("invalid multipart body: missing boundary");
  const text = body.toString("latin1");
  const delimiter = `--${boundary}`;
  const rawParts = text.split(delimiter);
  // parts[0] is the preamble, the last part is `--` + epilogue.
  const fields: Record<string, string> = {};
  let screenshot: ParsedFeedbackUpload["screenshot"] = null;
  for (let i = 1; i < rawParts.length; i++) {
    let part = rawParts[i];
    if (part.startsWith("--")) break; // closing delimiter reached
    if (part.startsWith("\r\n")) part = part.slice(2);
    if (part.endsWith("\r\n")) part = part.slice(0, -2);
    const splitAt = part.indexOf("\r\n\r\n");
    if (splitAt < 0) throw new Error("invalid multipart body: malformed part");
    const headerText = part.slice(0, splitAt);
    let content = part.slice(splitAt + 4);
    if (content.endsWith("\r\n")) content = content.slice(0, -2);
    const disposition = headerText
      .split("\r\n")
      .find((line) => line.toLowerCase().startsWith("content-disposition:"));
    if (!disposition) continue;
    const nameMatch = /name="([^"]*)"/.exec(disposition);
    if (!nameMatch) continue;
    const filenameMatch = /filename="([^"]*)"/.exec(disposition);
    if (filenameMatch && nameMatch[1] === SCREENSHOT_FIELD) {
      if (!screenshot) {
        screenshot = { bytes: Buffer.from(content, "latin1"), filename: filenameMatch[1] };
      }
      continue;
    }
    if (!filenameMatch) {
      fields[nameMatch[1]] = Buffer.from(content, "latin1").toString("utf8");
    }
  }
  return { fields, screenshot };
}
