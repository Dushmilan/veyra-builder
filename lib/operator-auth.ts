import { randomBytes, randomUUID, createHash } from "node:crypto";
import * as argon2 from "argon2";
import { getDb, runMigrations } from "./db";
import { withImmediateTransaction } from "./db-transactions";

/**
 * R-006 M3 PD-01 S1 identity substrate: Builder-local operator credentials
 * (argon2id), server-issued sessions, organization membership and role
 * permissions. Caller-provided roles, headers, or actor strings are never
 * authentication inputs; only a server-verified session yields a principal
 * context that authorization recording accepts.
 */

export const AUTHORIZER_ROLE = "owner";
export const DECISION_AUTHORIZE_PERMISSION = "decision:authorize";
export const OPERATOR_ROLES = ["owner", "viewer", "member"] as const;
export type OperatorRole = (typeof OPERATOR_ROLES)[number];

const ROLE_PERMISSIONS: Record<OperatorRole, string[]> = {
  owner: [DECISION_AUTHORIZE_PERMISSION, "org:view", "org:manage"],
  viewer: ["org:view"],
  member: ["org:view"],
};

const RFC3339_UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Server-minted contexts are tracked by object identity in a module-private
 * WeakSet. Object spread/cloning cannot copy membership, and the set is not
 * reachable from caller code.
 */
const VERIFIED_PRINCIPAL_CONTEXTS = new WeakSet<object>();

export interface VerifiedPrincipalContext {
  userId: number;
  principalId: string;
  email: string;
  organizationId: number;
  role: OperatorRole;
  permissions: string[];
  sessionId: number;
  channelRef: string;
  expiresAt: string;
  authenticated: true;
  kind: "human";
}

export interface OperatorPrincipalDoc {
  kind: "human";
  organizationId: string;
  roles: string[];
  permissions: string[];
  revoked: boolean;
  [key: string]: unknown;
}

export interface RegisterOperatorInput {
  organizationId: number;
  email: string;
  password: string;
  role?: OperatorRole;
}

export interface AuthenticateOperatorInput {
  email: string;
  password: string;
  organizationId: number;
}

export interface SessionOptions {
  now?: Date;
  sessionTtlMs?: number;
}

function isoUtcMs(date: Date): string {
  return date.toISOString();
}

function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function assertValidEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new Error("operator email is invalid");
  }
  return normalized;
}

function assertValidPassword(password: string): void {
  if (typeof password !== "string" || password.length < 8) {
    throw new Error("operator password must be at least 8 characters");
  }
}

