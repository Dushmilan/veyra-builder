import { notFound } from "next/navigation";
import { getOrganization } from "../../../lib/orgs";
import { ledgerTotal } from "../../../lib/tokens";
import { appUrlFor } from "../../../lib/provision";
import { listVersions } from "../../../worker/iterations";
import { listFeedback } from "../../../lib/feedback";
import { isBudgetExhausted } from "../../../worker/release";
import { getGenerationStatus } from "../../../worker/generate";
import { iterationOperatorDetailFor } from "../../../lib/loop-status";
import { PipelineProgressLive } from "./pipeline-progress-live";
import { loadApprovalDisplays } from "../../releases/page";
import {
  generateAction,
  iterateAction,
  approveAction,
  releaseAction,
  rollbackAction,
  resetPreviewAction,
  resumeIterationAction,
  overrideEscalationAction,
  retryEscalationAction,
  cancelIterationAction,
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
  const pipeline = iterationOperatorDetailFor(org.id);

  // Plain server-action forms discard return values (no useActionState):
  // these inline wrappers run the Task 4 actions for their effects. Each
  // carries its own "use server" so Next serializes it as a server
  // reference; only plain data (slug, version id) is captured. The
  // operator wrappers (resume/retry/override) additionally throw on
  // `{ error }` so synchronous pre-check rejections reach the operator
  // instead of being silently discarded like the fire-and-forget
  // generate/iterate results (whose outcomes land on DB rows).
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
  const runResume = async (formData: FormData) => {
    "use server";
    const result = await resumeIterationAction(slug, formData);
    if ("error" in result) throw new Error(String(result.error));
  };
  const runRetry = async (formData: FormData) => {
    "use server";
    const result = await retryEscalationAction(slug, formData);
    if ("error" in result) throw new Error(String(result.error));
  };
  const runOverride = async (formData: FormData) => {
    "use server";
    const reason = formData.get("reason");
    const result = await overrideEscalationAction(
      slug,
      typeof reason === "string" ? reason : "",
      formData
    );
    if ("error" in result) throw new Error(String(result.error));
  };
  const runCancel = async (formData: FormData) => {
    "use server";
    const result = await cancelIterationAction(slug, formData);
    if ("error" in result) throw new Error(String(result.error));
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
        <a href={`/orgs/${slug}/setup`}>App setup</a> ·{" "}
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

      <section className="vb-card" data-testid="pipeline-card">
        <h2>Pipeline</h2>
        {!pipeline ? (
          <div className="vb-empty">
            No pipeline iteration yet — press Generate or Start iteration.
          </div>
        ) : (
          <>
            <p style={{ margin: "0 0 8px", fontSize: 14 }}>
              Iteration <strong>#{pipeline.id}</strong>{" "}
              <span
                className={
                  pipeline.status === "completed"
                    ? "vb-pill good"
                    : pipeline.escalated || pipeline.paused
                      ? "vb-pill bad"
                      : "vb-pill"
                }
                data-testid="iteration-status"
              >
                {pipeline.status}
              </span>{" "}
              <span className="vb-pill" data-testid="phase-attempt-chip">
                phase {pipeline.phase ?? "—"} · attempt {pipeline.attempt}
              </span>
            </p>
            <PipelineProgressLive
              slug={slug}
              initialProgress={pipeline.progress}
              initialIterationId={pipeline.id}
              initialStatus={pipeline.status}
              initialStage={pipeline.phase}
              initialAttempt={pipeline.attempt}
            />
            {pipeline.error ? (
              <p style={{ fontSize: 13, color: "#b91c1c" }} data-testid="iteration-error">
                {pipeline.error}
              </p>
            ) : null}
            {pipeline.stages.length === 0 ? (
              <div className="vb-empty">No stages recorded for this attempt.</div>
            ) : (
              <table className="vb-table" data-testid="stage-list">
                <thead>
                  <tr>
                    <th>Stage</th>
                    <th>Status</th>
                    <th>Error</th>
                  </tr>
                </thead>
                <tbody>
                  {pipeline.stages.map((stage) => (
                    <tr key={stage.stage} data-testid={`stage-${stage.stage}`}>
                      <td>{stage.stage}</td>
                      <td>
                        {stage.displayStatus === "corrected" ? (
                          <span style={{ color: "#b45309" }}>corrected</span>
                        ) : stage.status === "passed" ? (
                          <span style={{ color: "#15803d" }}>passed</span>
                        ) : stage.status === "failed" ? (
                          <span style={{ color: "#b91c1c" }}>failed</span>
                        ) : (
                          stage.status
                        )}
                      </td>
                      <td style={{ fontSize: 12 }}>
                        {stage.error ?? "—"}
                        {stage.snapshot ? (
                          <div data-testid={`stage-${stage.stage}-snapshot`} style={{ marginTop: 4 }}>
                            Uncommitted edits preserved at{" "}
                            <code>{stage.snapshot.ref}</code> (
                            <code>{stage.snapshot.commitSha.slice(0, 12)}</code>)
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {pipeline.defectError ? (
              <p style={{ fontSize: 13, color: "#b91c1c" }} data-testid="defect-error">
                Review report unavailable: {pipeline.defectError}
              </p>
            ) : pipeline.defects.length > 0 ? (
              <div data-testid="defect-list" style={{ marginTop: 12 }}>
                <p style={{ margin: "0 0 6px", fontSize: 14 }}>
                  <strong>Review defects</strong> — {pipeline.blocking.length} blocking
                  (critical/high), {pipeline.nonBlocking.length} medium/low noted
                </p>
                <table className="vb-table">
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>Severity</th>
                      <th>Component</th>
                      <th>Description</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pipeline.defects.map((defect) => {
                      const blocking = defect.severity === "critical" || defect.severity === "high";
                      return (
                        <tr
                          key={defect.id}
                          data-testid={`defect-${defect.id}`}
                          style={blocking ? { color: "#b91c1c" } : undefined}
                        >
                          <td>
                            <strong>{defect.id}</strong>
                          </td>
                          <td>
                            {blocking ? (
                              <span className="vb-pill bad">{defect.severity}</span>
                            ) : (
                              defect.severity
                            )}
                          </td>
                          <td>{defect.component}</td>
                          <td style={{ fontSize: 13 }}>{defect.description}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : null}
            {pipeline.status === "running" ? (
              <div style={{ marginTop: 12 }}>
                <div className="vb-btn-row">
                  <form action={runCancel}>
                    <button
                      className="vb-btn"
                      type="submit"
                      title="Cancel the running iteration, free the single-flight slot, and discard any staged candidate"
                      data-testid="cancel-button"
                    >
                      Cancel iteration
                    </button>
                  </form>
                </div>
                <p className="vb-sub" style={{ marginTop: 8 }}>
                  Cancel stops the running iteration immediately and discards any staged candidate.
                  The active preview keeps serving.
                </p>
              </div>
            ) : null}
            {pipeline.paused ? (
              <div style={{ marginTop: 12 }}>
                <div className="vb-btn-row">
                  <form action={runResume}>
                    <button
                      className="vb-btn"
                      type="submit"
                      disabled={exhausted}
                      title={exhausted ? "Paused: token budget exhausted" : "Resume the paused iteration from its failed stage"}
                      data-testid="resume-button"
                    >
                      Resume
                    </button>
                  </form>
                  <form action={runCancel}>
                    <button
                      className="vb-btn"
                      type="submit"
                      title="Cancel the paused iteration and discard any staged candidate"
                      data-testid="cancel-button"
                    >
                      Cancel iteration
                    </button>
                  </form>
                </div>
                <p className="vb-sub" style={{ marginTop: 8 }}>
                  Resume is explicit — only the failed stage reruns, and nothing runs until you click.
                  Cancel ends the iteration and discards any staged candidate.
                </p>
              </div>
            ) : null}
            {pipeline.escalated ? (
              <div style={{ marginTop: 12 }}>
                <p style={{ margin: "0 0 8px", fontSize: 14 }} data-testid="escalation-summary">
                  Escalated after attempt {pipeline.attempt}
                  {pipeline.error ? `: ${pipeline.error}` : ""}. Retry reopens the linked feedback
                  and runs a fresh cycle; override promotes past blocking <em>visual</em> defects
                  only, with your reason recorded.
                </p>
                <div className="vb-btn-row">
                  <form action={runRetry}>
                    <button
                      className="vb-btn"
                      type="submit"
                      disabled={exhausted}
                      title={exhausted ? "Paused: token budget exhausted" : "Retry the escalated iteration as a fresh cycle"}
                      data-testid="retry-button"
                    >
                      Retry
                    </button>
                  </form>
                  <form action={runOverride} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <input
                      name="reason"
                      required
                      minLength={10}
                      placeholder="Override reason (≥10 chars, recorded)"
                      data-testid="override-reason"
                      style={{
                        padding: "6px 10px",
                        borderRadius: 6,
                        border: "1px solid #cbd2de",
                        fontSize: 14,
                        minWidth: 280,
                      }}
                    />
                    <button
                      className="vb-btn"
                      type="submit"
                      disabled={!pipeline.overrideEligible}
                      title={
                        pipeline.overrideEligible
                          ? "Promote past the blocking visual defects with the recorded reason"
                          : "Override is only available when the escalation is visual-only (blocking review defects, no gate failures)"
                      }
                      data-testid="override-button"
                    >
                      Override
                    </button>
                  </form>
                </div>
                {!pipeline.overrideEligible ? (
                  <p style={{ fontSize: 13 }}>
                    Override unavailable: gate failures cannot be overridden — use Retry.
                  </p>
                ) : null}
              </div>
            ) : null}
          </>
        )}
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
