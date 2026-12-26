import { describe, expect, test } from "vitest";
import {
  ARCHITECTURE_DECISIONS_SCHEMA,
  ARCHITECTURE_DECISIONS_PATH,
  BASELINE_COMPONENTS,
  BASELINE_REFERENCE_POLICY_VERSION,
  FORBIDDEN_SOLE_EVALUATION_METRICS,
  PROTECTED_INVARIANT_IDS,
  PROTECTED_INVARIANTS,
  QUALITY_EVALUATION_DIMENSIONS,
  classifyArchitectureDecision,
  collectArchitectureApprovalIssues,
  collectContractArchitectureIssues,
  compareArchitectureArtifact,
  formatBaselineReferenceImplementationRules,
  formatBaselineReferencePolicyPrompt,
  formatQualityEvaluationRubricPrompt,
  isProtectedInvariantPath,
  matchesPolicyPath,
  stableArchitectureJson,
  validateArchitectureDecisions,
  validateQualityEvaluation,
  type ArchitectureDecisions,
  type ProtectedInvariantId,
} from "./architecture-policy";
import { checkContractScope, clampTaskContract, inspectTaskContract } from "./contracts";

function validArtifact(overrides: Partial<ArchitectureDecisions> = {}): ArchitectureDecisions {
  return {
    schema: ARCHITECTURE_DECISIONS_SCHEMA,
    policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
    baselineRef: "feat/builder-prereqs",
    decisions: [
      {
        id: "retain-runtime",
        component: "app_spec_runtime",
        treatment: "retain",
        requirementRefs: ["brief:domain-model"],
        justification: "The App Spec runtime fits the business entities and workflows.",
        consequences: "Entities and workflows execute through the supported platform contract.",
        paths: ["app-spec/app.json"],
      },
      {
        id: "replace-collab-ui",
        component: "baseline_collaboration_ui",
        treatment: "replace",
        requirementRefs: ["brief:capacity-scheduling"],
        justification: "Generic task/lists screens do not express appointment scheduling.",
        consequences: "Dedicated scheduling pages replace the generic collaboration navigation.",
        paths: ["frontend/app/(app)/orgs/[orgId]/schedule/**"],
      },
    ],
    ...overrides,
  };
}

function approvals(
  entries: Record<string, ProtectedInvariantId[]>
): Map<string, Set<ProtectedInvariantId>> {
  return new Map(Object.entries(entries).map(([key, values]) => [key, new Set(values)]));
}