export async function registerOperatorUser(
  input: RegisterOperatorInput,
): Promise<{ userId: number; organizationId: number; email: string; role: OperatorRole }> {
  runMigrations();
  const email = assertValidEmail(input.email);
  assertValidPassword(input.password);
  const role = input.role ?? AUTHORIZER_ROLE;
  if (!(OPERATOR_ROLES as readonly string[]).includes(role)) {
    throw new Error(`unsupported operator role ${JSON.stringify(role)}`);
  }
  const db = getDb();
  const org = db
    .prepare("SELECT id FROM organizations WHERE id = ?")
    .get(input.organizationId) as { id: number } | undefined;
  if (!org) throw new Error(`unknown organization id ${input.organizationId}`);
  const passwordHash = await argon2.hash(input.password, {
    type: argon2.argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
  if (!passwordHash.startsWith("$argon2id$")) {
    throw new Error("password hash algorithm is not argon2id");
  }
  return withImmediateTransaction(db, () => {
    const existing = db
      .prepare("SELECT id FROM operator_users WHERE email = ?")
      .get(email) as { id: number } | undefined;
    if (existing) throw new Error(`operator email already registered: ${email}`);
    const inserted = db
      .prepare(
        "INSERT INTO operator_users (email, password_hash) VALUES (?, ?) RETURNING id",
      )
      .get(email, passwordHash) as { id: number };
    db.prepare(
      `INSERT INTO organization_memberships (user_id, organization_id, role, permissions_json)
       VALUES (?, ?, ?, ?)`,
    ).run(
      inserted.id,
      input.organizationId,
      role,
      JSON.stringify(ROLE_PERMISSIONS[role]),
    );
    return { userId: inserted.id, organizationId: input.organizationId, email, role };
  });
}

export function setMembershipRole(
  userId: number,
  organizationId: number,
  role: OperatorRole,
  options: { now?: Date; revoke?: boolean } = {},
): void {
  runMigrations();
  if (!(OPERATOR_ROLES as readonly string[]).includes(role)) {
    throw new Error(`unsupported operator role ${JSON.stringify(role)}`);
  }
  const db = getDb();
  const now = isoUtcMs(options.now ?? new Date());
  withImmediateTransaction(db, () => {
    const membership = db
      .prepare(
        "SELECT id FROM organization_memberships WHERE user_id = ? AND organization_id = ?",
      )
      .get(userId, organizationId) as { id: number } | undefined;
    if (!membership) throw new Error("operator membership not found");
    if (options.revoke) {
      db.prepare(
        "UPDATE organization_memberships SET active = 0, revoked_at = ? WHERE id = ?",
      ).run(now, membership.id);
    } else {
      db.prepare(
        "UPDATE organization_memberships SET role = ?, permissions_json = ?, active = 1, revoked_at = NULL WHERE id = ?",
      ).run(role, JSON.stringify(ROLE_PERMISSIONS[role]), membership.id);
    }
  });
}

export function disableOperatorUser(userId: number, options: { now?: Date } = {}): void {
  runMigrations();
  const now = isoUtcMs(options.now ?? new Date());
  getDb().prepare("UPDATE operator_users SET disabled_at = ? WHERE id = ?").run(now, userId);
}

function buildVerifiedContext(row: {
  user_id: number;
  email: string;
  organization_id: number;
  role: string;
  permissions_json: string;
  session_id: number;
  channel_ref: string;
  expires_at: string;
}): VerifiedPrincipalContext {
  const permissions = Object.freeze(JSON.parse(row.permissions_json) as string[]);
  const context: VerifiedPrincipalContext = {
    userId: row.user_id,
    principalId: `op-${row.user_id}`,
    email: row.email,
    organizationId: row.organization_id,
    role: row.role as OperatorRole,
    permissions: [...permissions],
    sessionId: row.session_id,
    channelRef: row.channel_ref,
    expiresAt: row.expires_at,
    authenticated: true,
    kind: "human",
  };
  Object.freeze(context.permissions);
  Object.freeze(context);
  VERIFIED_PRINCIPAL_CONTEXTS.add(context);
  return context;
}

export function isVerifiedPrincipalContext(
  value: unknown,
): value is VerifiedPrincipalContext {
  return (
    typeof value === "object" &&
    value !== null &&
    VERIFIED_PRINCIPAL_CONTEXTS.has(value)
  );
}

export function assertVerifiedPrincipalContext(
  value: unknown,
): VerifiedPrincipalContext {
  if (!isVerifiedPrincipalContext(value)) {
    throw new Error("R005_AUTHORIZATION_INVALID: unverified principal context");
  }
  return value;
}

/**
 * Re-verify that a server-minted context still corresponds to an active,
 * unrevoked, unexpired session and active owner membership at record time.
 */
export function assertCurrentVerifiedPrincipalContext(
  value: unknown,
  options: { now?: Date } = {},
): VerifiedPrincipalContext {
  const context = assertVerifiedPrincipalContext(value);
  runMigrations();
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const db = getDb();
  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.channel_ref, s.expires_at, s.revoked_at,
              u.email, u.disabled_at,
              m.organization_id, m.role, m.permissions_json, m.active,
              m.revoked_at AS membership_revoked_at
         FROM operator_sessions s
         JOIN operator_users u ON u.id = s.user_id
         JOIN organization_memberships m
           ON m.user_id = u.id AND m.organization_id = s.organization_id
        WHERE s.id = ? AND s.user_id = ? AND s.organization_id = ?`,
    )
    .get(context.sessionId, context.userId, context.organizationId) as
    | {
        session_id: number;
        channel_ref: string;
        expires_at: string;
        revoked_at: string | null;
        email: string;
        disabled_at: string | null;
        organization_id: number;
        role: string;
        permissions_json: string;
        active: number;
        membership_revoked_at: string | null;
      }
    | undefined;
  if (!row) throw new Error("R005_AUTHORIZATION_INVALID: verified session no longer exists");
  if (row.revoked_at !== null) throw new Error("R005_AUTHORIZATION_INVALID: session revoked");
  if (!RFC3339_UTC_MS.test(row.expires_at) || Date.parse(row.expires_at) <= now.getTime()) {
    throw new Error("R005_AUTHORIZATION_INVALID: session expired");
  }
  if (row.disabled_at !== null || row.active !== 1 || row.membership_revoked_at !== null) {
    throw new Error("R005_AUTHORIZATION_INVALID: operator membership is not active");
  }
  const permissions = JSON.parse(row.permissions_json) as unknown;
  if (
    row.channel_ref !== context.channelRef ||
    row.email.toLowerCase() !== context.email.toLowerCase() ||
    row.role !== context.role ||
    !Array.isArray(permissions) ||
    permissions.length !== context.permissions.length ||
    permissions.some((permission) => !context.permissions.includes(permission as string))
  ) {
    throw new Error(
      "R005_AUTHORIZATION_INVALID: verified principal no longer matches current membership",
    );
  }
  return context;
}

export async function authenticateOperator(
  input: AuthenticateOperatorInput,
  options: SessionOptions = {},
): Promise<{
  sessionToken: string;
  sessionId: number;
  channelRef: string;
  expiresAt: string;
  context: VerifiedPrincipalContext;
} | null> {
  runMigrations();
  const email = assertValidEmail(input.email);
  const db = getDb();
  const row = db
    .prepare(
      `SELECT u.id AS user_id, u.email, u.password_hash, u.disabled_at,
              m.organization_id, m.role, m.permissions_json, m.active, m.revoked_at
         FROM operator_users u
         JOIN organization_memberships m ON m.user_id = u.id
        WHERE u.email = ? AND m.organization_id = ?`,
    )
    .get(email, input.organizationId) as
    | {
        user_id: number;
        email: string;
        password_hash: string;
        disabled_at: string | null;
        organization_id: number;
        role: string;
        permissions_json: string;
        active: number;
        revoked_at: string | null;
      }
    | undefined;
  if (!row) return null;
  if (row.disabled_at !== null || row.active !== 1 || row.revoked_at !== null) return null;
  if (!row.password_hash.startsWith("$argon2id$")) return null;
  let valid = false;
  try {
    valid = await argon2.verify(row.password_hash, input.password);
  } catch {
    valid = false;
  }
  if (!valid) return null;

  const now = options.now ?? new Date();
  const ttl = options.sessionTtlMs ?? 8 * 60 * 60 * 1000;
  const issuedAt = isoUtcMs(now);
  const expiresAt = isoUtcMs(new Date(now.getTime() + ttl));
  const sessionToken = randomBytes(32).toString("base64url");
  const channelRef = `session-${randomUUID()}`;
  const tokenHash = hashSessionToken(sessionToken);
  const sessionId = withImmediateTransaction(db, () => {
    const inserted = db
      .prepare(
        `INSERT INTO operator_sessions
          (user_id, organization_id, token_hash, channel_ref, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(row.user_id, row.organization_id, tokenHash, channelRef, issuedAt, expiresAt) as {
      id: number;
    };
    return inserted.id;
  });
  const context = buildVerifiedContext({
    user_id: row.user_id,
    email: row.email,
    organization_id: row.organization_id,
    role: row.role,
    permissions_json: row.permissions_json,
    session_id: sessionId,
    channel_ref: channelRef,
    expires_at: expiresAt,
  });
  return { sessionToken, sessionId, channelRef, expiresAt, context };
}

export function verifyOperatorSession(
  sessionToken: string,
  options: { now?: Date } = {},
): VerifiedPrincipalContext | null {
  runMigrations();
  if (typeof sessionToken !== "string" || sessionToken.length === 0) return null;
  const db = getDb();
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const hash = hashSessionToken(sessionToken);
  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.channel_ref, s.expires_at, s.revoked_at,
              u.id AS user_id, u.email, u.disabled_at,
              m.organization_id, m.role, m.permissions_json, m.active, m.revoked_at AS membership_revoked_at
         FROM operator_sessions s
         JOIN operator_users u ON u.id = s.user_id
         JOIN organization_memberships m
           ON m.user_id = u.id AND m.organization_id = s.organization_id
        WHERE s.token_hash = ?`,
    )
    .get(hash) as
    | {
        session_id: number;
        channel_ref: string;
        expires_at: string;
        revoked_at: string | null;
        user_id: number;
        email: string;
        disabled_at: string | null;
        organization_id: number;
        role: string;
        permissions_json: string;
        active: number;
        membership_revoked_at: string | null;
      }
    | undefined;
  if (!row) return null;
  if (row.revoked_at !== null) return null;
  if (!RFC3339_UTC_MS.test(row.expires_at)) return null;
  if (Date.parse(row.expires_at) <= nowMs) return null;
  if (row.disabled_at !== null || row.active !== 1 || row.membership_revoked_at !== null) {
    return null;
  }
  return buildVerifiedContext(row);
}

export function revokeOperatorSession(
  sessionToken: string,
  options: { now?: Date } = {},
): boolean {
  runMigrations();
  const now = isoUtcMs(options.now ?? new Date());
  const result = getDb()
    .prepare(
      "UPDATE operator_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
    )
    .run(now, hashSessionToken(sessionToken));
  return result.changes > 0;
}

export function revokeOperatorSessionByChannel(
  channelRef: string,
  options: { now?: Date } = {},
): boolean {
  runMigrations();
  const now = isoUtcMs(options.now ?? new Date());
  const result = getDb()
    .prepare(
      "UPDATE operator_sessions SET revoked_at = ? WHERE channel_ref = ? AND revoked_at IS NULL",
    )
    .run(now, channelRef);
  return result.changes > 0;
}

export function listOperatorPrincipals(
  organizationId: number,
): Record<string, OperatorPrincipalDoc> {
  runMigrations();
  const rows = getDb()
    .prepare(
      `SELECT u.id AS user_id, u.disabled_at,
              m.role, m.permissions_json, m.active, m.revoked_at
         FROM organization_memberships m
         JOIN operator_users u ON u.id = m.user_id
        WHERE m.organization_id = ?
        ORDER BY u.id`,
    )
    .all(organizationId) as Array<{
    user_id: number;
    disabled_at: string | null;
    role: string;
    permissions_json: string;
    active: number;
    revoked_at: string | null;
  }>;
  const principals: Record<string, OperatorPrincipalDoc> = {};
  for (const row of rows) {
    principals[`op-${row.user_id}`] = {
      kind: "human",
      organizationId: String(organizationId),
      roles: [row.role],
      permissions: JSON.parse(row.permissions_json) as string[],
      revoked: row.disabled_at !== null || row.active !== 1 || row.revoked_at !== null,
    };
  }
  return principals;
}
