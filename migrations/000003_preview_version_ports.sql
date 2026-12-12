-- Per-version bound ports for the active preview procs.
-- findVersionPorts scans upward from the org_ports base pair (the old
-- version keeps its ports until the flip), so the actually bound ports
-- differ per version. Persisting them on the version row lets route()
-- resolve the exact ports after a Builder restart, when the in-memory
-- route table is empty. Forward-only; existing rows keep NULL ports and
-- fall back to the org_ports base pair.

ALTER TABLE preview_versions ADD COLUMN api_port INTEGER;
ALTER TABLE preview_versions ADD COLUMN web_port INTEGER;
