# Context Deduplication A/B Experiment (Issue #7 / H4)

## Why this exists

Plan, implement, and review prompts repeat project context, the customization
brief/blueprint, the current App Spec, the task contract, and evidence. Context
deduplication was deferred because the research on prompt length versus
repetition is mixed: shorter prompts may reduce latency/tokens, but removing
context can also hurt correctness or visual review quality.

This experiment is **opt-in only**. Default production prompt assembly is
unchanged. No default behavior is switched unless a controlled A/B shows
non-inferior correctness gates and review outcomes first, and lower
latency/token cost second.

## Arms and configuration

| Arm | Flag | Prompt assembly | Measurement |
| --- | --- | --- | --- |
| production default | unset / `off` / invalid | baseline (byte-for-byte unchanged) | disabled (no record written) |
| baseline experiment arm | `BUILDER_CONTEXT_DEDUP_AB=baseline` | baseline (byte-for-byte unchanged) | JSONL record written |
| dedup experiment arm | `BUILDER_CONTEXT_DEDUP_AB=dedup` | deduplicated | JSONL record written |

Env vars:

- `BUILDER_CONTEXT_DEDUP_AB`: `baseline` or `dedup` to activate an arm.
  Unset/empty/`off`/`false`/`0`/invalid values fail safe to the default
  baseline with no recording.
- `BUILDER_CONTEXT_DEDUP_RESULTS_PATH`: optional JSONL output path (default
  `data/experiments/context-dedup.jsonl`).
- `BUILDER_CONTEXT_DEDUP_INPUT_USD_PER_M` and
  `BUILDER_CONTEXT_DEDUP_OUTPUT_USD_PER_M`: optional USD per million tokens for
  cost reporting. When unset, cost fields are `null` (never fabricated).
- `PipelineDeps.contextDedup?: "baseline" | "dedup" | "off"`: explicit
  programmatic override for tests/scripts; defaults to the env resolution.

Production worker processes use the env flag. Restart the worker (or set the
flag per process) when switching arms so a single process does not mix arms of
a controlled run.

## What deduplication does (safe, lossless scope)

`worker/context-dedup.ts` parses the already-assembled prompt and only removes
exact duplicate payloads (canonical JSON equality):

- context sections: `BUSINESS PROFILE DATA`, `CUSTOMIZATION BRIEF DATA`,
  `CURRENT APP SPEC DATA`, and `PROJECT CONTEXT`;
- exact duplicate spec copies: `brief.blueprint.spec` / current
  `app-spec/app.json` matching `TASK CONTRACT appSpec` (the task contract JSON
  is **never** rewritten; earlier copies are replaced by a pointer to the
  contract copy with a SHA-256);
- exact duplicate context payloads between context sections (later copy ->
  pointer to the retained copy);
- exact duplicate instruction lines inside `REVIEW CRITERIA` (if any).

Every removal keeps the section markers and instructions, leaves the retained
copy in the same prompt, and inserts an explicit pointer naming the retained
copy and its SHA-256. Near-duplicates (different specs, paraphrased rules,
semantic overlap) are left untouched. Because each agent turn runs as an
independent standalone `opencode run` process, cross-turn context sharing is
out of scope; dedup is within one prompt turn.

Baseline (`variant: "baseline"` or flag off) is a strict identity transform and
preserves the previous prompt byte-for-byte.

## Measurement model

When an explicit arm is active, `worker/pipeline.ts` tracks one record per
pipeline run (`iterationId`, `slug`, `kind`, `arm`). Prompt assembly metadata
is captured for plan/implement/review turns, wall-clock and per-turn duration
are measured, and normalized agent usage is summed. Records append as JSONL to
`data/experiments/context-dedup.jsonl` (or the configured path).

Results schema (`schemaVersion: 1`, experiment `"context-dedup"`), **quality
fields first, performance fields second**:

```jsonc
{
  "schemaVersion": 1,
  "experiment": "context-dedup",
  "recordedAt": "2026-01-01T00:00:00.000Z",
  "iterationId": 12,
  "slug": "acme",
  "kind": "iteration",                // or "generate"
  "arm": "baseline",                  // "baseline" | "dedup"
  "quality": {
    "planSchemaOk": true,
    "planAttempts": 1,
    "implementCommitOk": true,
    "implementAttempts": 1,
    "gatesOk": true,
    "gateFailureAttempts": 0,
    "gateFailureCount": 0,
    "validationOk": true,
    "scopeOk": true,
    "reviewPassed": true,
    "reviewVerdict": "pass",          // "pass" | "correction" | null
    "reviewBlockingDefects": 0,
    "reviewDefectCount": 0,
    "reviewVerdictMismatch": false,
    "reviewAttempts": 1,
    "reviewBlockingAttempts": 0,
    "corrections": 0,
    "completed": true,
    "escalated": false,
    "failed": false,
    "paused": false,
    "cancelled": false,
    "finalStatus": "completed",
    "qualityPass": true
  },
  "performance": {
    "wallClockMs": 12345,
    "agentTurns": 3,
    "agentDurationMs": 11000,
    "promptAssembly": {
      "variant": "baseline",
      "prompts": [
        {
          "stage": "plan",            // plan | implement | review
          "variant": "baseline",
          "applied": false,
          "originalChars": 12000,
          "finalChars": 12000,
          "charsSaved": 0,
          "duplicatesRemoved": []
        }
      ],
      "originalChars": 24000,
      "finalChars": 24000,
      "charsSaved": 0
    },
    "tokens": { "input": 1000, "output": 200, "total": 1200 },
    "cost": {
      "currency": "USD",
      "inputUsd": null,               // populated only when rates are configured
      "outputUsd": null,
      "totalUsd": null,
      "pricingConfigured": false
    },
    "turns": [
      { "stage": "plan", "durationMs": 4000, "usage": { "input": 300, "output": 60, "total": 360 }, "costUsd": null }
    ]
  }
}
```

