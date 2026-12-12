import { redirect } from "next/navigation";
import { resolveOnboardingSlug } from "./lookup";

/**
 * Task 3.x customer onboarding: org slug entry. A known slug routes to
 * that org's dashboard (`/orgs/[slug]`); an unknown slug re-renders this
 * page with a friendly error, never a stack trace. Server component only —
 * the lookup is a server action, no client JavaScript.
 */

async function lookupAction(formData: FormData): Promise<void> {
  "use server";
  const raw = String(formData.get("slug") ?? "");
  const result = resolveOnboardingSlug(raw);
  if (!result.ok) {
    redirect(`/onboarding?error=${encodeURIComponent(result.message)}&slug=${encodeURIComponent(raw.trim())}`);
  }
  redirect(result.href);
}

export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; slug?: string }>;
}) {
  const { error, slug } = await searchParams;
  return (
    <main className="vb-body">
      <h1>Find your workspace</h1>
      <p className="vb-sub">
        Enter the organization slug from your Veyra invite to open your workspace.
      </p>

      {error ? (
        <section
          className="vb-banner"
          data-testid="onboarding-error"
          style={{ borderColor: "#b91c1c", background: "#fee2e2" }}
        >
          <strong>Unknown organization.</strong> {error}
        </section>
      ) : null}

      <section className="vb-card">
        <h2>Organization slug</h2>
        <form action={lookupAction}>
          <div style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 14 }}>
              Slug
              <input
                name="slug"
                required
                placeholder="acme"
                defaultValue={slug ?? ""}
                data-testid="onboarding-slug"
                style={{ padding: "6px 10px", borderRadius: 6, border: "1px solid #cbd2de", fontSize: 14 }}
              />
            </label>
            <button className="vb-btn" type="submit" data-testid="onboarding-submit">
              Continue
            </button>
          </div>
        </form>
      </section>

      <p className="vb-sub">
        Are you the operator? <a href="/orgs">Browse all organizations</a>.
      </p>
    </main>
  );
}
