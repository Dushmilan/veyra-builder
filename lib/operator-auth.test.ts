import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, getDb, runMigrations } from "./db";
import { createOrganization } from "./orgs";
import { compileDiscoveredBlueprint } from "./app-spec-contract";
import { digestCanonicalJson } from "./decision-state-primitives";
import {
  PD02_DEFAULT_POLICY,
  canonicalInputManifestDigest,
  computeDecisionDependencyProjection,
  computeDiscoveryInputProjection,
  computeResolutionBindingDigests,
  type NormalizedDecisionInputs,
} from "./decision-state-model";
import {
  authenticateOperator,
  disableOperatorUser,
  listOperatorPrincipals,
  registerOperatorUser,
  revokeOperatorSession,
  verifyOperatorSession,
} from "./operator-auth";
import {
  buildAuthorizationDocumentForOrg,
  evaluateEffectiveAuthorization,
  listAuthorizationEvents,
  recordAuthorizationEventForSession,
  recordAuthorizationEventForVerifiedPrincipal,
} from "./decision-authorization";
import {
  deriveNormalizedDecisionInputsFromRevision,
  evaluateCanonicalLedger,
  getDecisionLedgerForRevision,
  saveDecisionLedger,
  type CanonicalDecisionInput,
  type SaveDecisionLedgerInput,
} from "./decision-ledger-store";
import { saveBriefRevision } from "./customization-brief";
import type { AuthorizationEventDoc } from "./decision-state-verifier";

const DB = join(tmpdir(), `veyra-operator-auth-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-operator-auth-data-${process.pid}`);
process.env.BUILDER_DB_PATH = DB;
process.env.BUILDER_DATA_DIR = DATA;

beforeAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
  runMigrations();
});

afterAll(() => {
  closeDb();
  rmSync(DB, { force: true });
  rmSync(DATA, { recursive: true, force: true });
});

let counter = 0;
function newOrg() {
  counter++;
  return createOrganization({
    name: `Auth Org ${counter}`,
    slug: `auth-org-${counter}`,
    businessType: "services",
    tokenBudget: 500000,
  });
}

function minimalBlueprint(currency = "USD") {
  return {
    spec: {
      specVersion: 1 as const,
      app: { name: "Auth App", tagline: "Auth", timezone: "UTC", currency },
      entities: [],
      rules: [],
      dashboards: [],
      navigation: [],
    },
    setupForm: { sections: [] },
  };
}

function makeRevision(orgId: number) {
  return saveBriefRevision({
    organizationId: orgId,
    businessDescription: "Auth test business",
    blueprint: minimalBlueprint(),
  });
}

function resolutionFor(
  decisionId: string,
  path: string,
  decisionClass: string,
  normalized: NormalizedDecisionInputs,
  selected: string,
  conflictGroup?: string | null,
  origin = "inferred",
  evidenceRef: string | null = null,
) {
  const dependencyBindingDigest = computeDecisionDependencyProjection({
    decisionId,
    path,
    decisionClass,
    conflictGroup: conflictGroup ?? null,
    normalized,
  }).digest;
  const binding = computeResolutionBindingDigests({
    decisionId,
    path,
    decisionClass,
    conflictGroup: conflictGroup ?? null,
    origin,
    evidenceRef,
    selected,
    explanation: null,
    question: null,
    options: null,
    evidencePresented: null,
  });
  return {
    selected,
    resolutionContentDigest: binding.resolutionContentDigest,
    questionPresentationDigest: binding.questionPresentationDigest,
    evidencePresentedDigest: binding.evidencePresentedDigest,
    dependencyBindingDigest,
  };
}

