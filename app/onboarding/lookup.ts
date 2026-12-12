import { getOrganization } from "../../lib/orgs";

/**
 * Task 3.x customer onboarding: resolve a typed slug to an org dashboard
 * link. Pure apart from the `getOrganization` read; the page renders the
 * `message` verbatim so unknown slugs are always a friendly note, never a
 * stack trace.
 */

export type OnboardingLookup = { ok: true; href: string } | { ok: false; message: string };

export function resolveOnboardingSlug(raw: string): OnboardingLookup {
  const slug = raw.trim();
  if (!slug) {
    return { ok: false, message: "Enter your organization slug to continue — for example acme." };
  }
  const org = getOrganization(slug);
  if (!org) {
    return {
      ok: false,
      message: `We couldn't find an organization called ${JSON.stringify(slug)}. Check the spelling or ask your Veyra contact for access.`,
    };
  }
  return { ok: true, href: `/orgs/${org.slug}` };
}
