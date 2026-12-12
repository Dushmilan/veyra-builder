# SDD ledger — plan: VEYRA Builder Alpha roadmap (phases executed inline via general subagents, no plan file)
- Task 4.1: complete (commits 83f1fc8..7682012, review clean)
- Task 4.1 Ruling: Important finding (id-scoped getSpec/PATCH, no slug ownership check) PARKED — mirrors feedback precedent and localhost-only trust boundary (global constraint) makes id enumeration a non-threat; 3.x must add slug + ownership check if server ever binds beyond loopback. Cost if wrong: cross-org spec read/transition by anyone holding a numeric id.
- Task 4.1 minors deferred (6): canTransitionSpec TypeError on corrupt from; regex-on-message HTTP mapping; cap-overflow paths untested; no route-level tests; beforeEach no table cleanup; updated_at only on status change. All for 3.x.
- Task 4.2: in progress (ses_d943ae8c8ffeOzdgZW77V4ZInl, touches lib/diffguard.ts + worker/validate.ts — dirty in tree, no overlap with 4.1 files).
