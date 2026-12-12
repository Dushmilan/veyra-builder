import { revalidatePath } from "next/cache";
import { getOrganization } from "../../../../../lib/orgs";
import { assertRoleForTransition } from "../../../../../lib/roles";
import { getSpec, readSpecPayload, updateSpecStatus } from "../../../../../lib/specs";
import {
  allowedNextStatuses,
  previewFeedbackUrlFor,
  previewUrlFor,
  statusPillClass,
} from "../spec-links";

/**
 * Task 3.x customer spec detail (`/orgs/[slug]/specs/[id]`): one spec with
 * its status chip, status history (created/updated timestamps plus the
 * legal next transitions from the machine), the live preview link, and the
 * in-preview feedback endpoint.
 *
 * Slug scoping: the spec id alone is NOT trusted — the row's
 * `organization_id` must belong to the URL slug, otherwise this renders a
 * friendly "not in this organization" note. (The id-only PATCH lib helpers
 * mirror the feedback precedent per the 4.1 review; the customer UI adds
 * the org check on top.) A draft spec offers a customer "Submit for review"
 * action, stamped `customer` server-side — the API 403s anything beyond
 * `draft -> submitted` for that role.
 */

async function submitAction(slug: string, id: number, _formData?: FormData): Promise<void> {
  "use server";
  const org = getOrganization(slug);
  const current = getSpec(id);
  if (!org || !current || current.organization_id !== org.id) return;
  assertRoleForTransition(current.status, "submitted", "customer");
  updateSpecStatus(id, "submitted");
  revalidatePath(`/orgs/${slug}/specs/${id}`);
}

export default async function OrgSpecDetailPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;
  const org = getOrganization(slug);
  const numericId = Number(id);
  const spec =
    org && Number.isInteger(numericId)
      ? getSpec(numericId)
      : null;
  if (!org || !spec || spec.organization_id !== org.id) {
    return (
      <main className="vb-body">
        <h1>Request detail</h1>
        <section className="vb-banner" data-testid="spec-unknown">
          <strong>Not found in this organization.</strong> There is no request{" "}
          <code>#{id}</code> for <code>{slug}</code>.{" "}
          <a href={`/orgs/${slug}/specs`}>Back to progress</a> ·{" "}
          <a href="/onboarding">Find your workspace</a>
        </section>
      </main>
    );
  }

  const payload = readSpecPayload(spec);
  const nexts = allowedNextStatuses(spec.status);
  const previewUrl = previewUrlFor(org.slug);
  const runSubmit = async (formData: FormData) => {
    "use server";
    await submitAction(slug, spec.id, formData);
  };

  return (
    <main className="vb-body">
      <h1>
        #{spec.id} {spec.title}
      </h1>
      <p className="vb-sub">
        For <strong>{org.name}</strong> (<code>{org.slug}</code>) ·{" "}
        <a href={`/orgs/${org.slug}/specs`}>Back to progress</a>
      </p>

      <section className="vb-card">
        <h2>
          Status <span className={`vb-pill ${statusPillClass(spec.status)}`}>{spec.status}</span>
        </h2>
        <dl style={{ fontSize: 14, display: "grid", gap: 4, margin: 0 }}>
          <div>
            <dt style={{ display: "inline", color: "#5b6577" }}>Requested by: </dt>
            <dd style={{ display: "inline", margin: 0 }}>{spec.created_by || "—"}</dd>
          </div>
          <div>
            <dt style={{ display: "inline", color: "#5b6577" }}>Created: </dt>
            <dd style={{ display: "inline", margin: 0 }}>{spec.created_at}</dd>
          </div>
          <div>
            <dt style={{ display: "inline", color: "#5b6577" }}>Last status change: </dt>
            <dd style={{ display: "inline", margin: 0 }}>{spec.updated_at}</dd>
          </div>
          <div>
            <dt style={{ display: "inline", color: "#5b6577" }}>What can happen next: </dt>
            <dd style={{ display: "inline", margin: 0 }}>
              {nexts.length === 0 ? "terminal — nothing further" : nexts.join(", ")}
            </dd>
          </div>
        </dl>
        {spec.status === "draft" ? (
          <form action={runSubmit} style={{ marginTop: 12 }}>
            <button className="vb-btn" type="submit" data-testid="spec-submit">
              Submit for review
            </button>
          </form>
        ) : null}
      </section>

      <section className="vb-card">
        <h2>Detail</h2>
        {payload?.goals?.length ? (
          <>
            <h3 style={{ fontSize: 14, margin: "0 0 4px" }}>Goals</h3>
            <ul style={{ fontSize: 14, margin: "0 0 12px" }}>
              {payload.goals.map((g, i) => (
                <li key={i}>{g}</li>
              ))}
            </ul>
          </>
        ) : null}
        {payload?.acceptanceCriteria?.length ? (
          <>
            <h3 style={{ fontSize: 14, margin: "0 0 4px" }}>Acceptance criteria</h3>
            <ul style={{ fontSize: 14, margin: "0 0 12px" }}>
              {payload.acceptanceCriteria.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ul>
          </>
        ) : null}
        {payload?.fileHints?.length ? (
          <>
            <h3 style={{ fontSize: 14, margin: "0 0 4px" }}>Areas</h3>
            <ul style={{ fontSize: 14, margin: 0 }}>
              {payload.fileHints.map((f, i) => (
                <li key={i}>
                  <code>{f}</code>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="vb-sub" style={{ margin: 0 }}>
            No structured detail recorded.
          </p>
        )}
      </section>

      <section className="vb-card">
        <h2>Live preview</h2>
        <p style={{ margin: "0 0 8px", fontSize: 14 }}>
          <a href={previewUrl} data-testid="spec-preview-url">
            {previewUrl}
          </a>
        </p>
        <p style={{ margin: 0, fontSize: 13, color: "#5b6577" }}>
          Feedback left inside the preview posts to{" "}
          <code>POST {previewFeedbackUrlFor(org.slug)}</code>.
        </p>
      </section>
    </main>
  );
}
