import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Veyra Builder",
  description: "Veyra Builder operator console",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="vb-shell">
          <header className="vb-header">
            <div className="vb-brand">
              Veyra <span>Builder</span>
            </div>
            <nav className="vb-nav">
              <a href="/">Home</a>
              <a href="/onboarding">Onboarding</a>
              <a href="/orgs">Organizations</a>
              <a href="/feedback">Feedback inbox</a>
              <a href="/versions">Versions</a>
              <a href="/releases">Releases</a>
            </nav>
          </header>
          {children}
        </div>
      </body>
    </html>
  );
}
