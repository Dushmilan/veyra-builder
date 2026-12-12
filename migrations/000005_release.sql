-- Task 10: approval freeze + production release bookkeeping.
-- Forward-only; all columns nullable so existing rows (and all prior
-- suites) keep working.
--
-- customer_approvals gains the frozen identity captured at approval time:
-- the org-branch SHA and the version's artifact digest. ANY post-approval
-- commit moves the branch HEAD, and approvalStatus() compares the live HEAD
-- against frozen_commit_sha — a mismatch flips the approval invalid without
-- any UPDATE to the row (the stored `valid` flag is only the operator's
-- explicit revoke; HEAD drift is computed).
--
-- production_releases gains the rebuild/prod identity: the frozen SHA the
-- clean rebuild ran from, the prod DB name, the pre-flip pg_dump snapshot,
-- the bound prod ports, and the superseded release this one replaced (the
-- rollback target). Rollback restores the dump + restarts the prior release;
-- `migrate down` is never used.

ALTER TABLE customer_approvals ADD COLUMN frozen_commit_sha TEXT;

ALTER TABLE customer_approvals ADD COLUMN frozen_artifact_digest TEXT;

ALTER TABLE production_releases ADD COLUMN frozen_commit_sha TEXT;

ALTER TABLE production_releases ADD COLUMN prod_db_name TEXT;

ALTER TABLE production_releases ADD COLUMN prior_release_id INTEGER REFERENCES production_releases(id);

ALTER TABLE production_releases ADD COLUMN api_port INTEGER;

ALTER TABLE production_releases ADD COLUMN web_port INTEGER;

ALTER TABLE production_releases ADD COLUMN approval_id INTEGER REFERENCES customer_approvals(id);
