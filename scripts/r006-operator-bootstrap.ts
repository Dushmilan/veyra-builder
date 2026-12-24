import {
  AUTHORIZER_ROLE,
  authenticateOperator,
  registerOperatorUser,
  revokeOperatorSession,
  verifyOperatorSession,
} from "../lib/operator-auth";
import { requireOrganizationId } from "../lib/r006-operations";

/**
 * R-006 operational bootstrap CLI for Builder-local operator credentials and
 * sessions. Passwords are read from BUILDER_OPERATOR_PASSWORD (never argv) so
 * they do not land in shell history. Session tokens printed by `login` are
 * secrets and should be stored in BUILDER_OPERATOR_SESSION_TOKEN only.
 *
 * Usage:
 *   BUILDER_ORG_ID=1 BUILDER_OPERATOR_EMAIL=owner@example.com \
 *   BUILDER_OPERATOR_PASSWORD='...' npx tsx scripts/r006-operator-bootstrap.ts register-owner
 *
 *   BUILDER_ORG_ID=1 BUILDER_OPERATOR_EMAIL=owner@example.com \
 *   BUILDER_OPERATOR_PASSWORD='...' npx tsx scripts/r006-operator-bootstrap.ts login
 *
 *   BUILDER_OPERATOR_SESSION_TOKEN='...' npx tsx scripts/r006-operator-bootstrap.ts verify-session
 *   BUILDER_OPERATOR_SESSION_TOKEN='...' npx tsx scripts/r006-operator-bootstrap.ts revoke-session
 */
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function organizationIdFromEnv(): number {
  return requireOrganizationId(process.env.BUILDER_ORG_ID);
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "";
  if (command === "register-owner") {
    const organizationId = organizationIdFromEnv();
    const email = requiredEnv("BUILDER_OPERATOR_EMAIL");
    const password = requiredEnv("BUILDER_OPERATOR_PASSWORD");
    const result = await registerOperatorUser({
      organizationId,
      email,
      password,
      role: AUTHORIZER_ROLE,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "login") {
    const organizationId = organizationIdFromEnv();
    const email = requiredEnv("BUILDER_OPERATOR_EMAIL");
    const password = requiredEnv("BUILDER_OPERATOR_PASSWORD");
    const session = await authenticateOperator({ organizationId, email, password });
    if (!session) {
      throw new Error("invalid operator credentials or inactive membership");
    }
    console.log(
      JSON.stringify(
        {
          organizationId,
          email: session.context.email,
          role: session.context.role,
          principalId: session.context.principalId,
          sessionToken: session.sessionToken,
          sessionId: session.sessionId,
          channelRef: session.channelRef,
          expiresAt: session.expiresAt,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (command === "verify-session") {
    const token = requiredEnv("BUILDER_OPERATOR_SESSION_TOKEN");
    const context = verifyOperatorSession(token);
    if (!context) {
      throw new Error("session is missing, expired, revoked, or inactive");
    }
    console.log(
      JSON.stringify(
        {
          organizationId: context.organizationId,
          email: context.email,
          role: context.role,
          principalId: context.principalId,
          permissions: context.permissions,
          sessionId: context.sessionId,
          channelRef: context.channelRef,
          expiresAt: context.expiresAt,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (command === "revoke-session") {
    const token = requiredEnv("BUILDER_OPERATOR_SESSION_TOKEN");
    const revoked = revokeOperatorSession(token);
    if (!revoked) {
      throw new Error("session not found or already revoked");
    }
    console.log(JSON.stringify({ revoked: true }, null, 2));
    return;
  }
  throw new Error(
    "usage: r006-operator-bootstrap.ts register-owner|login|verify-session|revoke-session",
  );
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
