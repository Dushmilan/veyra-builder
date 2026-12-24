import {
  getLatestBriefRevision,
  listBriefRevisions,
} from "../../../../lib/customization-brief";
import { getOrganization } from "../../../../lib/orgs";
import { getBlockingSpecDecisions } from "../../../../lib/spec-provenance-store";
import SetupClient from "./setup-client";

export default async function OrgSetupPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const org = getOrganization(slug);
  if (!org) {
    return (
      <main className="vb-body">
        <h1>App setup</h1>
        <section className="vb-banner" data-testid="setup-unknown-org">
          <strong>Unknown organization.</strong> We couldn&apos;t find{" "}
          <code>{slug}</code>. <a href="/orgs">Back to organizations</a>
        </section>
      </main>
    );
  }
  const latest = getLatestBriefRevision(org.id);
  const revisions = listBriefRevisions(org.id);
  const initialBlocking = latest ? getBlockingSpecDecisions(latest.id) : [];
  const initialDescription =
    latest?.businessDescription || org.project?.businessDescription || "";
  const profile = {
    businessName: org.project?.profile.businessName ?? org.name,
    businessType: org.project?.profile.businessType ?? "services",
    tagline: org.project?.profile.tagline ?? "",
  };

  return (
    <main className="vb-body">
      <h1>
        App setup <code style={{ fontSize: 16 }}>{org.slug}</code>
      </h1>
      <p className="vb-sub">
        For <strong>{org.name}</strong>. Describe the business to discover a custom
        app blueprint, configure the generated setup form, then run Generate from the
        dashboard. <a href={`/orgs/${org.slug}`}>Dashboard</a>
      </p>
      <SetupClient
        slug={org.slug}
        businessName={org.name}
        profile={profile}
        initialDescription={initialDescription}
        initialVisualDirection={latest?.visualDirection ?? ""}
        initialRevision={latest}
        initialBlocking={initialBlocking}
        revisionCount={revisions.length}
      />
    </main>
  );
}
