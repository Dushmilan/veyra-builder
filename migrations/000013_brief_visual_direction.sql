-- Persist the customer's visual direction alongside the brief so discovery
-- and later iterations can translate it into an App Spec app.theme.
-- Forward-only; plain ADD COLUMN with a default for existing revisions.

ALTER TABLE customization_brief_revisions ADD COLUMN visual_direction TEXT NOT NULL DEFAULT '';
