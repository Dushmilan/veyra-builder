import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, runMigrations } from "./db";
import {
  ARCHITECTURE_DECISIONS_SCHEMA,
  BASELINE_REFERENCE_POLICY_VERSION,
  type ArchitectureDecisions,
} from "./architecture-policy";
import { recordProvisionedBaselineLineage } from "./baseline-evolution";
import {
  approveProtectedChange,
  architectureArtifactForRecord,
  architectureDecisionsForRecord,
  architectureArtifactSha256,
  getArchitectureDecisionRecord,
  latestBaselineLineage,
  listApprovedArchitectureDecisionKeys,
  listArchitectureDecisionRecords,
  listBaselineLineages,
  listProtectedChangeApprovals,
  recordArchitectureDecisions,
  recordBaselineLineage,
} from "./architecture-decisions-store";

const TEST_DB = join(tmpdir(), `veyra-arch-policy-${process.pid}.db`);
const TEST_DATA = join(tmpdir(), `veyra-arch-policy-data-${process.pid}`);

const ARTIFACT: ArchitectureDecisions = {
  schema: ARCHITECTURE_DECISIONS_SCHEMA,
  policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
  baselineRef: "feat/builder-prereqs",
  decisions: [
    {
      id: "keep-runtime",
      component: "app_spec_runtime",
      treatment: "retain",
      requirementRefs: ["brief:entities"],
      justification: "App Spec v1 expresses the domain model and workflows.",
      consequences: "Platform runtime contract stays intact.",
      paths: ["app-spec/app.json"],
    },
    {
      id: "introduce-scheduling",
      component: "scheduling",
      treatment: "introduce",
      requirementRefs: ["brief:capacity"],
      justification: "Capacity scheduling is not represented by baseline collaboration screens.",
      consequences: "New frontend scheduling module plus dedicated views.",
      paths: ["frontend/features/scheduling/**"],
    },
    {
      id: "extend-auth-ui",
      component: "baseline_auth_platform",
      treatment: "extend",
      requirementRefs: ["brief:sso"],
      justification: "Show business-specific SSO instructions on sign-in.",
      consequences: "Sign-in UI changes; authentication stays platform-owned.",
      paths: ["frontend/app/(auth)/login/page.tsx"],
    },
  ],
};

beforeAll(() => {
  process.env.BUILDER_DB_PATH = TEST_DB;
  process.env.BUILDER_DATA_DIR = TEST_DATA;
  closeDb();
  rmSync(TEST_DB, { force: true });
  rmSync(TEST_DATA, { recursive: true, force: true });
  runMigrations();
  getDb()
    .prepare("INSERT INTO organizations (id, slug, name) VALUES (1, 'clinic-stock', 'Clinic Stock')")
    .run();
});

afterAll(() => {
  closeDb();
  rmSync(TEST_DB, { force: true });
  rmSync(TEST_DATA, { recursive: true, force: true });
});

