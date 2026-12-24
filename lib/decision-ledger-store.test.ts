import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, getDb, runMigrations } from "./db";
import { createOrganization } from "./orgs";
import { compileDiscoveredBlueprint } from "./app-spec-contract";
import { saveBriefRevision } from "./customization-brief";
import { saveSpecProvenance } from "./spec-provenance-store";
import { normalizeProvenance } from "./app-spec-contract";
import { digestCanonicalJson } from "./decision-state-primitives";
import {
  canonicalInputManifestDigest,
  computeDecisionDependencyProjection,
  computeDiscoveryInputProjection,
  computeResolutionBindingDigests,
  PD02_DEFAULT_POLICY,
  type NormalizedDecisionInputs,
} from "./decision-state-model";
import {
  deriveNormalizedDecisionInputsForRevisionInput,
  deriveNormalizedDecisionInputsFromRevision,
  evaluateCanonicalLedger,
  evaluateRevisionDecisionState,
  getDecisionLedgerForRevision,
  inspectRevisionDecisionState,
  listDecisionLedgers,
  saveBriefRevisionWithDecisionLedger,
  saveCarriedForwardRevisionWithLedger,
  saveDecisionLedger,
  type SaveDecisionLedgerInput,
} from "./decision-ledger-store";

const DB = join(tmpdir(), `veyra-decision-ledger-${process.pid}.db`);
const DATA = join(tmpdir(), `veyra-decision-ledger-data-${process.pid}`);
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

let orgCounter = 0;
function newOrg() {
  orgCounter++;
  return createOrganization({
    name: `Ledger Org ${orgCounter}`,
    slug: `ledger-org-${orgCounter}`,
    businessType: "services",
    tokenBudget: 500000,
  });
}

function minimalBlueprint(currency: string | null = "USD") {
  return {
    spec: {
      specVersion: 1 as const,
      app: {
        name: "Ledger App",
        tagline: "Ledger",
        timezone: "UTC",
        ...(currency !== null ? { currency } : {}),
      },
      entities: [],
      rules: [],
      dashboards: [],
      navigation: [],
    },
    setupForm: { sections: [] },
  } as unknown as ReturnType<typeof compileDiscoveredBlueprint>;
}

function revisionInput(
  orgId: number,
  description = "Ledger business",
  currency: string | null = "USD",
) {
  return {
    organizationId: orgId,
    businessDescription: description,
    blueprint: minimalBlueprint(currency),
  };
}

function normalizedForRevisionInput(
  orgId: number,
  description = "Ledger business",
  currency: string | null = "USD",
) {
  return deriveNormalizedDecisionInputsForRevisionInput(
    orgId,
    revisionInput(orgId, description, currency),
  );
}

function artifactFor(normalized: NormalizedDecisionInputs, decisionIds: string[] = []) {
  const projection = computeDiscoveryInputProjection(normalized, PD02_DEFAULT_POLICY);
  return {
    projection,
    artifact: {
      artifactDigest: digestCanonicalJson({ artifact: "pinned", projection: projection.digest }),
      artifactSchemaVersion: 2,
      inputProjectionDigest: projection.digest,
      decisionIds,
    },
  };
}

function ledgerInput(
  orgId: number,
  revisionId: number,
  normalized: NormalizedDecisionInputs,
  options: {
    decisions?: SaveDecisionLedgerInput["decisions"];
    decisionIds?: string[];
    artifactDigestSalt?: string;
  } = {},
): SaveDecisionLedgerInput {
  const { projection, artifact } = artifactFor(normalized, options.decisionIds ?? []);
  if (options.artifactDigestSalt) {
    artifact.artifactDigest = digestCanonicalJson({
      artifact: options.artifactDigestSalt,
      projection: projection.digest,
    });
  }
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
    discoveryArtifact: artifact,
    decisions: options.decisions ?? [],
  };
}

