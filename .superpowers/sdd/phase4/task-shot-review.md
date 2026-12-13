# Task-shot review — screenshot attachments on feedback items

- Diff range: `3cd3cd7..628bb2d` (1 commit), reviewed via `.superpowers/sdd/phase4/task-shot-review-package.md` + source reads.
- Baseline failures: 4 `lib/seed.test.ts` failures noted as pre-existing on clean BASE — taken as controller-established, not re-litigated.

## SPEC — ✅ (all numbered deliverables met)

1. **Append-only migration**: `migrations/000008_feedback_screenshots.sql` is new, `ALTER TABLE feedback_items ADD COLUMN screenshot_path TEXT` (nullable, no default). No landed migration edited (stat shows only the new file).
2. **Ingest on all three paths** (`worker/proxy.ts:223-275`, `scripts/proxy.ts` multipart branch, `app/api/feedback/route.ts:postMultipart`):
   - Magic bytes only (`lib/feedback-screenshots.ts:51-59` PNG `89 50 4E 47` / JPEG `FF D8 FF`; GIF/text/truncated/empty → null; extension/MIME never consulted).
   - Exact cap `SCREENSHOT_MAX_BYTES = 5*1024*1024` (`lib/feedback-screenshots.ts:27`), `>` comparison (`:76`) so exactly-at-cap passes; coded mapping wrong-magic → 400 `invalid_screenshot_type`, oversize → 413 `screenshot_too_large`, storage → 500 (both proxy and app routes).
   - Server-chosen `<id>.<ext>` (`screenshotRelPath`, `lib/feedback-screenshots.ts:87-95`); client name never used for storage; separators/traversal rejected fail-closed (`assertSafeClientFilename`, `:66-71`).
   - Stored under `data/feedback/<slug>/` with `mkdirSync recursive mode 0700` + `chmodSync 0700` (`:117-118`); DB holds relative path only (tests assert no leading `/`).
   - Validate-before-insert holds (pre-insert `validateFeedbackScreenshot` at `worker/proxy.ts:230`); store happens inside the same better-sqlite3 transaction (`:246-274`) so storage failure rolls back to no row — ordering is validate-before + store-inside-txn rather than literal store-before-insert, but the required effect (no row on storage failure) is met and covered by the `storerr` test. File-less flow unchanged (empty/absent file → null; JSON branch untouched).
3. **Retrieval + inbox**: `GET app/api/feedback/[id]/screenshot/route.ts:53-109` serves upload first (ext-derived content-type), falls back to legacy `feedback_attachments` unchanged; optional `?slug=` mismatch → 404 with `unknown feedback id`, never 403 (`:69-71`, POST `:135-137`). Inbox `app/feedback/page.tsx` only widens `hasScreenshot` and adds `ScreenshotUploadForm` for shot-less items — existing surface, no new page route; no preview-overlay files in the stat.
4. **Tests**: `lib/feedback-screenshots.test.ts` (magic accept/reject, exact cap + at-cap insert, traversal, rel-path, 0700, PNG/JPEG round-trip, NULL file-less, GIF/oversize/traversal/storage-error → no row, binary-CRLF parser round-trip + malformed throw) and `app/api/feedback/screenshot-upload.test.ts` (multipart PNG/JPEG create+serve with content-types, GIF 400, oversize 413, traversal 400, JSON NULL unchanged, slug-mismatch 404 vs 200, attach-POST + guards). Meaningful and matched to the spec.

Global constraints: no new deps (only `node:fs`/`node:path` + existing lib), no new infra (BUILDER_DATA_DIR-aware), localhost-only comments, no `Modern-Clickup` paths or `:3000`/`:18080` binds in the diff.

## QUALITY — approved (no Critical/Important; 4 Minor below)

- **Minor** `lib/feedback-screenshots.ts:188,193` — double CRLF strip in `parseMultipartFeedback`: part-level trailing `CRLF` is stripped at `:188`, then content-level `CRLF` is stripped again at `:193`. A file whose true bytes end in `0D 0A` loses 2 bytes on store (framing CRLF vs content CRLF conflated). PNG/JPEG vectors don't end in CRLF so tests pass; impact is corrupt-tail on CRLF-terminated binaries. Fix: strip framing CRLF once (track boundary offset instead of stripping twice).
- **Minor** `lib/feedback-screenshots.ts:180` — naive `text.split(delimiter)` has no delimiter-collision guard: file bytes containing the literal `--<boundary>` string split the part early (truncated/corrupt store, likely validation failure). Low probability with random boundaries on a localhost boundary, inherent to a no-dep parser; acceptable but worth a comment/test.
- **Minor** `app/api/feedback/[id]/screenshot/route.ts:72-88` — tampered stored path (`resolveStoredScreenshotPath` → null) returns `screenshot file missing` 404 immediately, skipping the legacy `feedback_attachments` fallback that a merely-missing file gets. Secure default (still 404), but inconsistent; fallback should apply to both cases.
- **Minor** `lib/feedback-screenshots.ts:68` — `assertSafeClientFilename` rejects any `".."` substring, so benign `shot..png` fails closed as `invalid_screenshot_type`. Harmless (server ignores the name anyway) but stricter than "separators/traversal segments"; segment-wise check (`split(/[/\\]/)` + `=== '..'`) would suffice.

## ⚠️ Could not verify from the diff alone

- Test execution (24/24 new, 302 passed / 4 failed full suite) and `tsc --noEmit` — no test output in the package.
- Exhaustive "preview overlay untouched" — confirmed by file list, but overlay path inventory lives outside the diff.
- Runtime 0700 under differing umasks, orphan-file-on-crash window (sync write inside txn commits file before DB commit), and `Content-Length` pre-check DoS posture — localhost-acceptable, noted in the implementer report.
- Absence of out-of-diff side effects (ports, `Modern-Clickup` tree, pushed commits).
