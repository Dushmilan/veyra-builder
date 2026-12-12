import type { SpecStatus } from "./specs";

/**
 * Task 3.x customer-UI role model: minimal owner-vs-customer distinction.
 *
 * - `owner`: the single operator behind the Builder console (the existing
 *   `/orgs` dashboard, approve/release/reset actions, and the
 *   approve/reject/supersede spec transitions). Server-side code acts as
 *   owner under the same localhost trust boundary as the feedback route:
 *   loopback reachability IS the authorization check.
 * - `customer`: the per-org requester using the onboarding / request /
 *   progress pages (`/onboarding`, `/orgs/[slug]/request`,
 *   `/orgs/[slug]/specs`). A customer may create specs for their org and
 *   submit their own drafts for review (`draft -> submitted`); every other
 *   transition requires the owner.
 *
 * There are no sessions, cookies, billing, teams, or invitations — those
 * are explicit non-goals. The role is a self-declared claim carried as the
 * `role` JSON field or the `x-veyra-role` header on the specs transport;
 * server-rendered customer pages stamp `customer` server-side and never
 * accept it from the client. Unknown/missing values fail closed to
 * `customer` (least privilege). If this server ever binds beyond loopback,
 * authenticate first (same rule as the feedback and specs routes).
 */

export type CustomerRole = "owner" | "customer";

/** Parse a self-declared role claim; anything but "owner" is a customer. */
export function parseRole(value: unknown): CustomerRole {
  return value === "owner" ? "owner" : "customer";
}

/**
 * Read the role claim for a specs-transport request: explicit JSON `role`
 * field wins, then the `x-veyra-role` header, defaulting to customer.
 */
export function roleFromRequest(req: Request, bodyRole?: unknown): CustomerRole {
  if (bodyRole !== undefined) return parseRole(bodyRole);
  return parseRole(req.headers.get("x-veyra-role"));
}

/**
 * True when `from -> to` is an owner-only move. The single customer
 * transition is `draft -> submitted` (submit for review); approvals,
 * rejections, supersedes, and rework (`rejected -> draft`) stay with the
 * operator. (Whether the move is *legal* is still `canTransitionSpec`'s
 * job in lib/specs.ts — this only decides *who* may attempt it.)
 */
export function requiresOwner(from: SpecStatus, to: SpecStatus): boolean {
  return !(from === "draft" && to === "submitted");
}

/**
 * Throw when `role` may not attempt `from -> to`. Illegal *moves* are not
 * checked here — call `updateSpecStatus` afterwards so the transition
 * table stays the single enforcement point for legality.
 */
export function assertRoleForTransition(from: SpecStatus, to: SpecStatus, role: CustomerRole): void {
  if (requiresOwner(from, to) && role !== "owner") {
    throw new Error(`role ${role} cannot transition spec ${from} -> ${to}: owner required`);
  }
}
