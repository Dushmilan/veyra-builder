import { getOrganization } from "../../../../lib/orgs";
import RequestForm from "./form";

/**
 * Task 3.x customer request page (`/orgs/[slug]/request`): the form that
 * creates a `change_spec` via the existing POST /api/specs transport.
 * Server component shell (slug-scoped org check with a friendly
 * unknown-org note) around the client form island, which needs
 * interactivity for field state and the POST-then-success flow.
 */

export default async function OrgRequestPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const org = getOrganization(slug);
  if (!org) {
    return (
      <main className="vb-body">
        <h1>Request a change</h1>
        <section className="vb-banner" data-testid="request-unknown-org">
          <strong>Unknown organization.</strong> We couldn&apos;t find{" "}
          <code>{slug}</code>. <a href="/onboarding">Find your workspace</a> to
          get the right link.
        </section>
      </main>
    );
  }
  return (
    <main className="vb-body">
      <h1>
        Request a change <code style={{ fontSize: 16 }}>{org.slug}</code>
      </h1>
      <p className="vb-sub">
        For <strong>{org.name}</strong>. Describe what you want — it lands as a
        draft spec the operator reviews. <a href={`/orgs/${org.slug}/specs`}>Track progress</a> ·{" "}
        <a href={`/orgs/${org.slug}`}>Dashboard</a>
      </p>
      <RequestForm slug={org.slug} />
    </main>
  );
}