describe("architecture decisions store", () => {
  test("records decisions immutably with classification and artifact hash", () => {
    const record = recordArchitectureDecisions({
      slug: "clinic-stock",
      organizationId: 1,
      iterationId: 10,
      scope: "generate",
      artifact: ARTIFACT,
    });
    expect(record.id).toMatch(/^arch_/);
    expect(record.artifact_sha256).toBe(architectureArtifactSha256(ARTIFACT));
    expect(record.policy_version).toBe(BASELINE_REFERENCE_POLICY_VERSION);
    expect(record.baseline_ref).toBe("feat/builder-prereqs");
    expect(architectureArtifactForRecord(record.id)).toEqual(ARTIFACT);
    expect(listArchitectureDecisionRecords({ slug: "clinic-stock" })).toHaveLength(1);

    const items = architectureDecisionsForRecord(record.id);
    expect(items).toHaveLength(3);
    const auth = items.find((item) => item.decision_key === "extend-auth-ui")!;
    expect(auth.approval_required).toBe(1);
    expect(auth.approval_status).toBe("pending");
    expect(auth.approved).toBe(false);
    expect(JSON.parse(auth.protected_invariants_json)).toContain("authentication_authorization");
    const scheduling = items.find((item) => item.decision_key === "introduce-scheduling")!;
    expect(scheduling.approval_required).toBe(0);
    expect(scheduling.approval_status).toBe("not_required");
    expect(scheduling.approved).toBe(true);

    expect(() =>
      getDb()
        .prepare("UPDATE architecture_decision_records SET scope = 'tampered' WHERE id = ?")
        .run(record.id)
    ).toThrow(/immutable/);
    expect(() =>
      getDb().prepare("DELETE FROM architecture_decision_records WHERE id = ?").run(record.id)
    ).toThrow(/cannot be deleted/);
    expect(() =>
      getDb()
        .prepare("UPDATE architecture_transformation_decisions SET treatment = 'remove' WHERE record_id = ?")
        .run(record.id)
    ).toThrow(/immutable/);
  });

  test("requires explicit recorded approvals for protected-invariant decisions", () => {
    const [record] = listArchitectureDecisionRecords({ slug: "clinic-stock" });
    const approval = approveProtectedChange({
      organizationSlug: "clinic-stock",
      decisionKey: "extend-auth-ui",
      invariants: ["authentication_authorization"],
      approver: "Dushmilan",
      approverRole: "owner",
      rationale: "SSO helper text only; auth behavior unchanged.",
    });
    expect(approval.id).toMatch(/^pca_/);
    expect(listApprovedArchitectureDecisionKeys("clinic-stock")).toEqual(["extend-auth-ui"]);
    expect(listProtectedChangeApprovals("clinic-stock")).toHaveLength(1);
    const items = architectureDecisionsForRecord(record.id);
    expect(items.find((item) => item.decision_key === "extend-auth-ui")!.approved).toBe(true);

    expect(() =>
      approveProtectedChange({
        organizationSlug: "clinic-stock",
        decisionKey: "extend-auth-ui",
        invariants: ["authentication_authorization"],
        approver: "Dushmilan",
        approverRole: "owner",
        rationale: "duplicate",
      })
    ).toThrow(/already exists/);
    expect(() =>
      approveProtectedChange({
        organizationSlug: "clinic-stock",
        decisionKey: "bad",
        invariants: ["unknown_invariant" as never],
        approver: "Dushmilan",
        approverRole: "owner",
        rationale: "bad",
      })
    ).toThrow(/unknown protected invariant/);
    expect(() =>
      getDb()
        .prepare("UPDATE protected_change_approvals SET rationale = 'tampered' WHERE id = ?")
        .run(approval.id)
    ).toThrow(/immutable/);
    expect(() =>
      getDb().prepare("DELETE FROM protected_change_approvals WHERE id = ?").run(approval.id)
    ).toThrow(/cannot be deleted/);
  });

  test("binds approvals to the decision's classified protected invariants", () => {
    const multiPath = ["frontend/app/(auth)/login/page.tsx", "frontend/lib/api/client.ts"];
    approveProtectedChange({
      organizationSlug: "mismatch-org",
      decisionKey: "extend-auth-ui",
      invariants: ["authentication_authorization"],
      approver: "Dushmilan",
      approverRole: "owner",
      rationale: "Only covers authentication; the decision also touches tenancy.",
    });
    const artifact: ArchitectureDecisions = {
      ...ARTIFACT,
      decisions: ARTIFACT.decisions.map((decision) =>
        decision.id === "extend-auth-ui" ? { ...decision, paths: multiPath } : decision
      ),
    };
    const record = recordArchitectureDecisions({ slug: "mismatch-org", artifact });
    const auth = architectureDecisionsForRecord(record.id).find(
      (item) => item.decision_key === "extend-auth-ui"
    )!;
    expect(auth.approval_required).toBe(1);
    expect(JSON.parse(auth.protected_invariants_json)).toEqual(
      expect.arrayContaining(["authentication_authorization", "tenant_isolation"])
    );
    expect(auth.approval_status).toBe("pending");
    expect(auth.approved).toBe(false);

    approveProtectedChange({
      organizationSlug: "mismatch-org",
      decisionKey: "extend-auth-both",
      invariants: ["authentication_authorization", "tenant_isolation"],
      approver: "Dushmilan",
      approverRole: "owner",
      rationale: "Covers both auth and tenancy invariants.",
    });
    const covered = recordArchitectureDecisions({
      slug: "mismatch-org",
      artifact: {
        ...ARTIFACT,
        decisions: [{ ...ARTIFACT.decisions[2]!, id: "extend-auth-both", paths: multiPath }],
      },
    });
    const coveredItem = architectureDecisionsForRecord(covered.id).find(
      (item) => item.decision_key === "extend-auth-both"
    )!;
    expect(coveredItem.approval_status).toBe("approved");
    expect(coveredItem.approved).toBe(true);
  });

  test("rejects invalid artifacts and records baseline lineage immutably", () => {
    expect(() =>
      recordArchitectureDecisions({
        slug: "clinic-stock",
        artifact: { ...ARTIFACT, decisions: [] },
      })
    ).toThrow(/invalid artifact/);

    const lineage = recordBaselineLineage({
      slug: "clinic-stock",
      organizationId: 1,
      baselineRef: "feat/builder-prereqs",
      baselineCommit: "a".repeat(40),
      source: "provision",
      note: "initial provisioning",
    });
    expect(lineage.id).toMatch(/^bsl_/);
    expect(lineage.policy_version).toBe(BASELINE_REFERENCE_POLICY_VERSION);
    const upgraded = recordBaselineLineage({
      slug: "clinic-stock",
      organizationId: 1,
      baselineCommit: "b".repeat(40),
      parentBaselineCommit: "a".repeat(40),
      source: "upgrade",
      note: "explicit baseline integration",
    });
    expect(listBaselineLineages("clinic-stock")).toHaveLength(2);
    expect(latestBaselineLineage("clinic-stock")!.id).toBe(upgraded.id);
    expect(() =>
      recordBaselineLineage({ slug: "clinic-stock", baselineCommit: "not-a-sha", source: "manual" })
    ).toThrow(/full commit SHA/);
    expect(() =>
      getDb()
        .prepare("UPDATE baseline_lineages SET note = 'tampered' WHERE id = ?")
        .run(lineage.id)
    ).toThrow(/immutable/);
    expect(() =>
      getDb().prepare("DELETE FROM baseline_lineages WHERE id = ?").run(lineage.id)
    ).toThrow(/cannot be deleted/);
    expect(getArchitectureDecisionRecord("missing")).toBeNull();

    // Existing worktree without a resolved baseline source records lineage
    // without inventing a commit; an explicit baseline commit is preserved.
    const provisioned = recordProvisionedBaselineLineage({ slug: "provision-org" });
    expect(provisioned?.source).toBe("provision");
    expect(provisioned?.baseline_commit).toBeNull();
    expect(
      recordProvisionedBaselineLineage({
        slug: "provision-org",
        baselineCommit: "c".repeat(40),
      })
    ).toBeNull();
    const fresh = recordProvisionedBaselineLineage({
      slug: "provision-org-fresh",
      baselineCommit: "d".repeat(40),
    });
    expect(fresh?.baseline_commit).toBe("d".repeat(40));
    const malformed = recordProvisionedBaselineLineage({
      slug: "provision-org-malformed",
      baselineCommit: "not-a-sha",
    });
    expect(malformed?.baseline_commit).toBeNull();
  });
});