function ledgerInput(
  orgId: number,
  revisionId: number,
  normalized: NormalizedDecisionInputs,
  decisions: CanonicalDecisionInput[],
  groups: SaveDecisionLedgerInput["conflictGroupResolutions"] = [],
): SaveDecisionLedgerInput {
  const projection = computeDiscoveryInputProjection(normalized, PD02_DEFAULT_POLICY);
  const manifestBase = {
    discoveryInputProjectionDigest: projection.digest,
    excludedFieldPolicy: {
      policyVersion: PD02_DEFAULT_POLICY.policyVersion,
      excludedFields: [],
    },
  };
  return {
    organizationId: orgId,
    revisionId,
    inputManifest: {
      ...manifestBase,
      digest: canonicalInputManifestDigest(manifestBase, normalized),
    },
    normalizedInputs: normalized,
    discoveryArtifact: {
      artifactDigest: digestCanonicalJson({ artifact: "auth-test", projection: projection.digest }),
      artifactSchemaVersion: 2,
      inputProjectionDigest: projection.digest,
      decisionIds: [],
    },
    decisions,
    conflictGroupResolutions: groups,
  };
}

function currencyDecision(normalized: NormalizedDecisionInputs): CanonicalDecisionInput {
  return {
    decisionId: "dec_currency",
    path: "spec.app.currency",
    origin: "inferred",
    assumptionClass: "currency",
    conflictGroup: null,
    evidenceRef: null,
    storedBlockingFlag: false,
    resolution: resolutionFor("dec_currency", "spec.app.currency", "currency", normalized, "USD"),
  };
}

function timezoneDecision(normalized: NormalizedDecisionInputs): CanonicalDecisionInput {
  return {
    decisionId: "dec_timezone",
    path: "spec.app.timezone",
    origin: "inferred",
    assumptionClass: "timezone",
    conflictGroup: null,
    evidenceRef: null,
    storedBlockingFlag: false,
    resolution: resolutionFor("dec_timezone", "spec.app.timezone", "timezone", normalized, "UTC"),
  };
}

function bindingsCovering(decisions: CanonicalDecisionInput[]) {
  return {
    coveredDecisionIds: decisions.map((d) => d.decisionId),
    resolutionContentDigests: decisions.map((d) => d.resolution!.resolutionContentDigest),
    dependencyBindingDigests: decisions.map((d) => d.resolution!.dependencyBindingDigest),
    questionPresentationDigests: decisions.map((d) => d.resolution!.questionPresentationDigest),
    evidencePresentedDigests: decisions.map((d) => d.resolution!.evidencePresentedDigest),
  };
}

function saveRawRevision(orgId: number, description: string, blueprint: unknown) {
  const db = getDb();
  const next = db
    .prepare(
      "SELECT COALESCE(MAX(revision), 0) + 1 AS revision FROM customization_brief_revisions WHERE organization_id = ?",
    )
    .get(orgId) as { revision: number };
  const row = db
    .prepare(
      `INSERT INTO customization_brief_revisions
         (organization_id, revision, business_description, blueprint_json)
       VALUES (?, ?, ?, ?)
       RETURNING id, organization_id, revision`,
    )
    .get(orgId, next.revision, description, JSON.stringify(blueprint)) as {
    id: number;
    organization_id: number;
    revision: number;
  };
  return row;
}

function evaluationTimeAfter(base: Date): string {
  return new Date(base.getTime() + 5000).toISOString();
}

