import { runMigrations } from "../../lib/db";
import { listVersions } from "../../worker/iterations";

/**
 * Task 9 version history: every preview version with its SHA, artifact
 * digest, pinned feedback ids, validation result, and timestamp. The
 * active version is the one the proxy serves; reverting flips the route
 * back via setActiveVersion (see the Task 9 report).
 */

function shortHash(value: string | null, len = 12): string {
  if (!value) return "—";
  return value.length > len ? value.slice(0, len) : value;
}

export default async function VersionsPage({
  searchParams,
}: {
  searchParams: Promise<{ slug?: string }>;
}) {
  const { slug } = await searchParams;
  runMigrations();
  const entries = listVersions(slug);
  return (
    <main style={{ fontFamily: "system-ui", padding: 32, maxWidth: 1100 }}>
      <h1>Versions</h1>
      <p style={{ color: "#555" }}>
        {entries.length} version{entries.length === 1 ? "" : "s"}
        {slug ? ` for ${slug}` : ""}. Feedback ids are pinned at submit time; the active
        version is what the preview proxy serves.
      </p>
      {entries.length === 0 ? (
        <p>No versions yet.</p>
      ) : (
        <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 14 }}>
          <thead>
            <tr style={{ textAlign: "left", borderBottom: "2px solid #ddd" }}>
              <th style={{ padding: 8 }}>Version</th>
              <th style={{ padding: 8 }}>SHA</th>
              <th style={{ padding: 8 }}>Digest</th>
              <th style={{ padding: 8 }}>Feedback</th>
              <th style={{ padding: 8 }}>Validation</th>
              <th style={{ padding: 8 }}>Created</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id} style={{ borderBottom: "1px solid #eee" }} data-testid={`version-${entry.id}`}>
                <td style={{ padding: 8 }}>
                  <strong>#{entry.id}</strong>{" "}
                  {entry.isActive ? (
                    <span
                      style={{ padding: "2px 8px", borderRadius: 999, background: "#dcfce7", fontSize: 12 }}
                    >
                      active
                    </span>
                  ) : null}{" "}
                  <span style={{ fontSize: 12, color: "#555" }}>{entry.slug}</span>
                  {entry.iterationIds.length > 0 ? (
                    <span style={{ fontSize: 12, color: "#555" }}>
                      {" "}
                      · iteration {entry.iterationIds.join(", ")}
                    </span>
                  ) : null}
                </td>
                <td style={{ padding: 8, fontFamily: "monospace" }} title={entry.commitSha}>
                  {shortHash(entry.commitSha)}
                </td>
                <td style={{ padding: 8, fontFamily: "monospace" }} title={entry.artifactDigest ?? ""}>
                  {shortHash(entry.artifactDigest, 12)}
                </td>
                <td style={{ padding: 8 }}>
                  {entry.feedbackIds.length > 0 ? entry.feedbackIds.map((id) => `#${id}`).join(", ") : "—"}
                </td>
                <td style={{ padding: 8 }}>
                  {entry.validationOk === null ? (
                    "unknown"
                  ) : entry.validationOk ? (
                    <span style={{ color: "#15803d" }}>
                      pass
                      {entry.validationChecks.length > 0
                        ? ` (${entry.validationChecks.length} checks)`
                        : ""}
                    </span>
                  ) : (
                    <span style={{ color: "#b91c1c" }} title={entry.validationChecks.filter((c) => !c.ok).map((c) => c.name).join(", ")}>
                      fail ({entry.validationChecks.filter((c) => !c.ok).map((c) => c.name).join(", ") || "see build log"})
                    </span>
                  )}
                </td>
                <td style={{ padding: 8, fontSize: 12, color: "#555" }}>{entry.createdAt}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