describe("baseline-as-reference architecture policy", () => {
  test("policy catalog covers all protected invariants and baseline components", () => {
    expect(BASELINE_REFERENCE_POLICY_VERSION).toBe("1.0.0");
    expect(ARCHITECTURE_DECISIONS_PATH).toBe("app-spec/architecture.json");
    expect(PROTECTED_INVARIANTS.map((invariant) => invariant.id).sort()).toEqual(
      [...PROTECTED_INVARIANT_IDS].sort()
    );
    expect(PROTECTED_INVARIANT_IDS).toEqual(
      expect.arrayContaining([
        "authentication_authorization",
        "tenant_isolation",
        "data_security_integrity",
        "execution_isolation",
        "customer_approval_boundaries",
        "platform_service_contracts",
        "deployment_runtime_security",
        "shared_infrastructure_contracts",
      ])
    );
    const platform = BASELINE_COMPONENTS.filter((component) => component.category === "platform");
    expect(platform.length).toBeGreaterThanOrEqual(3);
    expect(platform.every((component) => (component.protectedInvariants ?? []).length > 0)).toBe(true);
    expect(BASELINE_COMPONENTS.some((component) => component.id === "app_spec_runtime")).toBe(true);
    expect(BASELINE_COMPONENTS.some((component) => component.id === "baseline_collaboration_ui")).toBe(true);
  });

  test("validates transformation decisions and rejects malformed artifacts", () => {
    const valid = validateArchitectureDecisions(validArtifact());
    expect(valid.ok).toBe(true);
    expect(valid.artifact?.decisions).toHaveLength(2);
    expect(valid.classifications.find((c) => c.decisionId === "replace-collab-ui")?.requiresApproval).toBe(
      false
    );

    expect(validateArchitectureDecisions(null).ok).toBe(false);
    expect(
      validateArchitectureDecisions({ ...validArtifact(), policyVersion: "9.9.9" }).ok
    ).toBe(false);
    expect(
      validateArchitectureDecisions({ ...validArtifact(), schema: "other-schema" }).ok
    ).toBe(false);
    expect(validateArchitectureDecisions({ ...validArtifact(), decisions: [] }).ok).toBe(false);

    const bad = validateArchitectureDecisions({
      ...validArtifact(),
      decisions: [
        {
          id: "Bad Id",
          component: "baseline_collaboration_ui",
          treatment: "replace",
          requirementRefs: [],
          justification: "",
          consequences: "",
          paths: ["../escape.ts"],
          protectedInvariants: ["not_an_invariant"],
        },
      ],
    });
    expect(bad.ok).toBe(false);
    const messages = bad.issues.map((issue) => issue.message).join("\n");
    expect(messages).toMatch(/lowercase slug/);
    expect(messages).toMatch(/requirementRefs/);
    expect(messages).toMatch(/justification/);
    expect(messages).toMatch(/consequences/);
    expect(messages).toMatch(/relative path/);
    expect(messages).toMatch(/protectedInvariants/);

    const duplicate = validateArchitectureDecisions({
      ...validArtifact(),
      decisions: [validArtifact().decisions[0], validArtifact().decisions[0]],
    });
    expect(duplicate.ok).toBe(false);
    expect(duplicate.issues.some((issue) => /duplicate decision id/.test(issue.message))).toBe(true);
  });

  test("classifies protected-invariant impact deterministically", () => {
    const harmless = classifyArchitectureDecision({
      id: "introduce-schedule",
      component: "appointments",
      treatment: "introduce",
      paths: ["frontend/features/schedule/**", "frontend/app/(app)/orgs/[orgId]/schedule/**"],
    });
    expect(harmless.requiresApproval).toBe(false);
    expect(harmless.protectedInvariants).toEqual([]);

    const protectedPath = classifyArchitectureDecision({
      id: "tweak-auth",
      component: "baseline_auth_platform",
      treatment: "extend",
      paths: ["frontend/app/(auth)/login/page.tsx"],
    });
    expect(protectedPath.requiresApproval).toBe(true);
    expect(protectedPath.protectedInvariants).toContain("authentication_authorization");

    const platformComponent = classifyArchitectureDecision({
      id: "replace-app-spec",
      component: "app_spec_runtime",
      treatment: "replace",
      paths: ["frontend/features/custom-crud/**"],
    });
    expect(platformComponent.requiresApproval).toBe(true);
    expect(platformComponent.protectedInvariants).toContain("platform_service_contracts");

    const retainProtected = classifyArchitectureDecision({
      id: "keep-auth",
      component: "baseline_auth_platform",
      treatment: "retain",
      paths: [],
    });
    expect(retainProtected.requiresApproval).toBe(false);

    const retainProtectedPaths = classifyArchitectureDecision({
      id: "keep-runtime-files",
      component: "app_spec_runtime",
      treatment: "retain",
      paths: ["frontend/lib/app/dashboard.ts", "app-spec/app.json"],
    });
    expect(retainProtectedPaths.requiresApproval).toBe(false);
    expect(retainProtectedPaths.reasons).toEqual([]);
    expect(retainProtectedPaths.protectedInvariants).toEqual(["platform_service_contracts"]);

    const declared = classifyArchitectureDecision({
      id: "declare-tenant",
      component: "appointments",
      treatment: "extend",
      paths: ["frontend/features/schedule/**"],
      protectedInvariants: ["tenant_isolation"],
    });
    expect(declared.requiresApproval).toBe(true);
    expect(declared.protectedInvariants).toContain("tenant_isolation");

    expect(isProtectedInvariantPath("frontend/lib/api/client.ts")).toBe(true);
    expect(isProtectedInvariantPath("frontend/features/schedule/list.tsx")).toBe(false);
    expect(matchesPolicyPath("frontend/app/(auth)/login/page.tsx", "frontend/app/(auth)/**")).toBe(true);
  });

  test("business-specific setup flow is allowed in non-protected paths but blocked with actionable diagnostics when placed inside platform runtime dir", () => {
    // Allowed: business-specific component introduced in normal frontend/app-spec paths.
    const allowed = classifyArchitectureDecision({
      id: "copper-kettle-setup-flow",
      component: "copper_kettle_setup_flow",
      treatment: "introduce",
      paths: [
        "frontend/components/app/setup/**",
        "frontend/lib/setup.ts",
        "frontend/lib/setup.test.ts",
      ],
    });
    expect(allowed.requiresApproval).toBe(false);
    expect(allowed.protectedInvariants).toEqual([]);

    // Blocked: same business component but one helper is placed inside protected
    // platform runtime directory (frontend/lib/app/**). This is not an approval-
    // worthy platform contract change; the path must move.
    const misplaced = validateArchitectureDecisions({
      ...validArtifact(),
      decisions: [
        {
          id: "copper-kettle-setup-flow",
          component: "copper_kettle_setup_flow",
          treatment: "introduce",
          requirementRefs: ["R5"],
          justification: "Business-specific setup form for products and customers.",
          consequences: "Adds setup route and helpers using existing tenant-scoped record APIs.",
          paths: [
            "frontend/components/app/setup/**",
            "frontend/lib/app/setup.ts",
            "frontend/lib/app/setup.test.ts",
          ],
        },
      ],
    });
    expect(misplaced.ok).toBe(true);
    const issues = collectArchitectureApprovalIssues(misplaced.artifact!, new Map());
    expect(issues).toHaveLength(1);
    expect(issues[0].path).toBe("contract.architectureDecisions.decisions[0]");
    expect(issues[0].message).toMatch(/operation=introduce, component=copper_kettle_setup_flow/);
    expect(issues[0].message).toMatch(/platform_service_contracts/);
    expect(issues[0].message).toMatch(/frontend\/lib\/app\/setup\.ts/);
    expect(issues[0].message).toMatch(/move it to non-protected frontend/);
    expect(issues[0].message).toMatch(/Reason: protected path boundary crossed/);
  });

  test("collects approval issues unless the organization holds an explicit approval for the decision", () => {
    const artifact = validArtifact({
      decisions: [
        ...validArtifact().decisions,
        {
          id: "extend-auth",
          component: "baseline_auth_platform",
          treatment: "extend",
          requirementRefs: ["brief:sso"],
          justification: "Business wants SSO hints on the sign-in screen.",
          consequences: "Sign-in UI changes while platform authentication remains intact.",
          paths: ["frontend/app/(auth)/login/page.tsx"],
        },
      ],
    });
    const validated = validateArchitectureDecisions(artifact);
    expect(validated.ok).toBe(true);
    const without = collectArchitectureApprovalIssues(validated.artifact!, new Map());
    expect(without).toHaveLength(1);
    expect(without[0].path).toBe("contract.architectureDecisions.decisions[2]");
    expect(without[0].message).toMatch(/requires explicit approval/);
    expect(without[0].message).toMatch(/approval must cover authentication_authorization/);
    const wrongInvariant = collectArchitectureApprovalIssues(
      validated.artifact!,
      approvals({ "extend-auth": ["tenant_isolation"] })
    );
    expect(wrongInvariant).toHaveLength(1);
    expect(wrongInvariant[0].message).toMatch(/recorded approval does not cover authentication_authorization/);
    const withApproval = collectArchitectureApprovalIssues(
      validated.artifact!,
      approvals({ "extend-auth": ["authentication_authorization"] })
    );
    expect(withApproval).toEqual([]);
    const withSuperset = collectArchitectureApprovalIssues(
      validated.artifact!,
      approvals({ "extend-auth": ["authentication_authorization", "tenant_isolation"] })
    );
    expect(withSuperset).toEqual([]);

    // A decision touching multiple invariants requires all of them covered.
    const multi = validateArchitectureDecisions({
      ...validArtifact(),
      decisions: [
        {
          id: "extend-auth-tenancy",
          component: "baseline_auth_platform",
          treatment: "extend",
          requirementRefs: ["brief:sso"],
          justification: "Sign-in changes touch both auth and tenant-scoped API client.",
          consequences: "Auth and tenant-scoped requests stay platform-owned.",
          paths: ["frontend/app/(auth)/login/page.tsx", "frontend/lib/api/client.ts"],
        },
      ],
    });
    expect(multi.ok).toBe(true);
    expect(
      multi.classifications[0]!.protectedInvariants
    ).toEqual(expect.arrayContaining(["authentication_authorization", "tenant_isolation"]));
    const partial = collectArchitectureApprovalIssues(
      multi.artifact!,
      approvals({ "extend-auth-tenancy": ["authentication_authorization"] })
    );
    expect(partial).toHaveLength(1);
    expect(partial[0].message).toMatch(/does not cover tenant_isolation/);
    expect(
      collectArchitectureApprovalIssues(
        multi.artifact!,
        approvals({
          "extend-auth-tenancy": ["authentication_authorization", "tenant_isolation"],
        })
      )
    ).toEqual([]);

    // Contract-level check: artifact requirement is opt-in, approvals are keyed by decision and invariant coverage.
    expect(collectContractArchitectureIssues({}, { requireArtifact: false })).toEqual([]);
    expect(collectContractArchitectureIssues({}, { requireArtifact: true })).toEqual([
      expect.objectContaining({
        path: "contract.architectureDecisions",
        message: expect.stringMatching(/BUILDER_ARCHITECTURE_DECISIONS_REQUIRED=on/),
      }),
    ]);
    const contractIssues = collectContractArchitectureIssues(
      { architectureDecisions: artifact },
      { approvedInvariants: new Map(), requireArtifact: true }
    );
    expect(contractIssues).toHaveLength(1);
    expect(contractIssues[0].path).toBe("contract.architectureDecisions.decisions[2]");
    expect(
      collectContractArchitectureIssues(
        { architectureDecisions: artifact },
        {
          approvedInvariants: approvals({ "extend-auth": ["tenant_isolation"] }),
          requireArtifact: true,
        }
      )
    ).toHaveLength(1);
    expect(
      collectContractArchitectureIssues(
        { architectureDecisions: artifact },
        {
          approvedInvariants: approvals({ "extend-auth": ["authentication_authorization"] }),
          requireArtifact: true,
        }
      )
    ).toEqual([]);
  });

  test("contracts validate, clamp and scope-check architecture decisions within the business boundary", () => {
    const base = {
      objective: "Build scheduling experience",
      requirements: ["Appointments must be scheduled by capacity"],
      affectedPages: ["dashboard"],
      reuseComponents: [],
      allowedPaths: ["frontend/**", "app-spec/**"],
      protectedPaths: [],
      exclusions: [],
      acceptanceCriteria: ["Capacity is enforced"],
      testRequirements: [],
      architectureDecisions: validArtifact(),
    };
    const inspection = inspectTaskContract(base);
    expect(inspection.errors).toEqual([]);
    expect(inspection.contract?.architectureDecisions?.decisions).toHaveLength(2);
    const clamped = clampTaskContract(inspection.contract!);
    expect(clamped.architectureDecisions).toEqual(inspection.contract?.architectureDecisions);

    const invalid = inspectTaskContract({ ...base, architectureDecisions: { schema: "bad" } });
    expect(invalid.errors.length).toBeGreaterThan(0);
    expect(invalid.issues.some((issue) => issue.path.startsWith("contract.architectureDecisions"))).toBe(true);

    // Business-specific new components are allowed inside frontend/app-spec.
    const allowedScope = checkContractScope(
      ["frontend/features/schedule/list.tsx", "app-spec/app.json", "app-spec/architecture.json"],
      clamped
    );
    expect(allowedScope.ok).toBe(true);

    // Auth/session/API client/runtime contract paths remain protected even
    // when a broad frontend/** allow survives the clamp.
    for (const path of [
      "frontend/app/(auth)/login/page.tsx",
      "frontend/lib/api/client.ts",
      "frontend/lib/app/dashboard.ts",
      "frontend/lib/api/access.ts",
    ]) {
      const result = checkContractScope([path], clamped);
      expect(result.ok, path).toBe(false);
      expect(result.violations[0].reason).toBe("protected path");
    }
    const narrowed = clampTaskContract({
      ...inspection.contract!,
      allowedPaths: ["frontend/app/(auth)/login/page.tsx", "frontend/features/schedule/**"],
    });
    expect(narrowed.allowedPaths).toEqual([
      "frontend/features/schedule/**",
      "app-spec/architecture.json",
    ]);
  });

  test("stable serialization is order-independent and prompt/rubric text carries the policy", () => {
    const a = stableArchitectureJson({ b: 1, a: [2, { d: 4, c: 3 }] });
    const b = stableArchitectureJson({ a: [2, { c: 3, d: 4 }], b: 1 });
    expect(a).toBe(b);

    const policy = formatBaselineReferencePolicyPrompt();
    expect(policy).toMatch(/reference architecture and reusable starting point, not a mandatory shape/);
    expect(policy).toMatch(/app_spec_runtime/);
    expect(policy).toMatch(/baseline_collaboration_ui/);
    expect(policy).toMatch(/require explicit approval/);
    expect(policy).toMatch(/architectureDecisions/);
    expect(formatBaselineReferenceImplementationRules()).toMatch(/reference architecture, not a required architecture/);
    const rubric = formatQualityEvaluationRubricPrompt();
    expect(rubric).toMatch(/changed-file counts, baseline similarity and visual difference are NOT quality evidence/);
    expect(rubric).toMatch(/business_requirement_fidelity/);
  });

  test("compareArchitectureArtifact enforces exact approved-decision identity", () => {
    const expected = validArtifact();
    expect(compareArchitectureArtifact(JSON.parse(stableArchitectureJson(expected)), expected).ok).toBe(true);

    const tampered = JSON.parse(JSON.stringify(expected)) as ArchitectureDecisions;
    tampered.decisions[1].treatment = "retain";
    const changed = compareArchitectureArtifact(tampered, expected);
    expect(changed.ok).toBe(false);
    expect(changed.issues.map((i) => i.path)).toContain(`${ARCHITECTURE_DECISIONS_PATH}:replace-collab-ui`);

    const missing = { ...expected, decisions: expected.decisions.slice(0, 1) };
    const missingResult = compareArchitectureArtifact(missing, expected);
    expect(missingResult.ok).toBe(false);
    expect(missingResult.issues.some((i) => i.message.includes('missing approved decision "replace-collab-ui"'))).toBe(true);

    const extra = {
      ...expected,
      decisions: [
        ...expected.decisions,
        { ...expected.decisions[0], id: "unapproved-extra" },
      ],
    };
    const extraResult = compareArchitectureArtifact(extra, expected);
    expect(extraResult.ok).toBe(false);
    expect(extraResult.issues.some((i) => i.message.includes('unapproved decision "unapproved-extra"'))).toBe(true);

    const metadata = { ...expected, baselineRef: "other-branch" };
    expect(compareArchitectureArtifact(metadata, expected).issues[0].message).toMatch(/metadata differs/);

    expect(compareArchitectureArtifact(null, expected).ok).toBe(false);
    expect(compareArchitectureArtifact({ schema: "bad" }, expected).ok).toBe(false);
    expect(compareArchitectureArtifact(expected, { schema: "bad" }).issues[0].path).toBe(
      "contract.architectureDecisions"
    );
  });

  test("quality evaluation requires rubric evidence and rejects sole forbidden metrics", () => {
    const dims = Object.fromEntries(
      QUALITY_EVALUATION_DIMENSIONS.map((dimension) => [
        dimension,
        { status: "pass", evidence: [`checked ${dimension}`] },
      ])
    );
    expect(
      validateQualityEvaluation({
        policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
        dimensions: dims,
        metrics: { changed_files: 42, baseline_similarity: 0.93 },
      }).ok
    ).toBe(true);

    const missing = validateQualityEvaluation({
      policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
      dimensions: { business_requirement_fidelity: dims.business_requirement_fidelity },
    });
    expect(missing.ok).toBe(false);
    expect(missing.issues.some((issue) => /is required by the policy rubric/.test(issue.message))).toBe(true);

    const forbiddenOnly = validateQualityEvaluation({
      policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
      dimensions: Object.fromEntries(
        QUALITY_EVALUATION_DIMENSIONS.map((dimension) => [
          dimension,
          { status: "not_evaluated", evidence: [] },
        ])
      ),
      metrics: { [FORBIDDEN_SOLE_EVALUATION_METRICS[0]]: 99 },
    });
    expect(forbiddenOnly.ok).toBe(false);
    expect(
      forbiddenOnly.issues.some((issue) =>
        /changed-file counts, baseline similarity or visual difference alone are not valid quality evidence/.test(
          issue.message
        )
      )
    ).toBe(true);

    const passWithoutEvidence = validateQualityEvaluation({
      policyVersion: BASELINE_REFERENCE_POLICY_VERSION,
      dimensions: {
        ...dims,
        workflow_correctness: { status: "pass", evidence: ["  "] },
      },
    });
    expect(passWithoutEvidence.ok).toBe(false);
  });
});
