-- Phase 1.1: pin each org to the source SHA it was created from.
-- Forward-only; nullable so existing rows (and all prior suites) keep
-- working. Backfilled for acme by the provision path on next boot.
-- Existing orgs stay pinned: sync never auto-advances this column.

ALTER TABLE organizations ADD COLUMN baseline_sha TEXT;

ALTER TABLE organizations ADD COLUMN baseline_ref TEXT;