describe("R-006 M3 — authenticated operator authorization and immutable events", () => {
  test("argon2id credentials, server sessions, expiry/revocation, and no header/role spoofing", async () => {
    const org = newOrg();
    const owner = await registerOperatorUser({
      organizationId: org.id,
      email: "owner@example.com",
      password: "correct horse battery",
    });
    const stored = getDb()
      .prepare("SELECT password_hash FROM operator_users WHERE id = ?")
      .get(owner.userId) as { password_hash: string };
    expect(stored.password_hash.startsWith("$argon2id$")).toBe(true);

    const wrong = await authenticateOperator({
      organizationId: org.id,
      email: "owner@example.com",
      password: "wrong password",
    });
    expect(wrong).toBeNull();

    const baseNow = new Date("2026-12-25T10:00:00.000Z");
    const login = await authenticateOperator(
      { organizationId: org.id, email: "owner@example.com", password: "correct horse battery" },
      { now: baseNow, sessionTtlMs: 60_000 },
    );
    expect(login).not.toBeNull();
    expect(login!.context.role).toBe("owner");
    expect(login!.context.permissions).toContain("decision:authorize");
    expect(login!.sessionToken.length).toBeGreaterThan(20);

    const verified = verifyOperatorSession(login!.sessionToken, {
      now: new Date(baseNow.getTime() + 1000),
    });
    expect(verified?.principalId).toBe(`op-${owner.userId}`);
    expect(verified?.channelRef).toBe(login!.channelRef);

    // Expired session fails closed.
    expect(
      verifyOperatorSession(login!.sessionToken, {
        now: new Date(baseNow.getTime() + 61_000),
      }),
    ).toBeNull();
    // Revoked session fails closed.
    expect(revokeOperatorSession(login!.sessionToken)).toBe(true);
    expect(verifyOperatorSession(login!.sessionToken)).toBeNull();
    // Fabricated/self-declared tokens and caller actor fields are not authentication.
    expect(verifyOperatorSession("role=owner;x-veyra-role:owner")).toBeNull();

    // Viewer can authenticate but is not a permitted authorizer.
    await registerOperatorUser({
      organizationId: org.id,
      email: "viewer@example.com",
      password: "viewer password",
      role: "viewer",
    });
    const viewerLogin = await authenticateOperator({
      organizationId: org.id,
      email: "viewer@example.com",
      password: "viewer password",
    });
    expect(viewerLogin?.context.role).toBe("viewer");
    const revision = makeRevision(org.id);
    const normalized = deriveNormalizedDecisionInputsFromRevision(revision.id);
    const ledger = saveDecisionLedger(ledgerInput(org.id, revision.id, normalized, [currencyDecision(normalized)]));
    const decision = ledger.decisions[0];
    const viewerBindings = {
      action: "grant" as const,
      coveredDecisionIds: ["dec_currency"],
      resolutionContentDigests: [decision.resolution!.resolutionContentDigest],
      dependencyBindingDigests: [decision.resolution!.dependencyBindingDigest],
      questionPresentationDigests: [decision.resolution!.questionPresentationDigest],
      evidencePresentedDigests: [decision.resolution!.evidencePresentedDigest],
    };
    expect(() =>
      recordAuthorizationEventForSession(viewerLogin!.sessionToken, viewerBindings),
    ).toThrow(/not a permitted organization-owner/);
    // F-06: genuine viewer context re-verifies current membership and is denied;
    // a spread-forged clone is not a branded verified context at all.
    expect(() =>
      recordAuthorizationEventForVerifiedPrincipal(viewerLogin!.context, viewerBindings),
    ).toThrow(/not a permitted organization-owner/);
    const forgedContext = {
      ...viewerLogin!.context,
      role: "owner",
      permissions: ["decision:authorize"],
    };
    expect(() =>
      recordAuthorizationEventForVerifiedPrincipal(forgedContext as never, viewerBindings),
    ).toThrow(/unverified principal context/);

    // Disabled user's existing session no longer verifies.
    const ownerLogin2 = await authenticateOperator({
      organizationId: org.id,
      email: "owner@example.com",
      password: "correct horse battery",
    });
    expect(verifyOperatorSession(ownerLogin2!.sessionToken)).not.toBeNull();
    disableOperatorUser(owner.userId);
    expect(verifyOperatorSession(ownerLogin2!.sessionToken)).toBeNull();
    expect(listOperatorPrincipals(org.id)[`op-${owner.userId}`].revoked).toBe(true);
  });

  test("immutable exact-binding event store rejects caller metadata, wrong org, replay, mutation", async () => {
    const org = newOrg();
    const other = newOrg();
    const owner = await registerOperatorUser({
      organizationId: org.id,
      email: "events-owner@example.com",
      password: "events password",
    });
    const login = await authenticateOperator({
      organizationId: org.id,
      email: "events-owner@example.com",
      password: "events password",
    });
    const revision = makeRevision(org.id);
    const normalized = deriveNormalizedDecisionInputsFromRevision(revision.id);
    const ledger = saveDecisionLedger(ledgerInput(org.id, revision.id, normalized, [currencyDecision(normalized)]));
    const decision = ledger.decisions[0];
    const bindings = {
      action: "grant" as const,
      coveredDecisionIds: ["dec_currency"],
      resolutionContentDigests: [decision.resolution!.resolutionContentDigest],
      dependencyBindingDigests: [decision.resolution!.dependencyBindingDigest],
      questionPresentationDigests: [decision.resolution!.questionPresentationDigest],
      evidencePresentedDigests: [decision.resolution!.evidencePresentedDigest],
    };

    // Caller-supplied actor/role/timestamp metadata is rejected outright.
    expect(() =>
      recordAuthorizationEventForSession(login!.sessionToken, {
        ...bindings,
        actor: { principalId: "forged", kind: "human" },
      } as never),
    ).toThrow(/caller-supplied actor/);
    expect(() =>
      recordAuthorizationEventForSession(login!.sessionToken, {
        ...bindings,
        timestamp: "2020-01-01T00:00:00.000Z",
      } as never),
    ).toThrow(/caller-supplied timestamp/);
    expect(() =>
      recordAuthorizationEventForSession(login!.sessionToken, {
        ...bindings,
        resolvedBy: "operator",
      } as never),
    ).toThrow(/caller-supplied resolvedBy/);

    // Session org mismatch rejected even if caller passes another org id.
    expect(() =>
      recordAuthorizationEventForSession(login!.sessionToken, {
        ...bindings,
        organizationId: other.id,
      }),
    ).toThrow(/does not match session organization/);

    // Invalid digest format rejected.
    expect(() =>
      recordAuthorizationEventForSession(login!.sessionToken, {
        ...bindings,
        resolutionContentDigests: ["digestRef:not-production"],
      }),
    ).toThrow(/sha256/);

    const now = new Date(Date.now() + 60_000);
    const recorded = recordAuthorizationEventForSession(
      login!.sessionToken,
      { ...bindings, eventId: "evt_auth_1" },
      { now },
    );
    expect(recorded.actorPrincipalId).toBe(`op-${owner.userId}`);
    expect(recorded.actorRole).toBe("owner");
    expect(recorded.actorPermissionRef).toBe("decision:authorize");
    expect(recorded.channelRef).toBe(login!.channelRef);
    expect(recorded.timestamp).toBe(now.toISOString());

    // Replay of same event ID fails.
    expect(() =>
      recordAuthorizationEventForSession(login!.sessionToken, { ...bindings, eventId: "evt_auth_1" }),
    ).toThrow(/replay/);
    // Append-only storage.
    expect(() =>
      getDb().prepare("UPDATE authorization_events SET actor_role = 'x' WHERE event_id = ?").run("evt_auth_1"),
    ).toThrow(/append-only/);
    expect(() =>
      getDb().prepare("DELETE FROM authorization_events WHERE event_id = ?").run("evt_auth_1"),
    ).toThrow(/append-only/);

    // Revocation event target must exist and belong to same org.
    expect(() =>
      recordAuthorizationEventForSession(login!.sessionToken, {
        ...bindings,
        action: "revoke",
        targetEventId: "evt_missing",
      }),
    ).toThrow(/target event not found/);

    const revoke = recordAuthorizationEventForSession(
      login!.sessionToken,
      { ...bindings, action: "revoke", targetEventId: "evt_auth_1", priorEventId: "evt_auth_1" },
      { now: new Date(now.getTime() + 1000) },
    );
    expect(revoke.action).toBe("revoke");
    expect(listAuthorizationEvents(org.id)).toHaveLength(2);

    // Revoked session cannot record new events.
    revokeOperatorSession(login!.sessionToken);
    expect(() =>
      recordAuthorizationEventForSession(login!.sessionToken, bindings),
    ).toThrow(/session is invalid/);
  });

  test("effective grant recomputation via canonical ledger: grant, revoke, expiry, content change, supersede", async () => {
    const org = newOrg();
    await registerOperatorUser({
      organizationId: org.id,
      email: "grant-owner@example.com",
      password: "grant password",
    });
    const login = await authenticateOperator({
      organizationId: org.id,
      email: "grant-owner@example.com",
      password: "grant password",
    });
    const revision = makeRevision(org.id);
    const normalized = deriveNormalizedDecisionInputsFromRevision(revision.id);
    const decisions = [currencyDecision(normalized), timezoneDecision(normalized)];
    const ledger = saveDecisionLedger(ledgerInput(org.id, revision.id, normalized, decisions));
    const decision = decisions[0];
    const bindings = {
      action: "grant" as const,
      ...bindingsCovering(decisions),
    };
    const grantNow = new Date();
    const evaluationTime = evaluationTimeAfter(grantNow);
    const grant = recordAuthorizationEventForSession(
      login!.sessionToken,
      { ...bindings, eventId: "evt_grant" },
      { now: grantNow },
    );
    const evaluate = (ledgerToEvaluate: typeof ledger, evalTime = evaluationTime) =>
      evaluateCanonicalLedger(ledgerToEvaluate, {
        authorization: buildAuthorizationDocumentForOrg(org.id),
        evaluationTime: evalTime,
      });

    const granted = evaluate(ledger);
    expect(granted.admitted).toBe(true);
    expect(granted.state).toBe("verified_complete");
    expect(granted.reasonClasses).toEqual([]);

    // Revocation removes effective grant.
    recordAuthorizationEventForSession(
      login!.sessionToken,
      { ...bindings, action: "revoke", targetEventId: grant.eventId },
      { now: new Date(grantNow.getTime() + 1000) },
    );
    const revoked = evaluate(ledger);
    expect(revoked.admitted).toBe(false);
    expect(revoked.primaryReason).toBe("R005_AUTHORIZATION_REQUIRED");

    // Supersede carries replacement authorization and removes prior grant.
    const supersede = recordAuthorizationEventForSession(
      login!.sessionToken,
      {
        ...bindings,
        action: "supersede",
        targetEventId: grant.eventId,
        concern: undefined,
      } as never,
      { now: new Date(grantNow.getTime() + 2000) },
    ).eventId;
    // Grant with supersede is active; revocation above still targets old grant only.
    const superseded = evaluate(ledger);
    expect(superseded.admitted).toBe(true);

    // Expiry: a new grant may expire before evaluation time.
    const expiringNow = new Date(grantNow.getTime() + 3000);
    const expiring = recordAuthorizationEventForSession(
      login!.sessionToken,
      {
        ...bindings,
        eventId: "evt_expiring",
        expiresAt: new Date(expiringNow.getTime() + 1000).toISOString(),
      },
      { now: expiringNow },
    );
    expect(expiring.expiresAt).not.toBeNull();
    // Update binder: latest active supersede event remains active at later eval;
    // evaluate at a time after all non-expiring grants expire by revoking them.
    recordAuthorizationEventForSession(
      login!.sessionToken,
      { ...bindings, action: "revoke", targetEventId: supersede },
      { now: new Date(expiringNow.getTime() + 10) },
    );
    const expiredEval = evaluate(
      ledger,
      new Date(expiringNow.getTime() + 5000).toISOString(),
    );
    expect(expiredEval.admitted).toBe(false);
    expect(expiredEval.primaryReason).toBe("R005_AUTHORIZATION_REQUIRED");

    // Resolution content edit after authorization invalidates binding.
    const editedResolution = {
      ...decision.resolution!,
      resolutionContentDigest: digestCanonicalJson({ edited: true }),
    };
    const editedLedger = saveDecisionLedger(
      ledgerInput(org.id, revision.id, normalized, [
        { ...decision, resolution: editedResolution },
        decisions[1],
      ]),
    );
    // Re-grant exact old binding is valid only for old content; edited ledger mismatches.
    const editedEval = evaluateCanonicalLedger(editedLedger, {
      authorization: buildAuthorizationDocumentForOrg(org.id),
      evaluationTime: new Date(expiringNow.getTime() + 20_000).toISOString(),
    });
    expect(editedEval.admitted).toBe(false);
  });

  test("group authorization coverage: one member covered -> required; all members covered -> authorized", async () => {
    const org = newOrg();
    await registerOperatorUser({
      organizationId: org.id,
      email: "group-owner@example.com",
      password: "group password",
    });
    const login = await authenticateOperator({
      organizationId: org.id,
      email: "group-owner@example.com",
      password: "group password",
    });
    const revision = saveRawRevision(org.id, "Group business", {
      spec: {
        specVersion: 1,
        app: {},
        entities: [],
        rules: [
          { key: "alpha", name: "Alpha" },
          { key: "beta", name: "Beta" },
        ],
        dashboards: [],
        navigation: [],
      },
      setupForm: { sections: [] },
    });
    const normalized = deriveNormalizedDecisionInputsFromRevision(revision.id);
    const groupId = "open_rule_group";
    const alphaRes = resolutionFor(
      "dec_rule_alpha",
      "spec.rules.alpha",
      "rule",
      normalized,
      "open_allowed",
      groupId,
      "unresolved",
    );
    const betaRes = resolutionFor(
      "dec_rule_beta",
      "spec.rules.beta",
      "rule",
      normalized,
      "open_allowed",
      groupId,
      "unresolved",
    );
    const decisions: CanonicalDecisionInput[] = [
      {
        decisionId: "dec_rule_alpha",
        path: "spec.rules.alpha",
        origin: "unresolved",
        assumptionClass: "rule",
        conflictGroup: groupId,
        evidenceRef: null,
        storedBlockingFlag: false,
        resolution: alphaRes,
      },
      {
        decisionId: "dec_rule_beta",
        path: "spec.rules.beta",
        origin: "unresolved",
        assumptionClass: "rule",
        conflictGroup: groupId,
        evidenceRef: null,
        storedBlockingFlag: false,
        resolution: betaRes,
      },
    ];
    const groupDigest = digestCanonicalJson({ groupId, selected: "open_allowed", members: [alphaRes.resolutionContentDigest, betaRes.resolutionContentDigest] });
    const ledger = saveDecisionLedger(
      ledgerInput(org.id, revision.id, normalized, decisions, [
        {
          groupId,
          memberContentDigests: [alphaRes.resolutionContentDigest, betaRes.resolutionContentDigest],
          groupResolutionDigest: groupDigest,
          selected: "open_allowed",
        },
      ]),
    );
    const now = new Date();
    const evaluate = () =>
      evaluateCanonicalLedger(ledger, {
        authorization: buildAuthorizationDocumentForOrg(org.id),
        evaluationTime: evaluationTimeAfter(now),
      });
    // Without grants: required.
    expect(evaluate().primaryReason).toBe("R005_AUTHORIZATION_REQUIRED");

    // Partial coverage grant for only alpha.
    recordAuthorizationEventForSession(
      login!.sessionToken,
      {
        action: "grant",
        coveredDecisionIds: ["dec_rule_alpha"],
        resolutionContentDigests: [alphaRes.resolutionContentDigest],
        dependencyBindingDigests: [alphaRes.dependencyBindingDigest],
        questionPresentationDigests: [alphaRes.questionPresentationDigest],
        evidencePresentedDigests: [alphaRes.evidencePresentedDigest],
        conflictGroupId: groupId,
        groupResolutionDigest: groupDigest,
      },
      { now },
    );
    expect(evaluate().primaryReason).toBe("R005_AUTHORIZATION_REQUIRED");

    // Full group coverage grant.
    recordAuthorizationEventForSession(
      login!.sessionToken,
      {
        action: "grant",
        coveredDecisionIds: ["dec_rule_alpha", "dec_rule_beta"],
        resolutionContentDigests: [alphaRes.resolutionContentDigest, betaRes.resolutionContentDigest],
        dependencyBindingDigests: [alphaRes.dependencyBindingDigest, betaRes.dependencyBindingDigest],
        questionPresentationDigests: [alphaRes.questionPresentationDigest, betaRes.questionPresentationDigest],
        evidencePresentedDigests: [alphaRes.evidencePresentedDigest, betaRes.evidencePresentedDigest],
        conflictGroupId: groupId,
        groupResolutionDigest: groupDigest,
      },
      { now: new Date(now.getTime() + 10) },
    );
    expect(evaluate().admitted).toBe(true);
  });

  test("pure test principal provider covers wrong org/role/kind, replay, expiry, supersession, content change", () => {
    const resolution = {
      resolutionContentDigest: digestCanonicalJson({ content: "v1" }),
      dependencyBindingDigest: digestCanonicalJson({ dep: "v1" }),
      questionPresentationDigest: digestCanonicalJson({ q: "v1" }),
      evidencePresentedDigest: digestCanonicalJson({ e: "v1" }),
    };
    const orgId = "org-auth-pure";
    const now = "2026-12-25T12:00:00.000Z";
    const evalTime = "2026-12-25T13:00:00.000Z";
    const principals = {
      "human-good": {
        kind: "human",
        organizationId: orgId,
        roles: ["owner"],
        permissions: ["decision:authorize"],
        revoked: false,
      },
      "human-other": {
        kind: "human",
        organizationId: "org-other",
        roles: ["owner"],
        permissions: ["decision:authorize"],
        revoked: false,
      },
      "human-viewer": {
        kind: "human",
        organizationId: orgId,
        roles: ["viewer"],
        permissions: ["org:view"],
        revoked: false,
      },
      "service-1": {
        kind: "service",
        organizationId: orgId,
        roles: ["automation"],
        permissions: ["decision:authorize"],
        revoked: false,
      },
    };
    const grantEvent = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      eventId: "evt_grant",
      organizationId: orgId,
      action: "grant",
      coveredDecisionIds: ["dec_1", "dec_2"],
      actor: {
        principalId: "human-good",
        kind: "human",
        organizationId: orgId,
        role: "owner",
        permissionRef: "decision:authorize",
        authenticated: true,
      },
      channelRef: "session-1",
      timestamp: now,
      resolutionContentDigests: [resolution.resolutionContentDigest, resolution.resolutionContentDigest],
      dependencyBindingDigests: [resolution.dependencyBindingDigest, resolution.dependencyBindingDigest],
      questionPresentationDigests: [resolution.questionPresentationDigest, resolution.questionPresentationDigest],
      evidencePresentedDigests: [resolution.evidencePresentedDigest, resolution.evidencePresentedDigest],
      conflictGroupId: null,
      groupResolutionDigest: null,
      priorEventId: null,
      targetEventId: null,
      expiresAt: null,
      ...overrides,
    });
    const evaluate = (
      events: unknown[],
      options: { resolutions?: Array<typeof resolution | null> } = {},
    ) =>
      evaluateEffectiveAuthorization({
        organizationId: orgId,
        evaluationTime: evalTime,
        decisions: [
          {
            decisionId: "dec_1",
            blockingRequired: true,
            resolution: options.resolutions?.[0] === undefined ? resolution : options.resolutions[0],
          },
          {
            decisionId: "dec_2",
            blockingRequired: true,
            resolution: options.resolutions?.[1] === undefined ? resolution : options.resolutions[1],
          },
        ],
        principals,
        events,
        permittedRoles: ["owner"],
      });

    // Valid single-decision grant + valid second grant = authorized.
    const single = (id: "dec_1" | "dec_2", eventId: string) =>
      grantEvent({
        eventId,
        coveredDecisionIds: [id],
        resolutionContentDigests: [resolution.resolutionContentDigest],
        dependencyBindingDigests: [resolution.dependencyBindingDigest],
        questionPresentationDigests: [resolution.questionPresentationDigest],
        evidencePresentedDigests: [resolution.evidencePresentedDigest],
      });
    expect(evaluate([single("dec_1", "e1"), single("dec_2", "e2")]).decisions.every((d) => d.authorized)).toBe(true);

    // Group coverage: one grant covers both -> authorized; covering only one leaves other required.
    const oneOnly = evaluate([single("dec_1", "e1")]);
    expect(oneOnly.decisions.find((d) => d.decisionId === "dec_1")?.status).toBe("authorized");
    expect(oneOnly.decisions.find((d) => d.decisionId === "dec_2")?.status).toBe("required");
    expect(oneOnly.reasonClasses).toEqual(["R005_AUTHORIZATION_REQUIRED"]);

    // Revocation -> required.
    const revoked = evaluate([
      single("dec_1", "e1"),
      single("dec_2", "e2"),
      single("dec_1", "e3") && {
        ...single("dec_1", "e3"),
        action: "revoke",
        targetEventId: "e1",
      },
    ]);
    expect(revoked.decisions.find((d) => d.decisionId === "dec_1")?.status).toBe("required");
    expect(revoked.reasonClasses).toContain("R005_AUTHORIZATION_REQUIRED");

    // Supersede acts as replacement grant after removing target.
    const superseded = evaluate([
      single("dec_1", "e1"),
      single("dec_2", "e2"),
      { ...single("dec_1", "e4"), action: "supersede", targetEventId: "e1", timestamp: "2026-12-25T12:10:00.000Z" },
    ]);
    expect(superseded.decisions.find((d) => d.decisionId === "dec_1")?.status).toBe("authorized");
    expect(superseded.decisions.find((d) => d.decisionId === "dec_1")?.activeEventIds).toEqual(["e4"]);

    // Expiry -> required.
    const expired = evaluate([
      single("dec_1", "e1") && { ...single("dec_1", "e1"), expiresAt: "2026-12-25T12:30:00.000Z" },
      single("dec_2", "e2"),
    ]);
    expect(expired.decisions.find((d) => d.decisionId === "dec_1")?.status).toBe("required");

    // Wrong org actor -> invalid.
    const wrongOrg = evaluate([
      single("dec_1", "e1") && {
        ...single("dec_1", "e1"),
        actor: { ...(single("dec_1", "e1").actor as object), principalId: "human-other", organizationId: "org-other" },
      },
      single("dec_2", "e2"),
    ]);
    expect(wrongOrg.decisions.find((d) => d.decisionId === "dec_1")?.status).toBe("invalid");
    expect(wrongOrg.reasonClasses).toEqual(["R005_AUTHORIZATION_INVALID"]);

    // Wrong role / missing permission -> invalid.
    const wrongRole = evaluate([
      single("dec_1", "e1") && {
        ...single("dec_1", "e1"),
        actor: { ...(single("dec_1", "e1").actor as object), principalId: "human-viewer", role: "viewer", permissionRef: "org:view" },
      },
      single("dec_2", "e2"),
    ]);
    expect(wrongRole.decisions.find((d) => d.decisionId === "dec_1")?.status).toBe("invalid");

    // Service kind -> invalid.
    const wrongKind = evaluate([
      single("dec_1", "e1") && {
        ...single("dec_1", "e1"),
        actor: { ...(single("dec_1", "e1").actor as object), principalId: "service-1", kind: "service", role: "automation" },
      },
      single("dec_2", "e2"),
    ]);
    expect(wrongKind.decisions.find((d) => d.decisionId === "dec_1")?.status).toBe("invalid");

    // Replay duplicate event id -> invalid.
    const replay = evaluate([single("dec_1", "dup"), single("dec_1", "dup"), single("dec_2", "e2")]);
    expect(replay.reasonClasses).toContain("R005_AUTHORIZATION_INVALID");

    // Resolution content change makes exact binding mismatch -> invalid.
    const contentChanged = evaluate(
      [single("dec_1", "e1"), single("dec_2", "e2")],
      {
        resolutions: [
          { ...resolution, resolutionContentDigest: digestCanonicalJson({ content: "v2" }) },
          resolution,
        ],
      },
    );
    expect(contentChanged.decisions.find((d) => d.decisionId === "dec_1")?.status).toBe("invalid");
  });
});
