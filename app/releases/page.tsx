import { getDb, runMigrations } from "../../lib/db";
import { approvalStatus, isBudgetExhausted, prodDbNameFor, type ReleaseDeps } from "../../worker/release";

/**
 * Task 10 releases UI: customer approvals (frozen SHA + live validity),
 * production releases (active version, prod DB, pre-flip snapshot), and the
 * budget banner.
 *
 * Budget-exhausted state pauses the Approve / Release / Iterate start
 * buttons (rendered disabled with the banner) but the preview keeps
 * serving — nothing here stops or hides the preview route.
 */

interface ApprovalRow {
  id: number;
  slug: string;
  version_id: number;
  status: string;
  valid: number;
  frozen_commit_sha: string | null;
  frozen_artifact_digest: string | null;
  created_at: string;
}

interface ProdReleaseRow {
  id: number;
  slug: string;
  version_id: number;
  status: string;
  snapshot_path: string | null;
  prod_db_name: string | null;
  api_port: number | null;
  web_port: number | null;
  created_at: string;
}

function shortHash(value: string | null, len = 12): string {
  if (!value) return "—";
  return value.length > len ? value.slice(0, len) : value;
}

export interface ApprovalDisplay extends ApprovalRow {
  /** Live validity: frozen SHA recomputed against the current branch HEAD. */
  liveValid: boolean;
  liveReason: string | null;
}

/**
 * Approvals annotated with live validity. The stored `valid` column only
 * records explicit operator revocation — a post-approval commit invalidates
 * the approval in the backend (`approvalStatus` HEAD comparison) without
 * touching the row, so the UI must recompute per row instead of trusting
 * the column. `releaseDeps` is injectable for tests (production uses the
 * real branch-HEAD reader; an unreadable HEAD falls back to the column).
 */
export async function loadApprovalDisplays(
  slug?: string,
  releaseDeps: ReleaseDeps = {}
): Promise<ApprovalDisplay[]> {
  const rows = listApprovals(slug);
  return Promise.all(
    rows.map(async (row) => {
      try {
        const live = await approvalStatus(row.id, releaseDeps);
        return { ...row, liveValid: live.valid, liveReason: live.reason };
      } catch {
        return { ...row, liveValid: row.valid === 1, liveReason: null };
      }
    })
  );
}

function listApprovals(slug?: string): ApprovalRow[] {
  runMigrations();
  return getDb()
    .prepare(
      `SELECT a.id, o.slug AS slug, a.version_id, a.status, a.valid,
              a.frozen_commit_sha, a.frozen_artifact_digest, a.created_at
       FROM customer_approvals a JOIN organizations o ON o.id = a.organization_id
       WHERE (? IS NULL OR o.slug = ?)
       ORDER BY a.id DESC`
    )
    .all(slug ?? null, slug ?? null) as ApprovalRow[];
}

function listProdReleases(slug?: string): ProdReleaseRow[] {
  runMigrations();
  return getDb()
    .prepare(
      `SELECT r.id, o.slug AS slug, r.version_id, r.status, r.snapshot_path,
              r.prod_db_name, r.api_port, r.web_port, r.created_at
       FROM production_releases r JOIN organizations o ON o.id = r.organization_id
       WHERE (? IS NULL OR o.slug = ?)
       ORDER BY r.id DESC`
    )
    .all(slug ?? null, slug ?? null) as ProdReleaseRow[];
}

const btn: React.CSSProperties = {
  padding: "6px 14px",
  borderRadius: 6,
  border: "1px solid #ccc",
  background: "#f5f5f5",
  cursor: "pointer",
};

const btnDisabled: React.CSSProperties = {
  ...btn,
  opacity: 0.45,
  cursor: "not-allowed",
};

