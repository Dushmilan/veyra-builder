"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/**
 * Attach-a-screenshot form for one inbox item: posts the chosen file as
 * multipart `screenshot` to the item's screenshot route (slug-scoped via
 * the hidden field) and refreshes the inbox so the thumbnail appears.
 */
export function ScreenshotUploadForm({ id, slug }: { id: number; slug: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setError(null);
    const form = e.currentTarget;
    const data = new FormData(form);
    data.set("slug", slug);
    setBusy(true);
    try {
      const res = await fetch(`/api/feedback/${id}/screenshot`, { method: "POST", body: data });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? `upload failed (${res.status})`);
        return;
      }
      form.reset();
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} style={{ marginTop: 8, fontSize: 12, color: "#555" }}>
      <label>
        Attach screenshot (PNG/JPEG, ≤5 MiB):{" "}
        <input type="file" name="screenshot" accept="image/png,image/jpeg" data-testid={`feedback-${id}-upload`} />
      </label>{" "}
      <button type="submit" disabled={busy} data-testid={`feedback-${id}-upload-submit`}>
        {busy ? "Uploading…" : "Upload"}
      </button>
      {error ? (
        <p style={{ color: "#b91c1c", margin: "4px 0 0" }} data-testid={`feedback-${id}-upload-error`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}
