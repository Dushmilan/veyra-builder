# Agent logs — `2026-12-26-deepseek-demo-legacy-scope-fix`

Model (all roles): `opencode-go/deepseek-v4.1-flash`. Implement mode: `legacy`.

| File | Contents |
| --- | --- |
| `session-*.md` | Full readable transcripts for all 7 agent sessions (user prompts, assistant text, reasoning, tool calls and outputs) |
| `opencode-transcript.json` | Same transcripts as structured JSON (sessions → messages → parts) |
| `opencode-sessions.json` | Session metadata, model, tokens, timestamps |
| `builder-agent-runs.json` | Builder `agent_runs` rows (7 agent invocations, stage, attempt, usage, timing, tool/edit counts) |
| `builder-iteration-stages.json` | All stage records including full plan artifacts (`allowedPaths`, `architectureDecisions`, gate results) |
| `builder-iterations.json` | Iteration status and clarification error |
| `plan-contract-stability.jsonl` | H-08 plan-contract stability samples (2) |
| `legacy.log`, `legacy-result.json`, `results.json`, `run-config.json` | Benchmark runner logs and structured results |
| `opencode-home/opencode.log` | Raw OpenCode daemon log |
| `opencode-home/opencode.db` (+ `-wal`/`-shm`) | Raw OpenCode session SQLite DB |
| `opencode-home/shell/`, `shell-outputs/` | Shell command outputs captured by OpenCode |
| `context/` | Context markdown snapshots recorded during the run |

Totals: 296,147 input / 68,220 output tokens, 129 tool calls, 12 edit calls, 7 agent runs.
