import { getDb, runMigrations } from "./db";
import { digestCanonicalJson } from "./decision-state-primitives";
import { inspectRevisionDecisionState } from "./decision-ledger-store";

/**
 * R-006 M6 faithful production carry-forward harness.
 *
 * This harness invokes the real production setup actions (no production-path
 * mocking). A conformant Next server-action request/cache context must be
 * supplied through `invokeWithRequestContext` (an approved invocation path) or
 * provided by a real Next request environment; without it the real actions
 * fail with the Next static generation store invariant and the harness
 * faithfully records `not_evaluated` — it never fabricates production
 * carry-forward evidence.
 */

export const PRODUCTION_CARRY_FORWARD_HARNESS_VERSION = "r006-pcf-harness-1";

export interface HarnessStateSnapshot {
  revisionCount: number;
  latestRevisionId: number | null;
  latestRevisionHasCanonicalLedger: boolean;
  canonicalLedgerCount: number;
  canonicalLedgerDigest: string | null;
  legacySpecDecisionCount: number;
  legacyProvenancePresent: boolean;
}

export interface ProductionCarryForwardHarnessInput {
  organizationId: number;
  slug: string;
  action: "saveBlueprint" | "saveSetup";
  formData?: Record<string, string>;
  /** Approved invocation path that executes the action inside a real Next request/cache context. */
  invokeWithRequestContext?: <T>(action: () => Promise<T>) => Promise<T>;
  now?: Date;
}

export interface ProductionCarryForwardHarnessResult {
  harnessVersion: string;
  evidenceStatus: "evaluated" | "not_evaluated";
  classification: string;
  actionResult: unknown;
  actionError: string | null;
  before: HarnessStateSnapshot;
  after: HarnessStateSnapshot;
  productionCarryForwardBehavior:
    | "not_evaluated"
    | "observed_conformant"
    | "observed_nonconformant";
  notes: string[];
}

function snapshot(organizationId: number): HarnessStateSnapshot {
  const db = getDb();
  const revisions = db
    .prepare(
      "SELECT id, revision, provenance_json FROM customization_brief_revisions WHERE organization_id = ? ORDER BY revision DESC, id DESC",
    )
    .all(organizationId) as Array<{ id: number; revision: number; provenance_json: string | null }>;
  const ledgers = db
    .prepare(
      `SELECT l.ledger_digest FROM decision_ledgers l
        WHERE l.organization_id = ? ORDER BY l.id ASC`,
    )
    .all(organizationId) as Array<{ ledger_digest: string }>;
  const legacyRows = db
    .prepare(
      `SELECT COUNT(*) AS n FROM spec_decisions d
        JOIN customization_brief_revisions r ON r.id = d.revision_id
       WHERE r.organization_id = ?`,
    )
    .get(organizationId) as { n: number };
  const latest = revisions[0] ?? null;
  const latestCanonical = latest
    ? inspectRevisionDecisionState(latest.id).source === "canonical"
    : false;
  return {
    revisionCount: revisions.length,
    latestRevisionId: latest?.id ?? null,
    latestRevisionHasCanonicalLedger: latestCanonical,
    canonicalLedgerCount: ledgers.length,
    canonicalLedgerDigest:
      ledgers.length > 0
        ? digestCanonicalJson(ledgers.map((l) => l.ledger_digest))
        : null,
    legacySpecDecisionCount: legacyRows.n,
    legacyProvenancePresent: latest ? latest.provenance_json !== null : false,
  };
}

export async function runProductionCarryForwardHarness(
  input: ProductionCarryForwardHarnessInput,
): Promise<ProductionCarryForwardHarnessResult> {
  runMigrations();
  const before = snapshot(input.organizationId);
  const form = new FormData();
  for (const [key, value] of Object.entries(input.formData ?? {})) {
    form.set(key, value);
  }
  const invoke = input.invokeWithRequestContext ?? (async <T>(action: () => Promise<T>) => action());
  const actions = await import("../app/orgs/[slug]/setup/actions");
  const action =
    input.action === "saveBlueprint"
      ? () => actions.saveBlueprintAction(input.slug, form)
      : () => actions.saveSetupAction(input.slug, form);
  let actionResult: unknown = null;
  let actionError: string | null = null;
  let threw = false;
  try {
    actionResult = await invoke(action);
  } catch (error) {
    threw = true;
    actionError = error instanceof Error ? error.message : String(error);
  }
  const after = snapshot(input.organizationId);
  const combined = [
    actionError ?? "",
    typeof actionResult === "object" && actionResult !== null
      ? String((actionResult as { error?: unknown }).error ?? "")
      : "",
  ].join(" ");
  const contextMissing =
    /static generation store missing/i.test(combined) ||
    /Invariant:.*revalidatePath/i.test(combined) ||
    /outside a request scope/i.test(combined);
  if (contextMissing) {
    return {
      harnessVersion: PRODUCTION_CARRY_FORWARD_HARNESS_VERSION,
      evidenceStatus: "not_evaluated",
      classification: "next_request_context_missing",
      actionResult,
      actionError,
      before,
      after,
      productionCarryForwardBehavior: "not_evaluated",
      notes: [
        "Real production action invoked without a conformant Next request/cache context; R-004 found this invariant failure mode.",
        "Production carry-forward behavior remains not_evaluated; no production claim is made.",
        threw ? "Action threw the invariant rather than returning an error object." : "Action returned an error object.",
      ],
    };
  }
  const actionOk =
    typeof actionResult === "object" &&
    actionResult !== null &&
    (actionResult as { ok?: unknown }).ok === true;
  const newRevisionCreated = after.revisionCount > before.revisionCount;
  const latestHasCanonical = after.latestRevisionHasCanonicalLedger;
  const behavior =
    actionOk && newRevisionCreated && latestHasCanonical
      ? "observed_conformant"
      : newRevisionCreated
        ? "observed_nonconformant"
        : actionOk
          ? "observed_nonconformant"
          : "not_evaluated";
  if (behavior === "not_evaluated") {
    return {
      harnessVersion: PRODUCTION_CARRY_FORWARD_HARNESS_VERSION,
      evidenceStatus: "not_evaluated",
      classification: "action_failed_no_state_change",
      actionResult,
      actionError,
      before,
      after,
      productionCarryForwardBehavior: "not_evaluated",
      notes: [
        "Real production action failed without creating a revision; no production carry-forward behavior was observed.",
        "No production claim is made from an action error/no-change outcome.",
      ],
    };
  }
  return {
    harnessVersion: PRODUCTION_CARRY_FORWARD_HARNESS_VERSION,
    evidenceStatus: "evaluated",
    classification: actionOk ? "action_completed" : "action_returned_error",
    actionResult,
    actionError,
    before,
    after,
    productionCarryForwardBehavior: behavior,
    notes: [
      "Real production action evaluated under an approved invocation path/request context.",
      "Canonical ledger presence and atomic failure behavior inspected from durable state.",
    ],
  };
}
