"use client";

import { useState } from "react";
import {
  REQUEST_AREAS,
  buildRequestPayload,
  parseRequestInput,
} from "./request-input";

/**
 * Task 3.x customer request form (client island). The surrounding page is a
 * server component that resolves the slug; only this form needs
 * interactivity (field state, pre-flight validation, POST + success view).
 * Creation goes through the existing POST /api/specs transport as role
 * `customer`, so the saved spec always starts as `draft`.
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

interface Created {
  id: number;
  status: string;
}

export default function RequestForm({ slug }: { slug: string }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [area, setArea] = useState<string>(REQUEST_AREAS[0]);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);

  async function onSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    const parsed = parseRequestInput({ title, description, area });
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(null);
    setSending(true);
    try {
      const res = await fetch("/api/specs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug,
          title: parsed.value.title,
          payload: buildRequestPayload(parsed.value),
          createdBy: "customer",
          role: "customer",
        }),
      });
      const data = (await res.json()) as { id?: number; spec?: { status?: string }; error?: string };
      if (!res.ok || typeof data.id !== "number") {
        setError(data.error ?? `Couldn't save your request (status ${res.status}). Try again.`);
        return;
      }
      setCreated({ id: data.id, status: "draft" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error — try again.");
    } finally {
      setSending(false);
    }
  }

  if (created) {
    return (
      <section className="vb-card" data-testid="request-success">
        <h2>Request received</h2>
        <p style={{ fontSize: 14 }}>
          Spec <strong>#{created.id}</strong> · status{" "}
          <span className="vb-pill good">{created.status}</span>
        </p>
        <p className="vb-sub">
          It starts as a draft. <a href={`/orgs/${slug}/specs`}>Track its progress</a> — submitting it for
          review is the next step.
        </p>
      </section>
    );
  }

  return (
    <section className="vb-card">
      <h2>New request</h2>
      {error ? (
        <p data-testid="request-error" style={{ fontSize: 14, color: "#b91c1c" }}>
          {error}
        </p>
      ) : null}
      <form onSubmit={onSubmit} style={{ display: "grid", gap: 12 }}>
        <label style={field}>
          Title
          <input
            style={input}
            name="title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
            placeholder="Faster checkout"
            data-testid="request-title"
          />
        </label>
        <label style={field}>
          Description
          <textarea
            style={{ ...input, minHeight: 96 }}
            name="description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            required
            placeholder="What should change, and why?"
            data-testid="request-description"
          />
        </label>
        <label style={field}>
          Area
          <select
            style={input}
            name="area"
            value={area}
            onChange={(e) => setArea(e.target.value)}
            data-testid="request-area"
          >
            {REQUEST_AREAS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
        <div>
          <button className="vb-btn" type="submit" disabled={sending} data-testid="request-submit">
            {sending ? "Sending…" : "Send request"}
          </button>
        </div>
      </form>
    </section>
  );
}