export default async function ReleasesPage({
  searchParams,
}: {
  searchParams: Promise<{ slug?: string }>;
}) {
  const { slug } = await searchParams;
  runMigrations();
  const approvals = await loadApprovalDisplays(slug);
  const releases = listProdReleases(slug);
  const exhausted = slug ? isBudgetExhausted(slug) : false;
  const active = releases.find((r) => r.status === "active") ?? null;

  return (
    <main style={{ fontFamily: "system-ui", padding: 32, maxWidth: 1100 }}>
      <h1>Releases</h1>
      <p style={{ color: "#555" }}>
        {slug ? (
          <>
            Production for <strong>{slug}</strong> serves <code>app-{slug}.localhost</code> from
            database <code>{prodDbNameFor(slug)}</code>
            {active ? (
              <>
                {" "}
                — active preview version <strong>#{active.version_id}</strong>
              </>
            ) : (
              <> — no active release yet</>
            )}
            .
          </>
        ) : (
          <>All approvals and production releases. Filter with ?slug=&lt;org&gt;.</>
        )}
      </p>

      {exhausted ? (
        <section
          data-testid="budget-banner"
          style={{ border: "1px solid #b45309", background: "#fef3c7", padding: 12, borderRadius: 8, marginBottom: 16 }}
        >
          <strong>Token budget exhausted.</strong> Iteration and release starts are paused.
          The preview keeps serving — approve/release buttons are disabled until the budget is raised.
        </section>
      ) : null}

      <section style={{ marginBottom: 24 }}>
        <h2>Start actions</h2>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" style={exhausted ? btnDisabled : btn} disabled={exhausted} title={exhausted ? "Paused: token budget exhausted" : "Approve the active preview version"} data-testid="approve-button">
            Approve version
          </button>
          <button type="button" style={exhausted ? btnDisabled : btn} disabled={exhausted} title={exhausted ? "Paused: token budget exhausted" : "Release the approved version to production"} data-testid="release-button">
            Release to production
          </button>
          <button type="button" style={exhausted ? btnDisabled : btn} disabled={exhausted} title={exhausted ? "Paused: token budget exhausted" : "Start an iteration over pending feedback"} data-testid="iterate-button">
            Start iteration
          </button>
        </div>
      </section>

      <section style={{ marginBottom: 24 }}>
        <h2>Approvals ({approvals.length})</h2>
        {approvals.length === 0 ? (
          <p>No approvals yet.</p>
        ) : (
          <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 14 }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "2px solid #ddd" }}>
                <th style={{ padding: 8 }}>Approval</th>
                <th style={{ padding: 8 }}>Frozen SHA</th>
                <th style={{ padding: 8 }}>Digest</th>
                <th style={{ padding: 8 }}>Validity</th>
              </tr>
            </thead>
            <tbody>
              {approvals.map((a) => (
                <tr key={a.id} style={{ borderBottom: "1px solid #eee" }} data-testid={`approval-${a.id}`}>
                  <td style={{ padding: 8 }}>
                    <strong>#{a.id}</strong> · version #{a.version_id} · {a.slug}
                  </td>
                  <td style={{ padding: 8, fontFamily: "monospace" }} title={a.frozen_commit_sha ?? ""}>
                    {shortHash(a.frozen_commit_sha)}
                  </td>
                  <td style={{ padding: 8, fontFamily: "monospace" }} title={a.frozen_artifact_digest ?? ""}>
                    {shortHash(a.frozen_artifact_digest)}
                  </td>
                  <td style={{ padding: 8 }}>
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

      <section>
        <h2>Production releases ({releases.length})</h2>
        {releases.length === 0 ? (
          <p>No production releases yet.</p>
        ) : (
          <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 14 }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "2px solid #ddd" }}>
                <th style={{ padding: 8 }}>Release</th>
                <th style={{ padding: 8 }}>Prod DB</th>
                <th style={{ padding: 8 }}>Snapshot</th>
                <th style={{ padding: 8 }}>Status</th>
              </tr>
            </thead>
            <tbody>
              {releases.map((r) => (
                <tr key={r.id} style={{ borderBottom: "1px solid #eee" }} data-testid={`prod-release-${r.id}`}>
                  <td style={{ padding: 8 }}>
                    <strong>#{r.id}</strong> · version #{r.version_id} · {r.slug}
                  </td>
                  <td style={{ padding: 8, fontFamily: "monospace" }}>{r.prod_db_name ?? "—"}</td>
                  <td style={{ padding: 8, fontFamily: "monospace", fontSize: 12 }}>
                    {r.snapshot_path ? "pg_dump ✓" : "—"}
                  </td>
                  <td style={{ padding: 8 }}>{r.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
