import { describe, expect, test } from "vitest";
import {
  DEFAULT_TRANSIENT_RETRY_BACKOFF_MS,
  DEFAULT_TRANSIENT_RETRY_MAX,
  isTransientInfraError,
  transientRetryBackoffMs,
  transientRetryMax,
} from "./transient-retry";

describe("transient retry policy", () => {
  test("classifies only transport/provider/timeout messages as transient", () => {
    for (const message of [
      "opencode run exited 137 (wall-clock timeout 600s)",
      "review idle timeout: no OpenCode event for 240000ms",
      "fetch failed: ECONNRESET",
      "provider returned HTTP 503",
      "status 429 rate limit",
      "socket hang up",
      "upstream temporarily unavailable",
    ]) {
      expect(isTransientInfraError(message), message).toBe(true);
    }
    for (const message of [
      "deterministic acceptance checks failed: Reorder should render \"Yes\"",
      "gate scope validation failed: frontend/** only",
      "worktree integrity validation failed",
      "apply app spec failed: seed validation failed",
      "capture preflight failed: HTTP 404",
      "review schema: correction without critical/high defect",
    ]) {
      expect(isTransientInfraError(message), message).toBe(false);
    }
  });

  test("defaults are opt-in and env overrides accept non-negative integers", () => {
    expect(DEFAULT_TRANSIENT_RETRY_MAX).toBe(0);
    expect(transientRetryMax({})).toBe(0);
    expect(transientRetryMax({ BUILDER_TRANSIENT_RETRY_MAX: "2" })).toBe(2);
    expect(transientRetryMax({ BUILDER_TRANSIENT_RETRY_MAX: "0" })).toBe(0);
    expect(transientRetryMax({ BUILDER_TRANSIENT_RETRY_MAX: "-1" })).toBe(0);
    expect(transientRetryMax({ BUILDER_TRANSIENT_RETRY_MAX: "nope" })).toBe(0);

    expect(DEFAULT_TRANSIENT_RETRY_BACKOFF_MS).toBe(1500);
    expect(transientRetryBackoffMs({})).toBe(1500);
    expect(transientRetryBackoffMs({ BUILDER_TRANSIENT_RETRY_BACKOFF_MS: "0" })).toBe(0);
    expect(transientRetryBackoffMs({ BUILDER_TRANSIENT_RETRY_BACKOFF_MS: "25" })).toBe(25);
    expect(transientRetryBackoffMs({ BUILDER_TRANSIENT_RETRY_BACKOFF_MS: "-1" })).toBe(1500);
  });
});
