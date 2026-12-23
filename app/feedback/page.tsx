import { revalidatePath } from "next/cache";
import { getDb, runMigrations } from "../../lib/db";
import { bboxOverlayStyle } from "../../lib/feedback";
import {
  getEffectiveRequirement,
  recordClarificationAnswer,
} from "../../lib/requirement-store";
import { clarificationGroups } from "../../lib/requirement-view";
import { ScreenshotUploadForm } from "./upload-form";

/**
 * Task 8 feedback inbox: operator view over `feedback_items` with the
 * Playwright screenshot and the reporter's bbox highlight overlaid.
 *
 * Each card pins its submit-time `preview_version_id` (immutable by DB
 * guard) so items stay attributable across later publishes.
 *
 * Workstream B: items whose enriched requirement carries open
 * clarifications show the questions inline; an answer is recorded as a
 * `confirmed` statement on the feedback's requirement, which unblocks the
 * next iteration start for that item.
 */

async function answerFeedbackClarification(
  feedbackId: number,
  clarificationId: string,
  answer: string
): Promise<void> {
  "use server";
  if (!clarificationId || answer.trim().length === 0) return;
  try {
    recordClarificationAnswer({
      subjectKind: "feedback",
      subjectId: feedbackId,
      clarificationId,
      answer,
    });
  } catch {
    // Unknown/already-answered clarification: re-render the stored state.
  }
  revalidatePath("/feedback");
}

interface InboxItem {
  id: number;
  organization_id: number;
  slug: string;
  preview_version_id: number;
  page: string;
  target: string | null;
  bbox_json: string | null;
  viewport_json: string | null;
  message: string;
  category: string | null;
  status: string;
  created_at: string;
  screenshot_path: string | null;
  hasScreenshot: boolean;
}

