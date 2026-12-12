import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Veyra Builder",
  description: "Veyra Builder operator console",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
