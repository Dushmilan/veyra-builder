import { randomUUID } from "node:crypto";
import { getDb, runMigrations } from "./db";
import { withImmediateTransaction } from "./db-transactions";
import { digestCanonicalJson } from "./decision-state-primitives";
import {
  R005_REASON_AUTHORIZATION_INVALID,
  R005_REASON_AUTHORIZATION_REQUIRED,
  R005_REASON_ORDER,
  type R005ReasonClass,
} from "./decision-state-model";
import type { AuthorizationEventDoc } from "./decision-state-verifier";
import {
  AUTHORIZER_ROLE,
  DECISION_AUTHORIZE_PERMISSION,
  assertCurrentVerifiedPrincipalContext,
  listOperatorPrincipals,
  verifyOperatorSession,
  type OperatorPrincipalDoc,
  type VerifiedPrincipalContext,
} from "./operator-auth";

/**
 * R-006 M3 C4: immutable exact-binding authorization events and pure effective
 * grant recomputation. Caller-supplied actor/role/channel/timestamp metadata
 * is rejected; events are recorded only from a server-verified permitted
 * human operator session and bind exact resolution/dependency/presentation/
 * evidence digests.
 */

const RFC3339_UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface RecordAuthorizationEventInput {
  eventId?: string;
  organizationId?: number | string;
  action: "grant" | "revoke" | "supersede";
  coveredDecisionIds: string[];
  resolutionContentDigests: string[];
  dependencyBindingDigests: string[];
  questionPresentationDigests: string[];
  evidencePresentedDigests: string[];
  conflictGroupId?: string | null;
  groupResolutionDigest?: string | null;
  priorEventId?: string | null;
  targetEventId?: string | null;
  expiresAt?: string | null;
}

export interface AuthorizationEventRecord {
  eventId: string;
  organizationId: number;
  action: "grant" | "revoke" | "supersede";
  coveredDecisionIds: string[];
  actorPrincipalId: string;
  actorRole: string;
  actorPermissionRef: string;
  channelRef: string;
  timestamp: string;
  resolutionContentDigests: string[];
  dependencyBindingDigests: string[];
  questionPresentationDigests: string[];
  evidencePresentedDigests: string[];
  conflictGroupId: string | null;
  groupResolutionDigest: string | null;
  priorEventId: string | null;
  targetEventId: string | null;
  expiresAt: string | null;
}

interface AuthorizationEventRow {
  event_id: string;
  organization_id: number;
  action: string;
  covered_decision_ids_json: string;
  actor_principal_id: string;
  actor_kind: string;
  actor_organization_id: number;
  actor_role: string;
  actor_permission_ref: string;
  channel_ref: string;
  event_timestamp: string;
  resolution_content_digests_json: string;
  dependency_binding_digests_json: string;
  question_presentation_digests_json: string;
  evidence_presented_digests_json: string;
  conflict_group_id: string | null;
  group_resolution_digest: string | null;
  prior_event_id: string | null;
  target_event_id: string | null;
  expires_at: string | null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function requireDigestArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`R005_AUTHORIZATION_INVALID: ${field} must be string[]`);
  }
  for (const entry of value) {
    if (!SHA256_DIGEST.test(entry)) {
      throw new Error(`R005_AUTHORIZATION_INVALID: ${field} entries must be sha256:<lowercase hex>`);
    }
  }
  return [...value];
}