function loadInbox(slug?: string, status?: string): InboxItem[] {
  runMigrations();
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT f.*, o.slug AS slug,
        (f.screenshot_path IS NOT NULL OR EXISTS (SELECT 1 FROM feedback_attachments a
                WHERE a.feedback_id = f.id AND a.kind = 'screenshot')) AS hasScreenshot
       FROM feedback_items f
       JOIN organizations o ON o.id = f.organization_id
       WHERE (? IS NULL OR o.slug = ?) AND (? IS NULL OR f.status = ?)
       ORDER BY f.created_at DESC, f.id DESC`
    )
    .all(slug ?? null, slug ?? null, status ?? null, status ?? null) as (Omit<
      InboxItem,
      "hasScreenshot"
    > & { hasScreenshot: number })[];
  return rows.map((r) => ({ ...r, hasScreenshot: r.hasScreenshot === 1 }));
}

/** BBox (submit-time pixels) → CSS percentages over the screenshot. */

export default async function FeedbackPage({
  searchParams,
}: {
  searchParams: Promise<{ slug?: string; status?: string }>;
}) {
  const { slug, status } = await searchParams;
  const items = loadInbox(slug, status);
  const runAnswer = async (formData: FormData) => {
    "use server";
    const feedbackId = Number(formData.get("feedbackId"));
    if (!Number.isInteger(feedbackId)) return;
    const clarificationId = String(formData.get("clarificationId") ?? "").trim();
    const answer = String(formData.get("answer") ?? "");
    await answerFeedbackClarification(feedbackId, clarificationId, answer);
  };
  return (
    <main className="vb-body">
      <h1>Feedback inbox</h1>
      <p style={{ color: "#555" }}>
        {items.length} item{items.length === 1 ? "" : "s"}
        {slug ? ` for ${slug}` : ""}
        {status ? ` with status ${status}` : ""}. Versions shown are pinned at submit time.
      </p>
      {items.length === 0 ? (
        <p>No feedback yet.</p>
      ) : (
        <ul style={{ listStyle: "none", padding: 0, display: "grid", gap: 24 }}>
          {items.map((item) => {
            const overlay = bboxOverlayStyle(item.bbox_json, item.viewport_json);
            const requirement = getEffectiveRequirement("feedback", item.id);
            const groups = requirement ? clarificationGroups(requirement) : null;
            const openQuestions = groups
              ? [...groups.openBlocking, ...groups.openOptional]
              : [];
            return (
              <li
                key={item.id}
                style={{ border: "1px solid #ddd", borderRadius: 8, padding: 16 }}
                data-testid={`feedback-${item.id}`}
              >
                <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                  <strong>#{item.id}</strong>
                  <span
                    style={{
                      padding: "2px 8px",
                      borderRadius: 999,
                      background: "#f1f5f9",
                      fontSize: 12,
                    }}
                  >
                    {item.status}
                  </span>
                  <span style={{ fontSize: 12, color: "#555" }}>
                    {item.slug} · version {item.preview_version_id} · {item.page}
                  </span>
                </div>
                <p style={{ margin: "8px 0" }}>{item.message}</p>
                {item.target || item.category ? (
                  <p style={{ margin: "0 0 8px", fontSize: 12, color: "#555" }}>
                    {[item.target, item.category].filter(Boolean).join(" · ")}
                  </p>
                ) : null}
                {openQuestions.length > 0 ? (
                  <div
                    data-testid={`feedback-${item.id}-clarifications`}
                    style={{
                      margin: "8px 0",
                      padding: 10,
                      background: "#fff7ed",
                      border: "1px solid #fed7aa",
                      borderRadius: 6,
                    }}
                  >
                    <strong style={{ fontSize: 13 }}>Needs clarification</strong>
                    <ul
                      style={{
                        listStyle: "none",
                        padding: 0,
                        margin: "6px 0 0",
                        display: "grid",
                        gap: 8,
                      }}
                    >
                      {openQuestions.map((c) => (
                        <li key={c.id}>
                          <p style={{ margin: "0 0 2px", fontSize: 13 }}>
                            <strong>{c.question}</strong>{" "}
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: 999,
                                background: c.blocking ? "#fee2e2" : "#e0f2fe",
                                fontSize: 11,
                              }}
                            >
                              {c.blocking ? "blocking" : "optional"}
                            </span>
                          </p>
                          <p style={{ margin: "0 0 4px", fontSize: 12, color: "#555" }}>
                            {c.whyItMatters}
                          </p>
                          <form action={runAnswer} style={{ display: "flex", gap: 6 }}>
                            <input type="hidden" name="feedbackId" value={item.id} />
                            <input type="hidden" name="clarificationId" value={c.id} />
                            <input
                              name="answer"
                              required
                              placeholder="Answer"
                              aria-label={`Answer: ${c.question}`}
                              style={{ flex: 1, padding: 4, fontSize: 13 }}
                            />
                            <button className="vb-btn" type="submit">
                              Answer
                            </button>
                          </form>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {groups && groups.answered.length > 0 ? (
                  <ul
                    data-testid={`feedback-${item.id}-answers`}
                    style={{
                      listStyle: "none",
                      padding: 0,
                      margin: "6px 0 8px",
                      fontSize: 12,
                      color: "#555",
                    }}
                  >
                    {groups.answered.map((c) => (
                      <li key={c.id}>
                        <strong>{c.question}</strong> {c.answer}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {item.hasScreenshot ? (
                  <div style={{ position: "relative", display: "inline-block", maxWidth: "100%" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={`/api/feedback/${item.id}/screenshot`}
                      alt={`Screenshot for feedback #${item.id}`}
                      style={{ maxWidth: "100%", display: "block", borderRadius: 4 }}
                    />
                    {overlay ? <div style={overlay} data-testid={`feedback-${item.id}-bbox`} /> : null}
                  </div>
                ) : (
                  <p style={{ fontSize: 12, color: "#888" }}>Screenshot pending — the worker captures it shortly.</p>
                )}
                {!item.hasScreenshot ? <ScreenshotUploadForm id={item.id} slug={item.slug} /> : null}
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
