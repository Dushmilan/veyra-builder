/**
 * Bounded transient-pause handling. A paused iteration normally waits for an
 * explicit operator resume. When BUILDER_TRANSIENT_RETRY_MAX > 0, the pipeline
 * may resume automatically after a pause caused by a clearly transient
 * infrastructure error (provider/network/timeout), capped per
 * iteration+attempt+stage by persisted failed stage rows. Safety failures
 * (acceptance checks, worktree corruption, gates, scope violations) never
 * match and still wait for an operator.
 */

export const DEFAULT_TRANSIENT_RETRY_MAX = 0;
export const DEFAULT_TRANSIENT_RETRY_BACKOFF_MS = 1_500;

const TRANSIENT_ERROR_PATTERN =
  /wall-clock timeout|review idle timeout|\b(?:ECONNRESET|ETIMEDOUT|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EPIPE)\b|socket hang up|fetch failed|rate limit|overloaded|temporarily unavailable|HTTP\s+(?:429|502|503|504)\b|status\s+(?:429|502|503|504)\b/i;

/** True only for transient transport/provider/timeout messages. */
export function isTransientInfraError(message: string): boolean {
  return TRANSIENT_ERROR_PATTERN.test(message);
}

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

/** Auto-resume attempts per failed stage row (default 0 = disabled). */
export function transientRetryMax(env: Partial<NodeJS.ProcessEnv> = process.env): number {
  return (
    parseNonNegativeInt(env.BUILDER_TRANSIENT_RETRY_MAX) ??
    DEFAULT_TRANSIENT_RETRY_MAX
  );
}

/** Delay before automatic resume after a transient pause. */
export function transientRetryBackoffMs(
  env: Partial<NodeJS.ProcessEnv> = process.env
): number {
  return (
    parseNonNegativeInt(env.BUILDER_TRANSIENT_RETRY_BACKOFF_MS) ??
    DEFAULT_TRANSIENT_RETRY_BACKOFF_MS
  );
}
