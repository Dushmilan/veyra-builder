-- Customer screenshot attachments on feedback items (upload-based).
-- Forward-only migration. `screenshot_path` stores the Builder-data-root
-- relative path (`feedback/<slug>/<feedbackId>.<png|jpg>`); NULL when the
-- reporter attached no file. Validation (PNG/JPEG magic, 5 MiB cap) and the
-- server-chosen filename are enforced in lib/feedback-screenshots.ts —
-- parsing is the enforcement point, same convention as the other
-- feedback_items free-text fields.
ALTER TABLE feedback_items ADD COLUMN screenshot_path TEXT;
