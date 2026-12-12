-- Task 9: link each iteration to the preview version it produced, record
-- failure reasons on the iteration, and per-item resolution notes on the
-- iteration_feedback link. Forward-only; all columns nullable so existing
-- rows (and all prior suites) keep working.

ALTER TABLE customization_iterations ADD COLUMN version_id INTEGER REFERENCES preview_versions(id);

ALTER TABLE customization_iterations ADD COLUMN error TEXT;

ALTER TABLE iteration_feedback ADD COLUMN note TEXT;
