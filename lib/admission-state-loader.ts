import { getDb, runMigrations } from "./db";
import { DECISION_STATE_VERSIONS, EQUIVALENCE_POLICY_VERSION, digestCanonicalJson } from "./decision-state-primitives";
import {
  buildDecisionStateDocumentFromLedger,
  deriveNormalizedDecisionInputsFromRevision,
  getDecisionLedgerForRevision,
} from "./decision-ledger-store";
import { buildAuthorizationDocumentForOrg } from "./decision-authorization";
import type { DecisionStateDocument } from "./decision-state-verifier";

/**
 * Assemble the exact current decision-state document consumed by admission
 * recomputation. Legacy revisions without a canonical ledger are explicitly
 * unrecorded (never treated as clear); missing revisions are unrecorded too.
 */

function unrecordedDocument(
  organizationId: number,
  evaluationTime: string,
): DecisionStateDocument {
  return {
    fixtureVersion: "canonical-admission-state-1",
    synthetic: false,
    organizationId: String(organizationId),
    evaluationTime,
    versions: {
      ...DECISION_STATE_VERSIONS,
      equivalencePolicyVersion: EQUIVALENCE_POLICY_VERSION,
    },
    inputs: {
      normalized: {
        businessDescription: "",
        visualDirection: "",
        profile: { businessName: "", businessType: "services", tagline: "" },
        blueprint: {},
      },
    },
    inputManifest: {
      digest: digestCanonicalJson({ unrecorded: true, organizationId }),
      discoveryInputProjectionDigest: digestCanonicalJson({ unrecorded: true }),
      excludedFieldPolicy: { policyVersion: "1.0.0", excludedFields: [] },
    },
    admission: { checkpoint: null },
    pinnedDiscovery: {
      artifactPresent: false,
      artifactDigest: null,
      artifactSchemaVersion: null,
      inputProjectionDigest: null,
      decisionIds: [],
    },
    ledger: { presence: "unrecorded" },
    authorization: {
      scopeOrganizationId: String(organizationId),
      principals: {},
      events: [],
    },
    customerStatedEvidence: {},
  };
}

export function loadAdmissionStateDocumentForRevision(
  revisionId: number,
  options: { evaluationTime?: string } = {},
): DecisionStateDocument {
  runMigrations();
  const revision = getDb()
    .prepare("SELECT id, organization_id FROM customization_brief_revisions WHERE id = ?")
    .get(revisionId) as { id: number; organization_id: number } | undefined;
  const evaluationTime = options.evaluationTime ?? new Date().toISOString();
  if (!revision) {
    return unrecordedDocument(0, evaluationTime);
  }
  const ledger = getDecisionLedgerForRevision(revisionId);
  if (!ledger) {
    return unrecordedDocument(revision.organization_id, evaluationTime);
  }
  // GATE-2/GATE-4: evaluate the ledger only against inputs derived from the
  // persisted revision content; caller/stored normalized inputs are not authority.
  const normalizedInputs = deriveNormalizedDecisionInputsFromRevision(revisionId);
  return buildDecisionStateDocumentFromLedger(ledger, {
    evaluationTime,
    authorization: buildAuthorizationDocumentForOrg(revision.organization_id),
    normalizedInputs,
  });
}

export function findLatestRevisionIdForOrganization(organizationId: number): number | null {
  runMigrations();
  const row = getDb()
    .prepare(
      "SELECT id FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision DESC LIMIT 1",
    )
    .get(organizationId) as { id: number } | undefined;
  return row?.id ?? null;
}

export function loadAdmissionStateDocumentForOrganization(
  organizationId: number,
  options: { evaluationTime?: string } = {},
): DecisionStateDocument {
  const revisionId = findLatestRevisionIdForOrganization(organizationId);
  if (revisionId === null) {
    return unrecordedDocument(organizationId, options.evaluationTime ?? new Date().toISOString());
  }
  return loadAdmissionStateDocumentForRevision(revisionId, options);
}
