# Superseded — R-007 architecture draft

These files are the mis-numbered draft originally written as R-007 (Business-Specific Application Architecture). Per the 2026-12-26 owner decision recorded in `docs/experiments/R-008-protocol.md`:

- R-007 is reserved for **Information Sufficiency and Decision Fidelity** (not started).
- The dynamic discovery / business-specific application architecture study is **R-008**; its authoritative design is `docs/experiments/R-008-protocol.md`, `R-008-contracts.md`, `R-008-businesses.json`, and `R-008-manifest.json`.

## What is kept here

- `R-007-protocol.md`, `R-007-businesses.json`, `R-007-manifest.json` — superseded design and briefs.
- `artifacts/baseline-inventory.json` — deterministic baseline inventory at `feat/builder-prereqs` commit `276c2345b4328aa6a9f7a68ebfd827f13c774acb`. Reusable as R-008 Phase 2 baseline inventory input if the owner re-freezes it under the R-008 manifest.
- `artifacts/reference/*.reference.json` and `artifacts/reference-freeze.json` — draft references authored before customer dossiers and before the R-008 reference schema (`source`, `sourceDossierSha256`, `expectedUncertainties`). They are **not valid R-008 references** and must be re-authored from the frozen briefs, dossiers, baseline inventory, and R-008 section 6 schema after the dossiers and oracle version are frozen.

## Status

Design-only archive. No model calls, no VEYRA generation runs, no token spend. Do not run or score against these drafts.