function validateRecordInput(
  input: RecordAuthorizationEventInput,
  context: VerifiedPrincipalContext,
): void {
  if (!input || typeof input !== "object") {
    throw new Error("R005_AUTHORIZATION_INVALID: event input must be an object");
  }
  // Only server-derived principal metadata may populate actor fields.
  const forbidden = [
    "actor",
    "principalId",
    "actorPrincipalId",
    "actorKind",
    "kind",
    "role",
    "permissionRef",
    "channelRef",
    "timestamp",
    "authenticated",
    "resolvedBy",
    "resolvedAt",
  ] as const;
  for (const field of forbidden) {
    if (Object.prototype.hasOwnProperty.call(input, field)) {
      throw new Error(
        `R005_AUTHORIZATION_INVALID: caller-supplied ${field} cannot authorize; principal metadata is server-derived`,
      );
    }
  }
  if (input.action !== "grant" && input.action !== "revoke" && input.action !== "supersede") {
    throw new Error("R005_AUTHORIZATION_INVALID: action must be grant, revoke, or supersede");
  }
  if (
    input.organizationId !== undefined &&
    String(input.organizationId) !== String(context.organizationId)
  ) {
    throw new Error("R005_AUTHORIZATION_INVALID: event organization does not match session organization");
  }
  if (!Array.isArray(input.coveredDecisionIds) || input.coveredDecisionIds.length === 0 ||
      !input.coveredDecisionIds.every((id) => isNonEmptyString(id))) {
    throw new Error("R005_AUTHORIZATION_INVALID: coveredDecisionIds must be non-empty strings");
  }
  if (new Set(input.coveredDecisionIds).size !== input.coveredDecisionIds.length) {
    throw new Error("R005_AUTHORIZATION_INVALID: duplicate coveredDecisionIds");
  }
  const arrays: Array<[string, unknown]> = [
    ["resolutionContentDigests", input.resolutionContentDigests],
    ["dependencyBindingDigests", input.dependencyBindingDigests],
    ["questionPresentationDigests", input.questionPresentationDigests],
    ["evidencePresentedDigests", input.evidencePresentedDigests],
  ];
  for (const [field, value] of arrays) {
    const digests = requireDigestArray(value, field);
    if (digests.length !== input.coveredDecisionIds.length) {
      throw new Error(
        `R005_AUTHORIZATION_INVALID: ${field} length must align with coveredDecisionIds`,
      );
    }
  }
  if (input.expiresAt !== null && input.expiresAt !== undefined) {
    if (typeof input.expiresAt !== "string" || !RFC3339_UTC_MS.test(input.expiresAt) ||
        !Number.isFinite(Date.parse(input.expiresAt))) {
      throw new Error("R005_AUTHORIZATION_INVALID: expiresAt must be RFC3339 UTC with milliseconds");
    }
  }
  if (input.action === "revoke" || input.action === "supersede") {
    if (!isNonEmptyString(input.targetEventId) && !isNonEmptyString(input.priorEventId)) {
      throw new Error(
        "R005_AUTHORIZATION_INVALID: revoke/supersede events require targetEventId or priorEventId",
      );
    }
  }
}

function rowToRecord(row: AuthorizationEventRow): AuthorizationEventRecord {
  return {
    eventId: row.event_id,
    organizationId: row.organization_id,
    action: row.action as AuthorizationEventRecord["action"],
    coveredDecisionIds: JSON.parse(row.covered_decision_ids_json) as string[],
    actorPrincipalId: row.actor_principal_id,
    actorRole: row.actor_role,
    actorPermissionRef: row.actor_permission_ref,
    channelRef: row.channel_ref,
    timestamp: row.event_timestamp,
    resolutionContentDigests: JSON.parse(row.resolution_content_digests_json) as string[],
    dependencyBindingDigests: JSON.parse(row.dependency_binding_digests_json) as string[],
    questionPresentationDigests: JSON.parse(row.question_presentation_digests_json) as string[],
    evidencePresentedDigests: JSON.parse(row.evidence_presented_digests_json) as string[],
    conflictGroupId: row.conflict_group_id,
    groupResolutionDigest: row.group_resolution_digest,
    priorEventId: row.prior_event_id,
    targetEventId: row.target_event_id,
    expiresAt: row.expires_at,
  };
}

export interface RecordEventOptions {
  now?: Date;
}

