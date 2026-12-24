# R-006 Frozen Policy Versions

**Status:** frozen policy versions for implementation planning; **not implementation authorization**  
**Owner:** Dushmilan  
**Approved / frozen:** 2026-12-25  
**Normative oracle:** `docs/experiments/R-005-verification-contract.md` (unchanged)  
**Review package:** `docs/experiments/R-006-architecture-review-package.md`  
**Digest manifest:** `docs/experiments/R-006-policy-versions/R-006-policy-versions-manifest.json`

This directory freezes the option selections approved by owner Dushmilan on 2026-12-25 into explicit, content-addressed policy version artifacts. It records policy semantics only. It does not implement authentication, projections, rules, validation, remediation, shadow diagnostics, activation controls, migrations, or any M0–M6 milestone.

## Frozen artifacts

| File | Policy | Version | Selected option(s) |
|---|---|---|---|
| `PD-01-identity-authorization-v1.json` | PD-01 | 1.0.0 | S1 Builder-local operator credentials/sessions; single organization-owner authorizer; immutable exact-binding authorization events |
| `PD-02-discovery-classification-v1.json` | PD-02 | 1.0.0 | Narrow allowlist of discovery-relevant fields; all other/new fields fail closed |
| `PD-03-rule-registry-v1.json` | PD-03 | 1.0.0 | Versioned code-defined deterministic rule registry; Dushmilan as policy owner for classification/conflict-group definitions and version approval |
| `PD-04-rename-equivalence-v1.json` | PD-04 | 1.0.0 | No semantic rename/move equivalence initially; fail closed, recompute `E`, fresh resolution/authorization, no prior authorization transfer |
| `PD-05-legacy-remediation-v1.json` | PD-05 | 1.0.0 | Strategy C — hybrid remediation; production census not applicable; no grandfathering |
| `PD-06-activation-shadow-v1.json` | PD-06 | 1.0.0 | Staged + shadow first; shadow diagnostics never write `verified_complete`; rollback stops admissions without marking legacy verified |

The exact SHA-256 digest and byte length for each frozen file are recorded in `R-006-policy-versions-manifest.json`. Digests are computed over the exact UTF-8 file bytes. Artifact identities and versions are the values inside each JSON file (`policyId`, `policyVersion`, `frozenArtifactId`).

## Freeze rules

1. A frozen policy version changes only through a new explicit version and policy-owner approval recorded with a new digest; edits in place are not an approval mechanism.
2. Admission manifests pin the applicable policy versions and digests (`PD-02` catalog, `PD-03` registry/rules, `PD-04` equivalence policy, and the general policy reference set in the review package). Unknown required versions fail closed.
3. These artifacts remain subordinate to the R-005 verification contract. They do not relax canonicalization, completeness, freshness, authorization, persistence, or enforcement requirements.
4. The prevention principle is frozen into the selected policies: normal write paths must never create unverified legacy states; legacy rows are historical evidence requiring remediation, never an outcome of a normal write path.
5. No production database exists, so the production census remains **NOT APPLICABLE — NO PRODUCTION DATASET**; no production migration readiness or production legacy backlog is claimed.

## Authorization boundary

Policy version freezing completes the policy-level portion of the R-006 architecture review. It does **not** authorize implementation. No production code, schema, migration, gate, executable validator, fixture, or test was changed here, and no model calls, commits, or pushes were made. M0–M6 remain unauthorized and require a separate implementation authorization.
