# SDD ledger — plan: VEYRA Builder Alpha roadmap (phases executed inline via general subagents, no plan file)
- Task 4.1: complete (commits 83f1fc8..7682012, review clean)
- Task 4.1 Ruling: Important finding (id-scoped getSpec/PATCH, no slug ownership check) PARKED — mirrors feedback precedent and localhost-only trust boundary (global constraint) makes id enumeration a non-threat; 3.x must add slug + ownership check if server ever binds beyond loopback. Cost if wrong: cross-org spec read/transition by anyone holding a numeric id.
- Task 4.1 minors deferred (6): canTransitionSpec TypeError on corrupt from; regex-on-message HTTP mapping; cap-overflow paths untested; no route-level tests; beforeEach no table cleanup; updated_at only on status change. All for 3.x.
- Task 4.2: in progress (ses_d943ae8c8ffeOzdgZW77V4ZInl, touches lib/diffguard.ts + worker/validate.ts — dirty in tree, no overlap with 4.1 files).
- Task 4.2: review SPEC ✅ / QUALITY needs-work (1 Important open, 4 minors deferred).
- Task 4.2 minors deferred (4): destructive-drop mislabel for non-additive ops; allowlist rejects legit additive VIEW/TRIGGER/bare ADD; override regex not comment-anchored + misses $$ quoting; no test for unreadable-patch fail-closed branch.
- Task 4.2: fix round 1/5 dispatched (override enforcement: publish blocks auto-publish on override without explicit opt-in).
- Task 4.2: fix round 1/5 (1 addressed, 0 open — override enforcement; commits c9c3cdf..0480feb)
- Task 4.2: complete (re-review ADDRESSED, no new breakage). Concerns triaged: legacy rows without flag fail open — accepted (predate feature, correct migration path); publishVersion not verifying validation ok — deferred to final whole-branch review list.