Dedup records additionally include `duplicatesRemoved` entries
(`from`, `retainedIn`, `sha256`, `detail`) and positive `charsSaved`.

## Experiment procedure

1. **Freeze the task set.** Use equivalent, realistic tasks (e.g. the same
   brief/feedback batch seeded into paired orgs/worktrees, or a fixed list of
   representative iterations). Keep model pins, timeouts, budget, brief,
   feedback, and capture targets identical between arms.
2. **Run paired/alternating arms.** For each replicate, run one baseline arm
   (`BUILDER_CONTEXT_DEDUP_AB=baseline`) and one dedup arm
   (`BUILDER_CONTEXT_DEDUP_AB=dedup`) on the same task. Alternate order across
   replicates to reduce time/load bias. Use enough replicates (suggest at least
   5 per arm; the report supports `--min-samples`).
3. **Collect records.** Records accumulate in
   `data/experiments/context-dedup.jsonl` (or
   `BUILDER_CONTEXT_DEDUP_RESULTS_PATH`). Keep the file for the whole run; do
   not mix unrelated experiments into it.
4. **Generate the report (quality first):**

   ```bash
   npx tsx scripts/context-dedup-report.ts --min-samples 5
   # raw JSON:
   npx tsx scripts/context-dedup-report.ts --min-samples 5 --json
   # custom file:
   npx tsx scripts/context-dedup-report.ts --file /path/to/results.jsonl --min-samples 5
   ```

5. **Inspect quality before cost.** The report's `quality` section and its
   markdown section come first. Check `quality.nonInferiority.checks`:
   - `qualityPassRate`, `completedRate`, `gatesOkRate`, `reviewPassRate` must
     be at least baseline (higher is better);
   - `escalatedRate`, `meanReviewBlockingDefects` must be at most baseline
     (lower is better).
   `insufficient_data` means sample counts/metrics are missing. Any failed
   check yields `inferior` and `recommendedVariant: "baseline"`.
6. **Only then read performance.** `performance.byArm` reports wall-clock
   mean/median, agent duration, token totals/mean, optional cost, and prompt
   chars saved. Performance never overrides a quality failure.
7. **Decide explicitly.** `recommendedVariant` is informational. The default
   production configuration stays baseline; a positive non-inferior-quality
   result plus desired latency/token savings is required before an operator
   changes wiring or defaults in a follow-up change. Never flip the default
   based on a single run or unbalanced samples.

## Acceptance tests and deterministic harness

`worker/context-dedup.test.ts` and the pipeline test
`context dedup A/B experiment pipeline wiring` in `worker/pipeline.test.ts`
cover:

- flag off/unset preserves baseline prompts and writes no measurement record;
- explicit baseline arm is byte-for-byte identical to the default assembly;
- dedup arm removes exact duplicate spec/context copies while keeping all
  required markers, instructions, untrusted fencing, brief unique fields, and
  the authoritative task contract intact;
- near/different specs are not deduplicated;
- review prompt dedup pass is safe/no-op when no duplicate payload exists and
  measurement callback metadata (prompt metadata, duration, usage) is captured;
- measurement records carry quality metrics before performance, token/cost
  fields, JSONL round-trip, and the report prioritizes quality outcomes before
  performance; quality regression keeps the recommendation on baseline even if
  faster/cheaper.

## Limitations / follow-ups

- Single-prompt dedup only; cross-turn context sharing/session reuse is not
  attempted because each stage runs as a standalone process.
- Exact-duplicate matching only; semantic/paraphrased repetition remains.
- Quality metrics are pass/fail gates/review outcomes, not fine-grained
  semantic equivalence across all acceptance criteria; use a representative,
  sufficiently large task set.
- USD cost is optional and depends on configured per-million rates; token usage
  comes from the agent runner's normalized usage.
- Live A/B runs require real agent credentials and preview infrastructure; the
  automated tests cover the flag, prompt transformation, measurement capture,
  JSONL persistence, and report/decision ordering deterministically.
