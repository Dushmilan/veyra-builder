export default function Home() {
  return (
    <main style={{ fontFamily: "system-ui", padding: 32 }}>
      <h1>Veyra Builder</h1>
      <p>Operator console. Organizations, versions, feedback, releases.</p>
      <nav>
        <ul>
          <li><a href="/orgs">Organizations</a></li>
          <li><a href="/feedback">Feedback inbox</a></li>
          <li><a href="/versions">Version history</a></li>
          <li><a href="/releases">Releases</a></li>
        </ul>
      </nav>
    </main>
  );
}