function recordAuthorizationEventWithContext(
  context: VerifiedPrincipalContext,
  input: RecordAuthorizationEventInput,
  options: RecordEventOptions = {},
): AuthorizationEventRecord {
  runMigrations();
  const now = options.now ?? new Date();
  const verified = assertCurrentVerifiedPrincipalContext(context, { now });
  // PD-01 v1.0.0: organization-owner authorizer role + exact permission at grant time.
  if (
    verified.role !== AUTHORIZER_ROLE ||
    !verified.permissions.includes(DECISION_AUTHORIZE_PERMISSION)
  ) {
    throw new Error(
      "R005_AUTHORIZATION_INVALID: principal is not a permitted organization-owner authorizer",
    );
  }
  validateRecordInput(input, verified);
  const db = getDb();
  return withImmediateTransaction(db, () => {
    const org = db
      .prepare("SELECT id FROM organizations WHERE id = ?")
      .get(verified.organizationId) as { id: number } | undefined;
    if (!org) throw new Error("R005_AUTHORIZATION_INVALID: organization not found");
    const timestamp = now.toISOString();
    if (!RFC3339_UTC_MS.test(timestamp)) {
      throw new Error("R005_AUTHORIZATION_INVALID: server timestamp is not RFC3339 UTC ms");
    }
    const targetEventId = input.targetEventId ?? null;
    const priorEventId = input.priorEventId ?? null;
    const referenceId = targetEventId ?? priorEventId;
    if (input.action === "revoke" || input.action === "supersede") {
      const target = db
        .prepare("SELECT event_id, event_timestamp, organization_id FROM authorization_events WHERE event_id = ?")
        .get(referenceId) as
        | { event_id: string; event_timestamp: string; organization_id: number }
        | undefined;
      if (!target) {
        throw new Error("R005_AUTHORIZATION_INVALID: revocation/supersede target event not found");
      }
      if (target.organization_id !== verified.organizationId) {
        throw new Error("R005_AUTHORIZATION_INVALID: target event belongs to another organization");
      }
      if (Date.parse(timestamp) < Date.parse(target.event_timestamp)) {
        throw new Error("R005_AUTHORIZATION_INVALID: revocation/supersede precedes target event");
      }
    }
    const eventId = input.eventId ?? `evt_${randomUUID()}`;
    if (!isNonEmptyString(eventId)) {
      throw new Error("R005_AUTHORIZATION_INVALID: eventId required");
    }
    const existing = db
      .prepare("SELECT event_id FROM authorization_events WHERE event_id = ?")
      .get(eventId) as { event_id: string } | undefined;
    if (existing) {
      throw new Error("R005_AUTHORIZATION_INVALID: eventId already recorded (replay rejected)");
    }
    db.prepare(
      `INSERT INTO authorization_events
        (event_id, organization_id, action, covered_decision_ids_json, actor_principal_id,
         actor_kind, actor_organization_id, actor_role, actor_permission_ref, channel_ref,
         event_timestamp, resolution_content_digests_json, dependency_binding_digests_json,
         question_presentation_digests_json, evidence_presented_digests_json,
         conflict_group_id, group_resolution_digest, prior_event_id, target_event_id, expires_at)
       VALUES (?, ?, ?, ?, ?, 'human', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      verified.organizationId,
      input.action,
      JSON.stringify(input.coveredDecisionIds),
      verified.principalId,
      verified.organizationId,
      verified.role,
      DECISION_AUTHORIZE_PERMISSION,
      verified.channelRef,
      timestamp,
      JSON.stringify(input.resolutionContentDigests),
      JSON.stringify(input.dependencyBindingDigests),
      JSON.stringify(input.questionPresentationDigests),
      JSON.stringify(input.evidencePresentedDigests),
      input.conflictGroupId ?? null,
      input.groupResolutionDigest ?? null,
      priorEventId,
      targetEventId,
      input.expiresAt ?? null,
    );
    const row = db
      .prepare("SELECT * FROM authorization_events WHERE event_id = ?")
      .get(eventId) as AuthorizationEventRow;
    return rowToRecord(row);
  });
}

/**
 * Record an immutable authorization event from a server-issued session token.
 * The session token is verified server-side; caller actor/role/timestamp
 * fields are rejected and never used as authorization evidence.
 */
export function recordAuthorizationEventForSession(
  sessionToken: string,
  input: RecordAuthorizationEventInput,
  options: RecordEventOptions & { now?: Date } = {},
): AuthorizationEventRecord {
  const context = verifyOperatorSession(sessionToken, { now: options.now });
  if (!context) {
    throw new Error("R005_AUTHORIZATION_INVALID: session is invalid, expired, or revoked");
  }
  return recordAuthorizationEventWithContext(context, input, options);
}

/** Record from an already server-verified principal context (branded). */
export function recordAuthorizationEventForVerifiedPrincipal(
  context: VerifiedPrincipalContext,
  input: RecordAuthorizationEventInput,
  options: RecordEventOptions = {},
): AuthorizationEventRecord {
  return recordAuthorizationEventWithContext(context, input, options);
}

export function listAuthorizationEvents(organizationId: number): AuthorizationEventRecord[] {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT * FROM authorization_events WHERE organization_id = ?
        ORDER BY event_timestamp ASC, created_at ASC, event_id ASC`,
    )
    .all(organizationId) as AuthorizationEventRow[];
  return rows.map(rowToRecord);
}

export function getAuthorizationEvent(eventId: string): AuthorizationEventRecord | null {
  runMigrations();
  const row = getDb()
    .prepare("SELECT * FROM authorization_events WHERE event_id = ?")
    .get(eventId) as AuthorizationEventRow | undefined;
  return row ? rowToRecord(row) : null;
}

/** Convert stored events to the R-005 declarative event shape. */
export function authorizationEventsToDocument(
  organizationId: number,
  events: AuthorizationEventRecord[] = listAuthorizationEvents(organizationId),
): AuthorizationEventDoc[] {
  return events.map((event) => ({
    eventId: event.eventId,
    organizationId: String(organizationId),
    action: event.action,
    coveredDecisionIds: event.coveredDecisionIds,
    actor: {
      principalId: event.actorPrincipalId,
      kind: "human",
      organizationId: String(organizationId),
      role: event.actorRole,
      permissionRef: event.actorPermissionRef,
      authenticated: true,
    },
    channelRef: event.channelRef,
    timestamp: event.timestamp,
    resolutionContentDigests: event.resolutionContentDigests,
    dependencyBindingDigests: event.dependencyBindingDigests,
    questionPresentationDigests: event.questionPresentationDigests,
    evidencePresentedDigests: event.evidencePresentedDigests,
    conflictGroupId: event.conflictGroupId,
    groupResolutionDigest: event.groupResolutionDigest,
    priorEventId: event.priorEventId,
    targetEventId: event.targetEventId,
    expiresAt: event.expiresAt,
  }));
}

export function buildAuthorizationDocumentForOrg(organizationId: number): {
  scopeOrganizationId: string;
  principals: Record<string, OperatorPrincipalDoc>;
  events: AuthorizationEventDoc[];
} {
  return {
    scopeOrganizationId: String(organizationId),
    principals: listOperatorPrincipals(organizationId),
    events: authorizationEventsToDocument(organizationId),
  };
}

// ---------------------------------------------------------------------------
// Pure effective-grant evaluation (test principal provider friendly)
// ---------------------------------------------------------------------------

export interface AuthorizationDecisionContext {
  decisionId: string;
  path?: string;
  blockingRequired: boolean;
  conflictGroup?: string | null;
  resolution: null | {
    resolutionContentDigest: string;
    dependencyBindingDigest: string;
    questionPresentationDigest: string;
    evidencePresentedDigest: string;
  };
}

export interface EvaluateAuthorizationInput {
  organizationId: string;
  evaluationTime: string;
  decisions: AuthorizationDecisionContext[];
  principals: Record<string, Record<string, unknown>>;
  events: unknown[];
  permittedRoles?: string[];
  allowSyntheticOperatorRole?: boolean;
}

export interface EffectiveAuthorizationDecision {
  decisionId: string;
  status: "authorized" | "invalid" | "required" | "not_required";
  authorized: boolean;
  activeEventIds: string[];
  reasonClasses: R005ReasonClass[];
}

export interface EffectiveAuthorizationState {
  decisions: EffectiveAuthorizationDecision[];
  reasonClasses: R005ReasonClass[];
  digest: string;
}

/**
 * Pure deterministic effective-grant evaluation covering revocation,
 * supersession, expiry, wrong org/role/kind, replay, content/binding change,
 * and group coverage. Used by M3 tests and store-level recomputation.
 */
export function evaluateEffectiveAuthorization(
  input: EvaluateAuthorizationInput,
): EffectiveAuthorizationState {
  const permittedRoles = new Set(input.permittedRoles ?? [AUTHORIZER_ROLE]);
  const syntheticRole = input.allowSyntheticOperatorRole === true;
  const decisionById = new Map(input.decisions.map((d) => [d.decisionId, d]));
  const evaluationMs = Date.parse(input.evaluationTime);
  const diagnostics: Array<{ decisionId?: string; reasonClass: R005ReasonClass; code: string }> = [];
  const invalidDecisionIds = new Set<string>();
  const parsedEvents: Array<{
    raw: Record<string, unknown>;
    eventId: string;
    action: "grant" | "revoke" | "supersede";
    coveredDecisionIds: string[];
    timestampMs: number;
    expiresAtMs: number | null;
    targetEventId: string | null;
    priorEventId: string | null;
    valid: boolean;
  }> = [];
  const seenIds = new Set<string>();

  for (const rawEvent of input.events) {
    if (typeof rawEvent !== "object" || rawEvent === null || Array.isArray(rawEvent)) {
      diagnostics.push({ reasonClass: R005_REASON_AUTHORIZATION_INVALID, code: "EVENT_MALFORMED" });
      continue;
    }
    const event = rawEvent as Record<string, unknown>;
    const covered = Array.isArray(event.coveredDecisionIds) &&
      event.coveredDecisionIds.every((id) => isNonEmptyString(id))
      ? [...(event.coveredDecisionIds as string[])]
      : [];
    let valid = true;
    const invalidate = (code: string, decisionId?: string) => {
      if (valid) {
        diagnostics.push({
          reasonClass: R005_REASON_AUTHORIZATION_INVALID,
          code,
          decisionId,
        });
      }
      valid = false;
    };
    const eventId = isNonEmptyString(event.eventId) ? event.eventId : "";
    if (!eventId) invalidate("EVENT_ID_MISSING");
    else if (seenIds.has(eventId)) invalidate("EVENT_ID_REPLAYED");
    else seenIds.add(eventId);
    if (String(event.organizationId) !== input.organizationId) invalidate("EVENT_ORG_MISMATCH");
    const action = event.action;
    if (action !== "grant" && action !== "revoke" && action !== "supersede") {
      invalidate("EVENT_ACTION_INVALID");
    }
    if (!isNonEmptyString(event.channelRef)) invalidate("EVENT_CHANNEL_MISSING");
    if (typeof event.timestamp !== "string" || !RFC3339_UTC_MS.test(event.timestamp) ||
        !Number.isFinite(Date.parse(event.timestamp))) {
      invalidate("EVENT_TIMESTAMP_INVALID");
    }
    const timestampMs = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
    let expiresAtMs: number | null = null;
    if (event.expiresAt !== null && event.expiresAt !== undefined) {
      if (typeof event.expiresAt !== "string" || !RFC3339_UTC_MS.test(event.expiresAt)) {
        invalidate("EVENT_EXPIRY_INVALID");
      } else {
        expiresAtMs = Date.parse(event.expiresAt);
      }
    }
    if (covered.length === 0) invalidate("EVENT_COVERED_DECISIONS_INVALID");
    const arrayFields = [
      "resolutionContentDigests",
      "dependencyBindingDigests",
      "questionPresentationDigests",
      "evidencePresentedDigests",
    ] as const;
    const arraysOk = arrayFields.every((field) => {
      const value = event[field];
      return Array.isArray(value) && value.every((entry) => typeof entry === "string") &&
        value.length === covered.length;
    });
    if (!arraysOk) invalidate("EVENT_BINDING_ARRAYS_INVALID");

    const actor = event.actor;
    if (typeof actor !== "object" || actor === null || Array.isArray(actor)) {
      invalidate("ACTOR_MISSING");
    } else {
      const actorRecord = actor as Record<string, unknown>;
      if (!isNonEmptyString(actorRecord.principalId)) invalidate("ACTOR_PRINCIPAL_MISSING");
      if (actorRecord.kind !== "human") invalidate("ACTOR_KIND_FORBIDDEN");
      if (actorRecord.authenticated !== true) invalidate("ACTOR_NOT_AUTHENTICATED");
      if (String(actorRecord.organizationId) !== input.organizationId) {
        invalidate("ACTOR_ORG_MISMATCH");
      }
      if (actorRecord.permissionRef !== DECISION_AUTHORIZE_PERMISSION) {
        invalidate("ACTOR_PERMISSION_FORBIDDEN");
      }
      const role = isNonEmptyString(actorRecord.role) ? actorRecord.role : "";
      if (!permittedRoles.has(role) && !(syntheticRole && role === "operator")) {
        invalidate("ACTOR_ROLE_FORBIDDEN");
      }
      if (isNonEmptyString(actorRecord.principalId)) {
        const principal = input.principals[actorRecord.principalId];
        if (!principal) invalidate("PRINCIPAL_UNKNOWN");
        else {
          if (principal.kind !== "human") invalidate("PRINCIPAL_KIND_FORBIDDEN");
          if (principal.revoked === true) invalidate("PRINCIPAL_REVOKED");
          if (String(principal.organizationId) !== input.organizationId) {
            invalidate("PRINCIPAL_ORG_MISMATCH");
          }
          if (!Array.isArray(principal.roles) || !principal.roles.includes(role)) {
            invalidate("PRINCIPAL_ROLE_MISMATCH");
          }
          if (
            !Array.isArray(principal.permissions) ||
            !principal.permissions.includes(DECISION_AUTHORIZE_PERMISSION)
          ) {
            invalidate("PRINCIPAL_PERMISSION_MISSING");
          }
        }
      }
    }

    const targetEventId = isNonEmptyString(event.targetEventId) ? event.targetEventId : null;
    const priorEventId = isNonEmptyString(event.priorEventId) ? event.priorEventId : null;
    if ((action === "revoke" || action === "supersede") && !targetEventId && !priorEventId) {
      invalidate("REVOCATION_TARGET_MISSING");
    }

    if (valid && arraysOk) {
      for (let i = 0; i < covered.length; i++) {
        const decision = decisionById.get(covered[i]);
        if (!decision) {
          invalidate("UNKNOWN_DECISION", covered[i]);
          continue;
        }
        if (!decision.resolution) {
          invalidate("BINDING_MISSING_RESOLUTION", decision.decisionId);
          continue;
        }
        const matches =
          (event.resolutionContentDigests as string[])[i] === decision.resolution.resolutionContentDigest &&
          (event.dependencyBindingDigests as string[])[i] === decision.resolution.dependencyBindingDigest &&
          (event.questionPresentationDigests as string[])[i] === decision.resolution.questionPresentationDigest &&
          (event.evidencePresentedDigests as string[])[i] === decision.resolution.evidencePresentedDigest;
        if (!matches) invalidate("BINDING_MISMATCH", decision.decisionId);
        const eventGroup =
          typeof event.conflictGroupId === "string" ? event.conflictGroupId : null;
        if (eventGroup !== null && eventGroup !== (decision.conflictGroup ?? null)) {
          invalidate("CONFLICT_GROUP_MISMATCH", decision.decisionId);
        }
      }
    }
    parsedEvents.push({
      raw: event,
      eventId,
      action: action === "grant" || action === "revoke" || action === "supersede" ? action : "grant",
      coveredDecisionIds: covered,
      timestampMs,
      expiresAtMs,
      targetEventId,
      priorEventId,
      valid,
    });
    if (!valid) {
      for (const id of covered) invalidDecisionIds.add(id);
    }
  }

  const eventById = new Map(parsedEvents.map((e) => [e.eventId, e]));
  for (const parsed of parsedEvents) {
    if (!parsed.valid) continue;
    if (parsed.action === "revoke" || parsed.action === "supersede") {
      const targetId = parsed.targetEventId ?? parsed.priorEventId;
      const target = targetId ? eventById.get(targetId) : undefined;
      if (!target) {
        parsed.valid = false;
        diagnostics.push({
          decisionId: parsed.coveredDecisionIds[0],
          reasonClass: R005_REASON_AUTHORIZATION_INVALID,
          code: "REVOCATION_TARGET_UNKNOWN",
        });
        for (const id of parsed.coveredDecisionIds) invalidDecisionIds.add(id);
      } else if (parsed.timestampMs < target.timestampMs) {
        parsed.valid = false;
        diagnostics.push({
          decisionId: parsed.coveredDecisionIds[0],
          reasonClass: R005_REASON_AUTHORIZATION_INVALID,
          code: "REVOCATION_PRECEDES_TARGET",
        });
        for (const id of parsed.coveredDecisionIds) invalidDecisionIds.add(id);
      }
    }
  }

  const removed = new Set<string>();
  for (const parsed of parsedEvents) {
    if (!parsed.valid) continue;
    if (parsed.action === "revoke" || parsed.action === "supersede") {
      if (parsed.targetEventId) removed.add(parsed.targetEventId);
      if (parsed.priorEventId) removed.add(parsed.priorEventId);
    }
  }
  const activeByDecision = new Map<string, Set<string>>();
  for (const parsed of parsedEvents) {
    if (!parsed.valid) continue;
    if (parsed.action !== "grant" && parsed.action !== "supersede") continue;
    if (removed.has(parsed.eventId)) continue;
    if (parsed.expiresAtMs !== null && parsed.expiresAtMs <= evaluationMs) continue;
    for (const decisionId of parsed.coveredDecisionIds) {
      const set = activeByDecision.get(decisionId) ?? new Set<string>();
      set.add(parsed.eventId);
      activeByDecision.set(decisionId, set);
    }
  }

  const invalidIdsFromDiagnostics = new Set(
    diagnostics
      .filter((d) => d.reasonClass === R005_REASON_AUTHORIZATION_INVALID)
      .map((d) => d.decisionId)
      .filter((id): id is string => Boolean(id)),
  );
  for (const id of invalidIdsFromDiagnostics) invalidDecisionIds.add(id);

  const decisions: EffectiveAuthorizationDecision[] = [];
  for (const decision of input.decisions) {
    const active = [...(activeByDecision.get(decision.decisionId) ?? [])].sort();
    const reasons: R005ReasonClass[] = [];
    if (!decision.blockingRequired) {
      decisions.push({
        decisionId: decision.decisionId,
        status: "not_required",
        authorized: false,
        activeEventIds: active,
        reasonClasses: [],
      });
      continue;
    }
    if (invalidDecisionIds.has(decision.decisionId)) {
      reasons.push(R005_REASON_AUTHORIZATION_INVALID);
      decisions.push({
        decisionId: decision.decisionId,
        status: "invalid",
        authorized: false,
        activeEventIds: active,
        reasonClasses: reasons,
      });
      continue;
    }
    if (!decision.resolution || active.length === 0) {
      reasons.push(R005_REASON_AUTHORIZATION_REQUIRED);
      decisions.push({
        decisionId: decision.decisionId,
        status: "required",
        authorized: false,
        activeEventIds: active,
        reasonClasses: reasons,
      });
      continue;
    }
    decisions.push({
      decisionId: decision.decisionId,
      status: "authorized",
      authorized: true,
      activeEventIds: active,
      reasonClasses: [],
    });
  }
  const globalInvalid = diagnostics.some(
    (d) => d.reasonClass === R005_REASON_AUTHORIZATION_INVALID && !d.decisionId,
  );
  const reasonClasses = R005_REASON_ORDER.filter(
    (reason) =>
      decisions.some((d) => d.reasonClasses.includes(reason)) ||
      (globalInvalid && reason === R005_REASON_AUTHORIZATION_INVALID),
  );
  const digest = digestCanonicalJson({
    organizationId: input.organizationId,
    evaluationTime: input.evaluationTime,
    decisions: decisions.map((d) => ({
      decisionId: d.decisionId,
      status: d.status,
      activeEventIds: d.activeEventIds,
    })),
  });
  return { decisions, reasonClasses, digest };
}
