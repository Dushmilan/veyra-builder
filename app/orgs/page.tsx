import { listOrganizations } from "../../lib/orgs";
import { createOrgAction } from "./actions";

/**
 * Task 3: organizations list + new-org form shell.
 * The form posts to `createOrgAction` (./actions) — Task 4 implements it.
 */

const field: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: 14,
};

const input: React.CSSProperties = {
  padding: "6px 10px",
  borderRadius: 6,
  border: "1px solid #cbd2de",
  fontSize: 14,
};

export default async function OrgsPage() {
  const orgs = listOrganizations();
  return (
    <main className="vb-body">
      <h1>Organizations</h1>
      <p className="vb-sub">
        {orgs.length} organization{orgs.length === 1 ? "" : "s"}. Pick one to open
        its dashboard, or create a new one below.
      </p>

      <section className="vb-card">
        <h2>New organization</h2>
        <form
          action={async (formData: FormData) => {
            "use server";
            await createOrgAction(formData);
          }}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
              gap: 12,
              marginBottom: 12,
            }}
          >
            <label style={field}>
              Name
              <input style={input} name="name" required placeholder="Acme" />
            </label>
            <label style={field}>
              Slug
              <input style={input} name="slug" required placeholder="acme" pattern="[a-z0-9-]+" title="Lowercase letters, digits, hyphens" />
            </label>
            <label style={field}>
              Business type
              <select style={input} name="businessType" defaultValue="consulting">
                <option value="consulting">consulting</option>
                <option value="agency">agency</option>
                <option value="services">services</option>
              </select>
            </label>
            <label style={field}>
              Tagline (optional)
              <input style={input} name="tagline" placeholder="We ship." />
            </label>
            <label style={field}>
              Token budget
              <input style={input} name="tokenBudget" type="number" min={1} defaultValue={500000} required />
            </label>
          </div>
          <button className="vb-btn" type="submit" data-testid="create-org-button">
            Create organization
          </button>
        </form>
      </section>

      <section className="vb-card">
        <h2>All organizations ({orgs.length})</h2>
        {orgs.length === 0 ? (
          <div className="vb-empty">No organizations yet — create the first one above.</div>
        ) : (
          <table className="vb-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Slug</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {orgs.map((org) => (
                <tr key={org.slug} data-testid={`org-${org.slug}`}>
                  <td>
                    <a href={`/orgs/${org.slug}`}>
                      <strong>{org.name}</strong>
                    </a>
                  </td>
                  <td>
                    <code>{org.slug}</code>
                  </td>
                  <td style={{ fontSize: 12, color: "#5b6577" }}>{org.created_at}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
