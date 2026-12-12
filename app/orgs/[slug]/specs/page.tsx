import { getOrganization } from "../../../../lib/orgs";
import { listSpecsByOrg } from "../../../../lib/specs";
import { previewFeedbackUrlFor, previewUrlFor, statusPillClass } from "./spec-links";

/**
 * Task 3.x customer progress page (`/orgs/[slug]/specs`): one org's specs
 * newest-first via `listSpecsByOrg` (slug-scoped — there is no cross-org
 * listing), each with a status chip and a link to its detail page. Also
 * links the live preview (`http://org-<slug>.localhost:4000`) and names
 * the in-preview feedback endpoint. Unknown slugs get a friendly note,
 * never a stack trace. Server component; no client JavaScript.
 */

export default async function OrgSpecsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const org = getOrganization(slug);
  if (!org) {
    return (
      <main className="vb-body">
        <h1>Progress</h1>
        <section className="vb-banner" data-testid="specs-unknown-org">
          <strong>Unknown organization.</strong> We couldn&apos;t find <code>{slug}</code>.{" "}
          <a href="/onboarding">Find your workspace</a> to get the right link.
        </section>
      </main>
    );
  }
  const specs = listSpecsByOrg(org.slug);
  const previewUrl = previewUrlFor(org.slug);
  return (
    <main className="vb-body">
      <h1>
        Progress <code style={{ fontSize: 16 }}>{org.slug}</code>
      </h1>
      <p className="vb-sub">
        For <strong>{org.name}</strong> · {specs.length} request{specs.length === 1 ? "" : "s"}.{" "}
        <a href={`/orgs/${org.slug}/request`}>New request</a> ·{" "}
        <a href={`/orgs/${org.slug}`}>Dashboard</a>
      </p>

      <section className="vb-card">
        <h2>Live preview</h2>
        <p style={{ margin: "0 0 8px", fontSize: 14 }}>
          <a href={previewUrl} data-testid="specs-preview-url">
            {previewUrl}
          </a>
        </p>
        <p style={{ margin: 0, fontSize: 13, color: "#5b6577" }}>
          Feedback left inside the preview posts to{" "}
          <code>POST {previewFeedbackUrlFor(org.slug)}</code> and lands in the
          operator&apos;s feedback inbox.
        </p>
      </section>

      <section className="vb-card">
        <h2>Requests ({specs.length})</h2>
        {specs.length === 0 ? (
          <div className="vb-empty">
            No requests yet — <a href={`/orgs/${org.slug}/request`}>send the first one</a>.
          </div>
        ) : (
          <table className="vb-table">
            <thead>
              <tr>
                <th>Spec</th>
                <th>Status</th>
                <th>By</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {specs.map((spec) => (
                <tr key={spec.id} data-testid={`spec-${spec.id}`}>
                  <td>
                    <a href={`/orgs/${org.slug}/specs/${spec.id}`}>
                      <strong>#{spec.id}</strong> {spec.title}
                    </a>
                  </td>
                  <td>
                    <span className={`vb-pill ${statusPillClass(spec.status)}`}>{spec.status}</span>
                  </td>
                  <td style={{ fontSize: 12, color: "#5b6577" }}>{spec.created_by || "—"}</td>
                  <td style={{ fontSize: 12, color: "#5b6577" }}>{spec.updated_at}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
