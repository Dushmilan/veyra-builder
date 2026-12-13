# Task-shot report — screenshot attachments on feedback items

- Status: DONE
- Commit: `feat: screenshot attachments on feedback items` on master (not pushed, per instructions)
- BASE: `3cd3cd7`; tree otherwise clean apart from pre-existing dirty
  `.superpowers/sdd/phase4/progress.md` (not mine, left uncommitted)

## What was built

Upload-based customer screenshots on feedback items — no headless browser,
no screenshot service, no new npm dependencies.

| File | Change |
|---|---|
| `migrations/000008_feedback_screenshots.sql` (new) | Append-only: `feedback_items` gets nullable `screenshot_path TEXT` (data-root-relative `feedback/<slug>/<id>.<ext>`, NULL when no upload). Never edited a landed migration. |
| `lib/feedback-screenshots.ts` (new) | Enforcement point: `SCREENSHOT_MAX_BYTES` = exactly 5*1024*1024; `detectScreenshotExt` (magic bytes PNG `89 50 4E 47` / JPEG `FF D8 FF` only — extension/MIME never consulted); `assertSafeClientFilename` (rejects `/`, `\`, `..`); server-chosen `screenshotRelPath` (`<feedbackId>.<png\|jpg>`); `writeFeedbackScreenshot` (0700 dirs, relative-path return, stale other-ext sibling removed, partial-file unlink on failure); `resolveStoredScreenshotPath` (rejects absolute/`..`, enforces containment in data root); `screenshotContentType`; `parseMultipartFeedback` (binary-safe minimal multipart parser for the Node proxy — no `request.formData()` there, no new deps); coded `ScreenshotUploadError` (`invalid_screenshot_type` / `screenshot_too_large` / `screenshot_storage_failed`). |
| `worker/proxy.ts` | `FeedbackInput.screenshot?`; `recordFeedback` validates magic+size+filename BEFORE any insert, then inserts + stores + updates `screenshot_path` inside one better-sqlite3 transaction — storage failure rolls back to no row. File-less flow unchanged. |
| `scripts/proxy.ts` | `POST /__veyra/feedback` intercept: multipart branch (text fields + `screenshot` file) alongside the byte-identical JSON flow. Coded errors map to 400 `invalid_screenshot_type` / 413 `screenshot_too_large` / 500; everything else keeps the legacy 400. |
| `lib/feedback.ts` | `FeedbackRow.screenshot_path`; `SubmitFeedbackInput.screenshot?` passed through to `recordFeedback`; worker Playwright capture job skipped when an upload is present (item already has its image). |
| `app/api/feedback/route.ts` | POST multipart branch via built-in `request.formData()` (empty file part = no upload); same caps → 400/413/500 mapping; JSON flow untouched. |
| `app/api/feedback/[id]/screenshot/route.ts` | GET: serves upload first (ext-derived content-type), falls back to legacy `feedback_attachments` row unchanged; optional `?slug=` scoping — mismatch is 404, never 403. POST: attaches `screenshot` to an existing item (same validation; optional `slug` field/query scoping, 404 on mismatch; storage error → 500, row untouched). |
| `app/feedback/page.tsx` + `app/feedback/upload-form.tsx` (new) | Inbox (the existing feedback surface; 3.x spec pages have no feedback surface so nothing was built there): `hasScreenshot` now also true for uploads, thumbnails render through the same route, and items without a shot get a client upload form (PNG/JPEG ≤5 MiB, slug-scoped POST + refresh). Baseline preview overlay untouched. |

## Test summary

- New suites: `lib/feedback-screenshots.test.ts` (15: magic accept/reject incl. GIF/text/truncated/empty, exact 5 MiB cap, traversal-filename rejection, rel-path shape, 0700 dirs, PNG+JPEG recordFeedback round-trip, file-less NULL flow, GIF/oversize/traversal/storage-error → no row, multipart parser incl. binary CRLF round-trip + malformed → throw) and `app/api/feedback/screenshot-upload.test.ts` (9: multipart PNG/JPEG create + serve with content-types, GIF 400, oversize 413, traversal 400 + neutralized, JSON flow unchanged, slug-mismatch 404 vs hit 200, attach-POST + mismatch/missing/bad-id/unknown-id guards). **24/24 pass.**
- Full suite: `npm test` → **302 passed, 4 failed** — the 4 failures are `lib/seed.test.ts` (Postgres-backed preview seeding) and fail identically on the clean BASE tree (verified via `git stash`), i.e. pre-existing environment failures, not regressions. `npx tsc --noEmit` clean.

## Concerns / deferred

- `recordFeedback`'s transaction does sync file I/O inside the better-sqlite3 transaction callback — correct here (single-process SQLite, local disk), but a future multi-writer move off better-sqlite3 would need the store-then-insert split re-examined.
- Legacy Playwright `feedback_attachments` flow and the new `screenshot_path` column coexist; the inbox prefers the upload. No backfill or dedup between the two stores.
- Proxy `readBody` still buffers the whole upload (needed for the no-dep parser); the 5 MiB cap is enforced post-buffer. A hostile >100 MiB body could spike proxy memory — acceptable on the localhost trust boundary, but worth a `Content-Length` pre-check if the proxy is ever exposed.
- An upload that replaces an existing shot of the other extension removes the stale sibling; same-extension re-uploads simply overwrite.
