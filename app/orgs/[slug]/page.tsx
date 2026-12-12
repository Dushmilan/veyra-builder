import { notFound } from "next/navigation";
import { getOrganization } from "../../../lib/orgs";
import { ledgerTotal } from "../../../lib/tokens";
import { appUrlFor } from "../../../lib/provision";
import { listVersions } from "../../../worker/iterations";
import { listFeedback } from "../../../lib/feedback";
import { isBudgetExhausted } from "../../../worker/release";
import { getGenerationStatus } from "../../../worker/generate";
import { loadApprovalDisplays } from "../../releases/page";
import {
  generateAction,
  iterateAction,
  approveAction,
  releaseAction,
  rollbackAction,
  resetPreviewAction,
} from "../actions";

/**
 * Task 3: per-org dashboard shell.
 * Session/budget state, preview URL, versions, pending feedback, approvals,
 * and action buttons wired with `formAction` to the `./actions` exports
 * Task 4 will implement.
 */

function shortHash(value: string | null, len = 12): string {
  if (!value) return "—";
  return value.length > len ? value.slice(0, len) : value;
}

export default async function OrgDashboardPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const org = getOrganization(slug);
  if (!org) notFound();

  const session = org.session;
  const spent = session ? ledgerTotal(session.id) : 0;
  const budget = session?.token_budget ?? 0;
  const pct = budget > 0 ? Math.min(100, Math.round((spent / budget) * 100)) : 0;
  const exhausted = isBudgetExhausted(slug);
  const previewUrl = appUrlFor(slug);
  const generation = getGenerationStatus(slug);
  const versions = listVersions(slug);
  const active = versions.find((v) => v.isActive) ?? null;
  const pendingCount = listFeedback({ slug, status: "pending" }).length;
  const approvals = await loadApprovalDisplays(slug);

  // Plain server-action forms discard return values (no useActionState):
  // these inline wrappers run the Task 4 actions for their effects. Each
  // carries its own "use server" so Next serializes it as a server
  // reference; only plain data (slug, version id) is captured.
  const runGenerate = async (formData: FormData) => {
    "use server";
    await generateAction(slug, formData);
  };
  const runIterate = async (formData: FormData) => {
    "use server";
    await iterateAction(slug, formData);
  };
  const runRollback = async (formData: FormData) => {
    "use server";
    await rollbackAction(slug, formData);
  };
  const runResetPreview = async (formData: FormData) => {
    "use server";
    await resetPreviewAction(slug, formData);
  };

  return (
    <main className="vb-body">
      <h1>
        {org.name} <code style={{ fontSize: 16 }}>{org.slug}</code>
      </h1>
      <p className="vb-sub">
        {org.project
          ? `${org.project.profile.businessType}${org.project.profile.tagline ? ` · ${org.project.profile.tagline}` : ""}`
          : "No project profile yet."}{" "}
        <a href={`/feedback?slug=${slug}`}>Feedback inbox</a> ·{" "}
        <a href={`/versions?slug=${slug}`}>Versions</a> ·{" "}
        <a href={`/releases?slug=${slug}`}>Releases</a> ·{" "}
        <a href={`/orgs/${slug}/request`}>Request a change</a> ·{" "}
        <a href={`/orgs/${slug}/specs`}>Progress</a>
      </p>

      {exhausted ? (
        <section className="vb-banner" data-testid="budget-banner">
          <strong>Token budget exhausted.</strong> Generation, iteration, approve,
          and release starts are paused. The preview keeps serving.
        </section>
      ) : null}

      <section className="vb-card">
        <h2>Session &amp; budget</h2>
        {session ? (
          <>
            <p style={{ margin: "0 0 8px", fontSize: 14 }}>
              Session <strong>#{session.id}</strong> · status{" "}
              <span className="vb-pill good">{session.status}</span> · spent{" "}
              <strong>{spent.toLocaleString()}</strong> / {budget.toLocaleString()} tokens
              ({pct}%)
            </p>
            <div
              role="progressbar"
              aria-valuenow={pct}
              aria-valuemin={0}
              aria-valuemax={100}
              data-testid="budget-bar"
              style={{ background: "#eef1f6", borderRadius: 6, height: 10, overflow: "hidden" }}
            >
              <div
                style={{
                  width: `${pct}%`,
                  height: "100%",
                  background: exhausted ? "#b91c1c" : "#2563eb",
                }}
              />
            </div>
          </>
        ) : (
          <div className="vb-empty">No open session for this org.</div>
        )}
      </section>

      <section className="vb-card">
        <h2>Preview</h2>
        <p style={{ margin: "0 0 8px", fontSize: 14 }}>
          <a href={previewUrl} data-testid="preview-url">
            {previewUrl}
          </a>{" "}
          · generation status:{" "}
          <span className="vb-pill good" data-testid="generation-status">
            {generation.status}
          </span>
          {active ? (
            <>
              {" "}· active version <strong>#{active.id}</strong>
            </>
          ) : (
            <> · no active version yet</>
          )}
        </p>
        {generation.error ? (
          <p style={{ fontSize: 13, color: "#b91c1c" }}>{generation.error}</p>
        ) : null}
      </section>

      <section className="vb-card">
        <h2>Actions</h2>
        <div className="vb-btn-row">
          <form action={runGenerate}>
            <button
              className="vb-btn"
              type="submit"
              disabled={exhausted}
              title={exhausted ? "Paused: token budget exhausted" : "Generate the initial preview version"}
              data-testid="generate-button"
            >
              Generate
            </button>
          </form>
          <form action={runIterate}>
            <button
              className="vb-btn"
              type="submit"
              disabled={exhausted}
              title={exhausted ? "Paused: token budget exhausted" : "Start an iteration over pending feedback"}
              data-testid="iterate-button"
            >
              Start iteration
            </button>
          </form>
          <form action={runRollback}>
            <button
              className="vb-btn"
              type="submit"
              title="Restore the pre-flip snapshot and restart the prior release"
              data-testid="rollback-button"
            >
              Rollback
            </button>
          </form>
          <form action={runResetPreview}>
            <input type="hidden" name="confirm" value="true" />
            <button
              className="vb-btn"
              type="submit"
              title="Reset preview data (requires confirm=true)"
              data-testid="reset-preview-button"
            >
              Reset preview data
            </button>
          </form>
        </div>
      </section>

      <section className="vb-card">
        <h2>
          Versions ({versions.length}) · {pendingCount} pending feedback
        </h2>
        {versions.length === 0 ? (
          <div className="vb-empty">
            No versions yet — press Generate to build v1 from the business profile.
          </div>
        ) : (
          <table className="vb-table">
            <thead>
              <tr>
                <th>Version</th>
                <th>SHA</th>
                <th>Digest</th>
                <th>Feedback</th>
                <th>Validation</th>
                <th>Created</th>
                <th>Approve / Release</th>
              </tr>
            </thead>
            <tbody>
              {versions.map((entry) => {
                const runApprove = async (formData: FormData) => {
                  "use server";
                  await approveAction(slug, entry.id, formData);
                };
                const runRelease = async (formData: FormData) => {
                  "use server";
                  await releaseAction(slug, entry.id, formData);
                };
                return (
                  <tr key={entry.id} data-testid={`version-${entry.id}`}>
                    <td>
                      <strong>#{entry.id}</strong>{" "}
                      {entry.isActive ? (
                        <span className="vb-pill good">active</span>
                      ) : null}
                    </td>
                    <td title={entry.commitSha}>
                      <code>{shortHash(entry.commitSha)}</code>
                    </td>
                    <td title={entry.artifactDigest ?? ""}>
                      <code>{shortHash(entry.artifactDigest)}</code>
                    </td>
                    <td>
                      {entry.feedbackIds.length > 0
                        ? entry.feedbackIds.map((id) => `#${id}`).join(", ")
                        : "—"}
                    </td>
                    <td>
                      {entry.validationOk === null ? (
                        "unknown"
                      ) : entry.validationOk ? (
                        <span style={{ color: "#15803d" }}>pass</span>
                      ) : (
                        <span style={{ color: "#b91c1c" }}>fail</span>
                      )}
                    </td>
                    <td style={{ fontSize: 12, color: "#5b6577" }}>{entry.createdAt}</td>
                    <td>
                      <div className="vb-btn-row">
                        <form action={runApprove}>
                          <button
                            className="vb-btn"
                            type="submit"
                            disabled={exhausted}
                            title={exhausted ? "Paused: token budget exhausted" : `Approve version #${entry.id}`}
                            data-testid={`approve-version-${entry.id}`}
                          >
                            Approve
                          </button>
                        </form>
                        <form action={runRelease}>
                          <button
                            className="vb-btn"
                            type="submit"
                            disabled={exhausted}
                            title={exhausted ? "Paused: token budget exhausted" : `Release version #${entry.id}`}
                            data-testid={`release-version-${entry.id}`}
                          >
                            Release
                          </button>
                        </form>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="vb-card">
        <h2>Approvals ({approvals.length})</h2>
        {approvals.length === 0 ? (
          <div className="vb-empty">No approvals yet.</div>
        ) : (
          <table className="vb-table">
            <thead>
              <tr>
                <th>Approval</th>
                <th>Frozen SHA</th>
                <th>Digest</th>
                <th>Validity</th>
              </tr>
            </thead>
            <tbody>
              {approvals.map((a) => (
                <tr key={a.id} data-testid={`approval-${a.id}`}>
                  <td>
                    <strong>#{a.id}</strong> · version #{a.version_id}
                  </td>
                  <td title={a.frozen_commit_sha ?? ""}>
                    <code>{shortHash(a.frozen_commit_sha)}</code>
                  </td>
                  <td title={a.frozen_artifact_digest ?? ""}>
                    <code>{shortHash(a.frozen_artifact_digest)}</code>
                  </td>
                  <td>
                    {a.liveValid ? (
                      <span style={{ color: "#15803d" }}>valid</span>
                    ) : (
                      <span style={{ color: "#b91c1c" }} title={a.liveReason ?? ""}>
                        invalid — branch moved after approval
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
