import { getDb, runMigrations } from "./db";

/**
 * Review capture rows (`review_captures`, migration 000009): the
 * candidate/reference screenshot sets the review stage judges.
 *
 * `kind='candidate'` rows are written by the capture worker for the
 * version under review; on promote, the pipeline re-labels that
 * version's rows `reference` so the next review can diff against them
 * (Task 10 owns the re-label — nothing here flips kinds).
 */

export type ReviewCaptureKind = "candidate" | "reference";

export interface ReviewCapture {
  id: number;
  version_id: number;
  attempt: number;
  kind: string;
  page_key: string;
  viewport_json: string | null;
  path: string;
  sha256: string | null;
  created_at: string;
}

export interface RecordCaptureInput {
  versionId: number;
  attempt: number;
  kind: ReviewCaptureKind;
  pageKey: string;
  viewport?: { width: number; height: number } | null;
  path: string;
  sha256?: string | null;
}

export interface CapturesForVersionOptions {
  attempt?: number;
  kind?: ReviewCaptureKind;
}

/**
 * Insert one capture row and return it. Fails closed on a bad kind or
 * an empty page key/path; an unknown version id fails on the FK.
 */
export function recordCapture(input: RecordCaptureInput): ReviewCapture {
  if (input.kind !== "candidate" && input.kind !== "reference") {
    throw new Error(`recordCapture: kind must be candidate|reference, got ${JSON.stringify(input.kind)}`);
  }
  if (!input.pageKey || input.pageKey.trim().length === 0) {
    throw new Error("recordCapture: pageKey must not be empty");
  }
  if (!input.path || input.path.trim().length === 0) {
    throw new Error("recordCapture: path must not be empty");
  }
  runMigrations();
  const row = getDb()
    .prepare(
      `INSERT INTO review_captures (version_id, attempt, kind, page_key, viewport_json, path, sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`
    )
    .get(
      input.versionId,
      input.attempt,
      input.kind,
      input.pageKey,
      input.viewport ? JSON.stringify(input.viewport) : null,
      input.path,
      input.sha256 ?? null
    ) as ReviewCapture;
  return row;
}

/** Captures recorded for one version, optionally filtered by attempt/kind. */
export function capturesForVersion(versionId: number, opts: CapturesForVersionOptions = {}): ReviewCapture[] {
  runMigrations();
  return getDb()
    .prepare(
      `SELECT * FROM review_captures
       WHERE version_id = ? AND (? IS NULL OR attempt = ?) AND (? IS NULL OR kind = ?)
       ORDER BY id ASC`
    )
    .all(versionId, opts.attempt ?? null, opts.attempt ?? null, opts.kind ?? null, opts.kind ?? null) as ReviewCapture[];
}

/**
 * Re-label one promoted version's candidate captures as `reference` rows
 * (the pipeline's promote step, Task 10). Optionally narrows to one
 * capture attempt. Returns the number of rows re-labeled; already-
 * reference rows are untouched, so a second call is a no-op.
 */
export function markCapturesReference(versionId: number, attempt?: number): number {
  if (!Number.isInteger(versionId) || versionId <= 0) {
    throw new Error(`markCapturesReference: versionId must be a positive integer, got ${JSON.stringify(versionId)}`);
  }
  runMigrations();
  const res = getDb()
    .prepare(
      `UPDATE review_captures SET kind = 'reference'
       WHERE version_id = ? AND kind = 'candidate' AND (? IS NULL OR attempt = ?)`
    )
    .run(versionId, attempt ?? null, attempt ?? null);
  return res.changes;
}

/**
 * Reference captures for an org slug: the `kind='reference'` rows of
 * the newest preview version of that org which carries any reference
 * rows (the last promoted version, once Task 10 re-labels on promote).
 * Returns [] when the org is unknown or nothing was ever promoted.
 * `attempt` optionally narrows to one capture attempt of that version.
 */
export function referenceCapturesFor(slug: string, opts: { attempt?: number } = {}): ReviewCapture[] {
  runMigrations();
  const row = getDb()
    .prepare(
      `SELECT MAX(v.id) AS id
       FROM preview_versions v
       JOIN preview_environments e ON e.id = v.environment_id AND e.kind = 'preview'
       JOIN organizations o ON o.id = e.organization_id AND o.slug = ?
       JOIN review_captures rc ON rc.version_id = v.id AND rc.kind = 'reference'`
    )
    .get(slug) as { id: number | null } | undefined;
  if (!row || row.id === null) return [];
  return capturesForVersion(row.id, { kind: "reference", attempt: opts.attempt });
}