function currencyDecision(normalized: NormalizedDecisionInputs, selected = "USD") {
  const dep = computeDecisionDependencyProjection({
    decisionId: "dec_currency",
    path: "spec.app.currency",
    decisionClass: "currency",
    normalized,
  }).digest;
  const binding = computeResolutionBindingDigests({
    decisionId: "dec_currency",
    path: "spec.app.currency",
    decisionClass: "currency",
    conflictGroup: null,
    origin: "inferred",
    evidenceRef: null,
    selected,
    explanation: null,
    question: null,
    options: null,
    evidencePresented: null,
  });
  return {
    decisionId: "dec_currency",
    path: "spec.app.currency",
    origin: "inferred",
    assumptionClass: "currency",
    conflictGroup: null,
    evidenceRef: null,
    storedBlockingFlag: false,
    resolution: {
      selected,
      resolutionContentDigest: binding.resolutionContentDigest,
      questionPresentationDigest: binding.questionPresentationDigest,
      evidencePresentedDigest: binding.evidencePresentedDigest,
      dependencyBindingDigest: dep,
    },
  };
}

describe("R-006 M2 — atomic canonical ledger and representation integrity", () => {
  test("missing provenance, explicit empty ledger, and verified-empty E are distinct at the boundary", () => {
    const org = newOrg();
    // Missing provenance on a new revision.
    const missingRevision = saveBriefRevision(revisionInput(org.id, "missing provenance"));
    const missingInspect = inspectRevisionDecisionState(missingRevision.id);
    expect(missingInspect.source).toBe("legacy_missing_provenance");
    expect(missingInspect.state).toBe("unrecorded");
    expect(missingInspect.presence).toBe("absent");
    expect(evaluateRevisionDecisionState(missingRevision.id).verification).toBeNull();
    expect(getDecisionLedgerForRevision(missingRevision.id)).toBeNull();

    // Explicit recorded zero-decision ledger with recomputed E empty -> verified_complete.
    // Persisted revision content without any consequential values (legacy shape)
    // is the only representation with an empty expected decision set E.
    const emptyRevision = saveBriefRevision(revisionInput(org.id, "empty expected set", null));
    getDb()
      .prepare("UPDATE customization_brief_revisions SET blueprint_json = ? WHERE id = ?")
      .run(
        JSON.stringify({
          spec: {
            specVersion: 1,
            app: { name: "Ledger App", tagline: "Ledger" },
            entities: [],
            rules: [],
            dashboards: [],
            navigation: [],
          },
          setupForm: { sections: [] },
        }),
        emptyRevision.id,
      );
    const emptyNormalized = deriveNormalizedDecisionInputsFromRevision(emptyRevision.id);
    expect(Object.keys(emptyNormalized.blueprint)).toEqual([]);
    const saved = {
      revision: emptyRevision,
      ledger: saveDecisionLedger(ledgerInput(org.id, emptyRevision.id, emptyNormalized)),
    };
    expect(saved.ledger.revisionId).toBe(saved.revision.id);
    const emptyInspect = inspectRevisionDecisionState(saved.revision.id);
    expect(emptyInspect.source).toBe("canonical");
    expect(emptyInspect.presence).toBe("recorded");
    expect(emptyInspect.explicitEmpty).toBe(true);
    expect(emptyInspect.state).toBe("recorded_unverified");
    const evaluated = evaluateRevisionDecisionState(saved.revision.id);
    expect(evaluated.verification?.verdict).toBe("admit");
    expect(evaluated.verification?.state).toBe("verified_complete");

    // Explicit empty ledger with non-empty recomputed E is invalid/incomplete,
    // not equivalent to unrecorded and not verified.
    const incompleteRevision = revisionInput(org.id, "empty ledger non-empty E", "USD");
    const currency = deriveNormalizedDecisionInputsForRevisionInput(org.id, incompleteRevision);
    const incomplete = saveBriefRevisionWithDecisionLedger({
      revision: incompleteRevision,
      ledger: (() => {
        const input = ledgerInput(org.id, 0, currency, { decisions: [] });
        const { organizationId: _org, revisionId: _rev, ...rest } = input;
        return rest;
      })(),
    });
    const incompleteInspect = inspectRevisionDecisionState(incomplete.revision.id);
    expect(incompleteInspect.source).toBe("canonical");
    expect(incompleteInspect.explicitEmpty).toBe(true);
    const incompleteEvaluation = evaluateRevisionDecisionState(incomplete.revision.id);
    expect(incompleteEvaluation.verification?.verdict).toBe("refuse");
    expect(incompleteEvaluation.verification?.state).toBe("invalid");
    expect(incompleteEvaluation.verification?.primaryReason).toBe("R005_LEDGER_INCOMPLETE");
  });

  test("revision + ledger commit atomically and failure injection never leaves a clear-looking latest revision", () => {
    const org = newOrg();
    for (const failurePoint of ["afterRevision", "beforeLedgerRows", "beforeCommit"] as const) {
      const failRevision = revisionInput(org.id, `fail ${failurePoint}`);
      const failNormalized = deriveNormalizedDecisionInputsForRevisionInput(org.id, failRevision);
      expect(() =>
        saveBriefRevisionWithDecisionLedger({
          revision: failRevision,
          ledger: (() => {
            const { organizationId: _org, revisionId: _rev, ...rest } = ledgerInput(org.id, 0, failNormalized);
            return rest;
          })(),
          hooks: {
            ...(failurePoint === "afterRevision"
              ? { onAfterRevisionInsert: () => { throw new Error("injected failure"); } }
              : {}),
            ...(failurePoint === "beforeLedgerRows"
              ? { onBeforeLedgerRows: () => { throw new Error("injected failure"); } }
              : {}),
            ...(failurePoint === "beforeCommit"
              ? { onBeforeCommit: () => { throw new Error("injected failure"); } }
              : {}),
          },
        }),
      ).toThrow(/injected failure/);
      const rows = getDb()
        .prepare("SELECT COUNT(*) AS n FROM customization_brief_revisions WHERE organization_id = ?")
        .get(org.id) as { n: number };
      expect(rows.n).toBe(0);
      const ledgers = getDb()
        .prepare("SELECT COUNT(*) AS n FROM decision_ledgers WHERE organization_id = ?")
        .get(org.id) as { n: number };
      expect(ledgers.n).toBe(0);
    }

    // Successful write still works after rollbacks.
    const committedRevision = revisionInput(org.id, "committed");
    const committedNormalized = deriveNormalizedDecisionInputsForRevisionInput(org.id, committedRevision);
    const saved = saveBriefRevisionWithDecisionLedger({
      revision: committedRevision,
      ledger: (() => {
        const { organizationId: _org, revisionId: _rev, ...rest } = ledgerInput(org.id, 0, committedNormalized);
        return rest;
      })(),
    });
    expect(saved.ledger.ledgerVersion).toBe(1);
    expect(saved.ledger.ledgerDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Failed append on an existing revision leaves previous ledger latest unchanged.
    expect(() =>
      saveDecisionLedger(
        ledgerInput(org.id, saved.revision.id, committedNormalized, { artifactDigestSalt: "v2" }),
        { onBeforeDecisionRows: () => { throw new Error("append failure"); } },
      ),
    ).toThrow(/append failure/);
    expect(listDecisionLedgers(saved.revision.id)).toHaveLength(1);
  });

  test("canonical ledger is append-only: updates/deletes abort, new versions append deterministically", () => {
    const org = newOrg();
    const revision = revisionInput(org.id);
    const normalized = deriveNormalizedDecisionInputsForRevisionInput(org.id, revision);
    const saved = saveBriefRevisionWithDecisionLedger({
      revision,
      ledger: (() => {
        const { organizationId: _org, revisionId: _rev, ...rest } = ledgerInput(org.id, 0, normalized, {
          decisions: [currencyDecision(normalized)],
          decisionIds: ["dec_currency"],
        });
        return rest;
      })(),
    });
    const db = getDb();
    expect(() =>
      db.prepare("UPDATE decision_ledgers SET ledger_digest = 'x' WHERE id = ?").run(saved.ledger.ledgerId),
    ).toThrow(/append-only/);
    expect(() =>
      db.prepare("DELETE FROM decision_ledgers WHERE id = ?").run(saved.ledger.ledgerId),
    ).toThrow(/append-only/);
    expect(() =>
      db.prepare("UPDATE decision_ledger_decisions SET origin = 'unresolved' WHERE ledger_id = ?").run(saved.ledger.ledgerId),
    ).toThrow();
    expect(() =>
      db.prepare("DELETE FROM decision_ledger_decisions WHERE ledger_id = ?").run(saved.ledger.ledgerId),
    ).toThrow(/append-only/);

    const v2 = saveDecisionLedger(
      ledgerInput(org.id, saved.revision.id, normalized, {
        artifactDigestSalt: "v2",
        decisions: [currencyDecision(normalized)],
        decisionIds: ["dec_currency"],
      }),
    );
    expect(v2.ledgerVersion).toBe(2);
    expect(listDecisionLedgers(saved.revision.id).map((l) => l.ledgerVersion)).toEqual([1, 2]);
    const v1Again = listDecisionLedgers(saved.revision.id)[0];
    expect(v1Again.ledgerDigest).toBe(saved.ledger.ledgerDigest);
  });

  test("legacy rows stay read-only evidence and are never silently upgraded", () => {
    const org = newOrg();
    const revision = saveBriefRevision(revisionInput(org.id, "legacy"));
    const blueprint = minimalBlueprint();
    saveSpecProvenance(revision.id, org.id, normalizeProvenance(blueprint, []));
    // Legacy provenance_json exists, so this is explicit legacy evidence, not canonical.
    const inspection = inspectRevisionDecisionState(revision.id);
    expect(inspection.source).toBe("legacy");
    expect(inspection.state).toBe("legacy_unverified");
    expect(inspection.legacyHasProvenanceColumn).toBe(true);
    expect(getDecisionLedgerForRevision(revision.id)).toBeNull();
    expect(evaluateRevisionDecisionState(revision.id).verification).toBeNull();

    // Adding a canonical ledger does not mutate legacy rows/provenance_json.
    const before = getDb()
      .prepare("SELECT provenance_json FROM customization_brief_revisions WHERE id = ?")
      .get(revision.id) as { provenance_json: string };
    const legacyCountBefore = (
      getDb().prepare("SELECT COUNT(*) AS n FROM spec_decisions WHERE revision_id = ?").get(revision.id) as { n: number }
    ).n;
    const canonical = saveDecisionLedger(
      ledgerInput(org.id, revision.id, deriveNormalizedDecisionInputsFromRevision(revision.id)),
    );
    expect(canonical.revisionId).toBe(revision.id);
    const after = getDb()
      .prepare("SELECT provenance_json FROM customization_brief_revisions WHERE id = ?")
      .get(revision.id) as { provenance_json: string };
    expect(after.provenance_json).toBe(before.provenance_json);
    expect(
      (getDb().prepare("SELECT COUNT(*) AS n FROM spec_decisions WHERE revision_id = ?").get(revision.id) as { n: number }).n,
    ).toBe(legacyCountBefore);
    expect(inspectRevisionDecisionState(revision.id).source).toBe("canonical");

    // Carry-forward from a legacy-only revision fails closed.
    const legacy2 = saveBriefRevision(revisionInput(org.id, "legacy2"));
    const legacyCarryRevision = revisionInput(org.id, "carried from legacy");
    expect(() =>
      saveCarriedForwardRevisionWithLedger({
        organizationId: org.id,
        fromRevisionId: legacy2.id,
        revision: legacyCarryRevision,
        normalizedInputs: deriveNormalizedDecisionInputsForRevisionInput(org.id, legacyCarryRevision),
      }),
    ).toThrow(/R005_STATE_UNRECORDED/);
  });

  test("carry-forward recomputes bindings, preserves only unchanged resolutions, and never copies authorizations", () => {
    const org = newOrg();
    const baseRevision = revisionInput(org.id, "base currency USD", "USD");
    const baseNormalized = deriveNormalizedDecisionInputsForRevisionInput(org.id, baseRevision);
    const created = saveBriefRevisionWithDecisionLedger({
      revision: baseRevision,
      ledger: (() => {
        const input = ledgerInput(org.id, 0, baseNormalized, {
          decisions: [currencyDecision(baseNormalized)],
          decisionIds: ["dec_currency"],
        });
        const { organizationId: _org, revisionId: _rev, ...rest } = input;
        return rest;
      })(),
    });
    const previous = getDecisionLedgerForRevision(created.revision.id)!;
    expect(previous.decisions).toHaveLength(1);

    const unchangedRevision = revisionInput(org.id, "same currency", "USD");
    const unchanged = saveCarriedForwardRevisionWithLedger({
      organizationId: org.id,
      fromRevisionId: created.revision.id,
      revision: unchangedRevision,
      normalizedInputs: deriveNormalizedDecisionInputsForRevisionInput(org.id, unchangedRevision),
    });
    expect(unchanged.carriedForward.preservedDecisionIds).toEqual(["dec_currency"]);
    const unchangedLedger = getDecisionLedgerForRevision(unchanged.revision.id)!;
    expect(unchangedLedger.decisions[0].resolution?.selected).toBe("USD");
    expect(unchangedLedger.storedVerificationProof).toBeNull();
    // Preserved resolution still requires fresh authorization for blocking-required origin.
    expect(unchangedLedger.decisions[0].origin).toBe("inferred");
    const evaluated = evaluateCanonicalLedger(unchangedLedger);
    expect(evaluated.admitted).toBe(false);
    expect(evaluated.reasonClasses).toContain("R005_AUTHORIZATION_REQUIRED");

    const changedRevision = revisionInput(org.id, "changed currency EUR", "EUR");
    const changed = saveCarriedForwardRevisionWithLedger({
      organizationId: org.id,
      fromRevisionId: created.revision.id,
      revision: changedRevision,
      normalizedInputs: deriveNormalizedDecisionInputsForRevisionInput(org.id, changedRevision),
    });
    expect(changed.carriedForward.preservedDecisionIds).toEqual([]);
    expect(changed.carriedForward.resetDecisionIds).toEqual(["dec_currency"]);
    const changedLedger = getDecisionLedgerForRevision(changed.revision.id)!;
    expect(changedLedger.decisions[0].resolution).toBeNull();
    expect(changedLedger.decisions[0].origin).toBe("unresolved");
    expect(changedLedger.decisions[0].storedBlockingFlag).toBe(true);
    // No authorization storage exists on ledger rows.
    expect(JSON.stringify(changedLedger)).not.toMatch(/resolvedBy|resolvedAt|authorization_events/);
  });

  test("carry-forward revision+ledger commit is atomic under failure injection", () => {
    const org = newOrg();
    const baseRevision = revisionInput(org.id, "carry base");
    const baseNormalized = deriveNormalizedDecisionInputsForRevisionInput(org.id, baseRevision);
    const created = saveBriefRevisionWithDecisionLedger({
      revision: baseRevision,
      ledger: (() => {
        const { organizationId: _org, revisionId: _rev, ...rest } = ledgerInput(org.id, 0, baseNormalized, {
          decisions: [currencyDecision(baseNormalized)],
          decisionIds: ["dec_currency"],
        });
        return rest;
      })(),
    });
    const db = getDb();
    const revisionsBefore = (
      db.prepare("SELECT COUNT(*) AS n FROM customization_brief_revisions WHERE organization_id = ?").get(org.id) as { n: number }
    ).n;
    const ledgersBefore = (
      db.prepare("SELECT COUNT(*) AS n FROM decision_ledgers WHERE organization_id = ?").get(org.id) as { n: number }
    ).n;
    const carryFailRevision = revisionInput(org.id, "carry fail");
    expect(() =>
      saveCarriedForwardRevisionWithLedger({
        organizationId: org.id,
        fromRevisionId: created.revision.id,
        revision: carryFailRevision,
        normalizedInputs: deriveNormalizedDecisionInputsForRevisionInput(org.id, carryFailRevision),
        hooks: {
          onBeforeCommit: () => {
            throw new Error("carry-forward injected failure");
          },
        },
      }),
    ).toThrow(/carry-forward injected failure/);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM customization_brief_revisions WHERE organization_id = ?").get(org.id) as { n: number }).n,
    ).toBe(revisionsBefore);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM decision_ledgers WHERE organization_id = ?").get(org.id) as { n: number }).n,
    ).toBe(ledgersBefore);
    expect(getDecisionLedgerForRevision(created.revision.id)?.ledgerDigest).toBe(created.ledger.ledgerDigest);
  });

  test("F-02/F-05: ledger refuses caller normalized inputs or manifest digests that do not match persisted revision content", () => {
    const org = newOrg();
    const revision = saveBriefRevision(revisionInput(org.id, "revision truth USD", "USD"));
    const derived = deriveNormalizedDecisionInputsFromRevision(revision.id);
    expect(derived.blueprint["spec.app.currency"]).toBe("USD");
    const mismatched: NormalizedDecisionInputs = {
      ...derived,
      blueprint: { ...derived.blueprint, "spec.app.currency": "EUR" },
    };
    expect(() =>
      saveDecisionLedger(ledgerInput(org.id, revision.id, mismatched)),
    ).toThrow(/normalizedInputs do not match the persisted brief revision content/);
    expect(() =>
      saveDecisionLedger({
        ...ledgerInput(org.id, revision.id, derived),
        inputManifest: ledgerInput(org.id, revision.id, mismatched).inputManifest,
      }),
    ).toThrow(/inputManifest\.digest does not match canonical frozen input manifest/);
    expect(() =>
      saveDecisionLedger({
        ...ledgerInput(org.id, revision.id, derived),
        inputManifest: {
          ...ledgerInput(org.id, revision.id, derived).inputManifest,
          digest: "opaque-manifest-ref",
        },
      }),
    ).toThrow(/inputManifest\.digest does not match canonical frozen input manifest/);

    // R-03: ledger saves require an explicit supported excluded-field policy pin.
    const missingPolicyManifest = JSON.parse(
      JSON.stringify(ledgerInput(org.id, revision.id, derived).inputManifest),
    ) as Record<string, unknown>;
    delete missingPolicyManifest.excludedFieldPolicy;
    missingPolicyManifest.digest = canonicalInputManifestDigest(missingPolicyManifest, derived);
    expect(() =>
      saveDecisionLedger({
        ...ledgerInput(org.id, revision.id, derived),
        inputManifest: missingPolicyManifest as SaveDecisionLedgerInput["inputManifest"],
      }),
    ).toThrow(/inputManifest\.excludedFieldPolicy is required/);

    const missingVersionManifest = JSON.parse(
      JSON.stringify(ledgerInput(org.id, revision.id, derived).inputManifest),
    ) as Record<string, unknown>;
    delete (missingVersionManifest.excludedFieldPolicy as Record<string, unknown>).policyVersion;
    missingVersionManifest.digest = canonicalInputManifestDigest(missingVersionManifest, derived);
    expect(() =>
      saveDecisionLedger({
        ...ledgerInput(org.id, revision.id, derived),
        inputManifest: missingVersionManifest as SaveDecisionLedgerInput["inputManifest"],
      }),
    ).toThrow(/inputManifest\.excludedFieldPolicy\.policyVersion is required/);
  });

  test("rejects invalid provenance inputs: duplicate identity, operator_confirmed, caller resolver fields", () => {
    const org = newOrg();
    const revision = saveBriefRevision(revisionInput(org.id));
    const normalized = deriveNormalizedDecisionInputsFromRevision(revision.id);
    const decision = currencyDecision(normalized);
    expect(() =>
      saveDecisionLedger(
        ledgerInput(org.id, revision.id, normalized, {
          decisions: [decision, { ...decision }],
          decisionIds: ["dec_currency"],
        }),
      ),
    ).toThrow(/duplicate decisionId/);
    expect(() =>
      saveDecisionLedger(
        ledgerInput(org.id, revision.id, normalized, {
          decisions: [{ ...decision, origin: "operator_confirmed" }],
          decisionIds: ["dec_currency"],
        }),
      ),
    ).toThrow(/not a valid/);
    expect(() =>
      saveDecisionLedger(
        ledgerInput(org.id, revision.id, normalized, {
          decisions: [{ ...decision, resolvedBy: "operator" } as never],
          decisionIds: ["dec_currency"],
        }),
      ),
    ).toThrow(/not canonical authorization evidence/);
    expect(() =>
      saveDecisionLedger(
        ledgerInput(org.id, revision.id + 9999, normalized),
      ),
    ).toThrow(/unknown brief revision/);
  });
});
