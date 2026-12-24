"use client";

import { useState } from "react";
import type {
  AppBlueprint,
  BriefRevision,
  SetupData,
  SetupQuestion,
  SetupTableQuestion,
} from "../../../../lib/customization-brief";
import {
  importTableCsv,
  tableRowsToCsv,
  validateSetupData,
} from "../../../../lib/setup-form";
import {
  generateBlueprintAction,
  resolveSpecDecisionAction,
  saveBlueprintAction,
  saveSetupAction,
  type SetupActionResult,
} from "./actions";
import type { SpecDecision } from "../../../../lib/app-spec-contract";

const fieldStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontSize: 14,
};

const inputStyle: React.CSSProperties = {
  padding: "6px 10px",
  borderRadius: 6,
  border: "1px solid #cbd2de",
  fontSize: 14,
};

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Props {
  slug: string;
  businessName: string;
  profile: { businessName: string; businessType: string; tagline: string };
  initialDescription: string;
  initialVisualDirection: string;
  initialRevision: BriefRevision | null;
  initialBlocking?: SpecDecision[];
  revisionCount: number;
}

export default function SetupClient({
  slug,
  businessName,
  initialDescription,
  initialVisualDirection,
  initialRevision,
  initialBlocking = [],
  revisionCount: initialCount,
}: Props) {
  const [description, setDescription] = useState(initialDescription);
  const [visualDirection, setVisualDirection] = useState(
    initialRevision?.visualDirection ?? initialVisualDirection
  );
  const [blueprint, setBlueprint] = useState<AppBlueprint | null>(
    initialRevision?.blueprint ?? null
  );
  const [blueprintText, setBlueprintText] = useState(
    initialRevision ? pretty(initialRevision.blueprint) : ""
  );
  const [setupData, setSetupData] = useState<SetupData>(
    initialRevision?.setupData ?? {}
  );
  const [revision, setRevision] = useState<BriefRevision | null>(initialRevision);
  const [revisionCount, setRevisionCount] = useState(initialCount);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [csvInputs, setCsvInputs] = useState<Record<string, string>>({});
  const [decisions, setDecisions] = useState<SpecDecision[]>(initialBlocking);
  const [decisionEvidence, setDecisionEvidence] = useState<Record<string, string>>({});

  function applyResult(result: SetupActionResult, successMessage: string): boolean {
    if ("error" in result) {
      setError(result.error);
      if (result.unresolved) setDecisions(result.unresolved);
      setMessage(null);
      return false;
    }
    setError(null);
    setRevision(result.revision);
    setBlueprint(result.blueprint);
    setVisualDirection(result.revision.visualDirection);
    setBlueprintText(pretty(result.blueprint));
    setSetupData(result.setupData);
    setRevisionCount((prev) => Math.max(prev, result.revision.revision));
    setMessage(`${successMessage} (revision #${result.revision.revision})`);
    return true;
  }

  async function onResolveDecision(
    path: string,
    origin: "operator_confirmed" | "customer_stated"
  ): Promise<void> {
    const evidence = (decisionEvidence[path] ?? "").trim();
    if (origin === "customer_stated" && !evidence) {
      setError("Customer-stated resolution requires evidence from the brief or the customer.");
      return;
    }
    setBusy(`decision:${path}`);
    setError(null);
    setMessage(null);
    try {
      const fd = new FormData();
      fd.set("path", path);
      fd.set("origin", origin);
      if (evidence) fd.set("evidence", evidence);
      const result = await resolveSpecDecisionAction(slug, fd);
      if ("error" in result) {
        setError(result.error);
        return;
      }
      setDecisions(result.blocking);
      setDecisionEvidence((prev) => {
        const next = { ...prev };
        delete next[path];
        return next;
      });
      setMessage(
        result.blocking.length === 0
          ? "All operator decisions resolved. Generation can proceed."
          : `${result.blocking.length} operator decision${
              result.blocking.length === 1 ? "" : "s"
            } still blocking generation.`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function onGenerate(): Promise<void> {
    const desc = description.trim();
    if (!desc) {
      setError("Describe the business first — any domain is fine.");
      return;
    }
    setBusy("generate");
    setError(null);
    setMessage(null);
    try {
      const fd = new FormData();
      fd.set("businessDescription", desc);
      fd.set("visualDirection", visualDirection.trim());
      const result = await generateBlueprintAction(slug, fd);
      if (applyResult(result, "Blueprint generated")) {
        setCsvInputs({});
        setDecisions([]);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function onSaveBlueprint(): Promise<void> {
    if (!blueprintText.trim()) {
      setError("Blueprint JSON is empty.");
      return;
    }
    setBusy("blueprint");
    setError(null);
    setMessage(null);
    try {
      const fd = new FormData();
      fd.set("businessDescription", description.trim());
      fd.set("visualDirection", visualDirection.trim());
      fd.set("blueprintJson", blueprintText);
      fd.set("setupDataJson", JSON.stringify(setupData));
      const result = await saveBlueprintAction(slug, fd);
      applyResult(result, "Blueprint saved");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function onSaveSetup(): Promise<void> {
    if (!blueprint) {
      setError("Generate or save a blueprint first.");
      return;
    }
    const problems = validateSetupData(blueprint, setupData);
    if (problems.length > 0) {
      setError(problems.join("; "));
      return;
    }
    setBusy("setup");
    setError(null);
    setMessage(null);
    try {
      const fd = new FormData();
      fd.set("businessDescription", description.trim());
      fd.set("visualDirection", visualDirection.trim());
      fd.set("blueprintJson", blueprintText || pretty(blueprint));
      fd.set("setupDataJson", JSON.stringify(setupData));
      const result = await saveSetupAction(slug, fd);
      applyResult(result, "Setup saved");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  function setAnswer(questionKey: string, value: unknown): void {
    setSetupData((prev) => ({ ...prev, [questionKey]: value }));
  }

  function getRows(questionKey: string): Array<Record<string, unknown>> {
    const raw = setupData[questionKey];
    if (!Array.isArray(raw)) return [];
    return raw.filter((r): r is Record<string, unknown> => isRecord(r));
  }

  function updateRows(
    questionKey: string,
    updater: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>
  ): void {
    setSetupData((prev) => {
      const raw = prev[questionKey];
      const rows = Array.isArray(raw)
        ? raw.filter((r): r is Record<string, unknown> => isRecord(r))
        : [];
      return { ...prev, [questionKey]: updater(rows) };
    });
  }

  const ready = Boolean(blueprint && blueprint.spec.entities.length > 0);

  return (
    <>
      <section className="vb-card" data-testid="revision-status">
        <h2>Brief status</h2>
        <p style={{ margin: "0 0 6px", fontSize: 14 }}>
          Latest revision <strong>#{revision?.revision ?? "—"}</strong> ·{" "}
          {revisionCount} revision{revisionCount === 1 ? "" : "s"} ·{" "}
          {ready ? (
            <span className="vb-pill good" data-testid="blueprint-ready">
              Blueprint ready
            </span>
          ) : (
            <span className="vb-pill bad" data-testid="blueprint-missing">
              No blueprint yet
            </span>
          )}
        </p>
        {revision ? (
          <p style={{ margin: 0, fontSize: 13, color: "#5b6577" }}>
            Saved {revision.createdAt} · {revision.blueprint.spec.entities.length} entities ·{" "}
            {revision.seedRows.length} seed rows
          </p>
        ) : (
          <p className="vb-sub" style={{ margin: 0 }}>
            No brief revision saved yet. Enter the business description and generate a
            blueprint.
          </p>
        )}
      </section>

      <section className="vb-card">
        <h2>1. Business description</h2>
        <label style={{ ...fieldStyle, marginBottom: 12 }}>
          What does {businessName} do? (any domain — no fixed vertical list)
          <textarea
            style={{ ...inputStyle, minHeight: 110 }}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Describe what the business sells or tracks, who its customers are, and how work flows day to day."
            data-testid="setup-description"
          />
        </label>
        <label style={{ ...fieldStyle, marginBottom: 12 }}>
          Visual direction (colors, typography, density, mood)
          <textarea
            style={{ ...inputStyle, minHeight: 70 }}
            value={visualDirection}
            onChange={(e) => setVisualDirection(e.target.value)}
            placeholder="Example: calm deep-green palette, serif headings, compact tables, understated cards. Or: bold navy and amber, rounded corners, spacious layout."
            data-testid="setup-visual-direction"
          />
          <span style={{ fontSize: 12, color: "#5b6577" }}>
            Discovery turns this into the app theme (colors, typography, density, radius).
            Leave blank to let discovery pick a visual style from the business description.
          </span>
        </label>
        <div className="vb-btn-row">
          <button
            className="vb-btn"
            type="button"
            onClick={onGenerate}
            disabled={busy !== null}
            data-testid="generate-blueprint-button"
          >
            {busy === "generate" ? "Generating…" : "Generate blueprint"}
          </button>
          <button
            className="vb-btn"
            type="button"
            onClick={onSaveBlueprint}
            disabled={busy !== null || !blueprintText.trim()}
            data-testid="save-blueprint-button"
          >
            {busy === "blueprint" ? "Saving…" : "Save blueprint draft"}
          </button>
        </div>
        <p style={{ fontSize: 12, color: "#5b6577", marginBottom: 0 }}>
          Saving a blueprint draft appends a new brief revision and keeps your setup data.
        </p>
      </section>

      {error ? (
        <section className="vb-banner" data-testid="setup-error" role="alert">
          <strong>Couldn&apos;t save:</strong> {error}
        </section>
      ) : null}
      {message ? (
        <section
          className="vb-card"
          data-testid="setup-message"
          style={{ borderColor: "#15803d", color: "#15803d" }}
        >
          {message}
        </section>
      ) : null}

      {decisions.length > 0 ? (
        <section className="vb-card" data-testid="spec-decisions">
          <h2>Operator decisions required</h2>
          <p style={{ margin: "0 0 10px", fontSize: 13, color: "#5b6577" }}>
            Generation is blocked until every inferred or unresolved assumption below is
            confirmed. Confirm the current value or remove it from the blueprint.
          </p>
          {decisions.map((decision) => (
            <div
              key={decision.path}
              data-testid={`spec-decision-${decision.path}`}
              style={{
                border: "1px solid #f0c36d",
                borderRadius: 6,
                padding: "8px 10px",
                marginBottom: 8,
                fontSize: 13,
              }}
            >
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                <code style={{ wordBreak: "break-all" }}>{decision.path}</code>
                <span className="vb-pill bad">{decision.assumptionClass}</span>
                <span style={{ color: "#5b6577" }}>{decision.origin}</span>
              </div>
              {decision.question ? (
                <p style={{ margin: "4px 0" }}>{decision.question}</p>
              ) : null}
              {decision.evidence ? (
                <p style={{ margin: "4px 0", color: "#5b6577" }}>
                  Brief evidence: {decision.evidence}
                </p>
              ) : null}
              <label style={{ ...fieldStyle, marginTop: 6 }}>
                Evidence / note (required when marking customer stated)
                <input
                  style={inputStyle}
                  value={decisionEvidence[decision.path] ?? ""}
                  onChange={(e) =>
                    setDecisionEvidence((prev) => ({
                      ...prev,
                      [decision.path]: e.target.value,
                    }))
                  }
                  data-testid={`decision-evidence-${decision.path}`}
                />
              </label>
              <div className="vb-btn-row" style={{ marginTop: 6 }}>
                <button
                  className="vb-btn"
                  type="button"
                  disabled={busy !== null}
                  onClick={() => onResolveDecision(decision.path, "operator_confirmed")}
                  data-testid={`confirm-decision-${decision.path}`}
                >
                  {busy === `decision:${decision.path}`
                    ? "Confirming…"
                    : "Confirm as operator"}
                </button>
                <button
                  className="vb-btn"
                  type="button"
                  disabled={busy !== null}
                  onClick={() => onResolveDecision(decision.path, "customer_stated")}
                  data-testid={`customer-stated-decision-${decision.path}`}
                >
                  Mark customer stated
                </button>
              </div>
            </div>
          ))}
        </section>
      ) : null}

      <section className="vb-card">
        <h2>2. Blueprint</h2>
        {blueprint ? (
          <div style={{ marginBottom: 12 }} data-testid="blueprint-summary">
            <p style={{ margin: "0 0 6px", fontSize: 14 }}>
              <strong>{blueprint.spec.app.name}</strong> — {blueprint.spec.app.tagline}
            </p>
            <p style={{ margin: "0 0 8px", fontSize: 12, color: "#5b6577" }}>
              {blueprint.spec.app.timezone} · {blueprint.spec.app.currency} ·{" "}
              {blueprint.spec.rules?.length ?? 0} rules ·{" "}
              {blueprint.spec.dashboards?.length ?? 0} dashboards ·{" "}
              {blueprint.spec.navigation?.length ?? 0} nav items
              {blueprint.spec.app.theme
                ? ` · theme accent ${blueprint.spec.app.theme.palette.light.accent} · ${blueprint.spec.app.theme.typography ?? "sans"} · ${blueprint.spec.app.theme.density ?? "comfortable"}`
                : " · no theme"}
            </p>
            {blueprint.spec.entities.map((entity) => (
              <div
                key={entity.key}
                style={{
                  border: "1px solid #e3e8f0",
                  borderRadius: 6,
                  padding: "8px 10px",
                  marginBottom: 6,
                  fontSize: 13,
                }}
                data-testid={`entity-${entity.key}`}
              >
                <div>
                  <strong>{entity.name ?? entity.key}</strong>{" "}
                  <code>{entity.key}</code>
                  {entity.workflow ? (
                    <span style={{ color: "#5b6577" }}>
                      {" "}
                      · workflow states:{" "}
                      {entity.workflow.states
                        .map((s) => s.key)
                        .filter(Boolean)
                        .join(", ") || "—"}
                    </span>
                  ) : null}
                </div>
                <div style={{ color: "#5b6577", fontSize: 12 }}>
                  Fields:{" "}
                  {entity.fields
                    .map((f) => `${f.label ?? f.key} (${f.key}: ${f.type})`)
                    .join(" · ")}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="vb-empty" style={{ marginBottom: 12 }}>
            Generate a blueprint to see the entities and edit the raw JSON here.
          </div>
        )}
        <label style={fieldStyle}>
          Blueprint JSON (editable)
          <textarea
            style={{
              ...inputStyle,
              minHeight: 220,
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontSize: 12,
            }}
            value={blueprintText}
            onChange={(e) => setBlueprintText(e.target.value)}
            placeholder="Generate a blueprint above, or paste App Spec JSON here."
            data-testid="blueprint-json"
          />
        </label>
      </section>

      <section className="vb-card" data-testid="setup-form">
        <h2>3. Setup form</h2>
        {!blueprint ? (
          <div className="vb-empty">
            A setup form will appear after a blueprint is generated.
          </div>
        ) : blueprint.setupForm.sections.length === 0 ? (
          <div className="vb-empty">This blueprint has no setup questions.</div>
        ) : (
          <>
            {blueprint.setupForm.sections.map((section) => (
              <div
                key={section.key}
                style={{
                  border: "1px solid #e3e8f0",
                  borderRadius: 8,
                  padding: 12,
                  marginBottom: 12,
                }}
                data-testid={`setup-section-${section.key}`}
              >
                <h3 style={{ margin: "0 0 4px", fontSize: 15 }}>{section.title}</h3>
                {section.description ? (
                  <p style={{ margin: "0 0 10px", fontSize: 13, color: "#5b6577" }}>
                    {section.description}
                  </p>
                ) : null}
                {section.questions.map((question) => (
                  <QuestionField
                    key={question.key}
                    question={question}
                    value={setupData[question.key]}
                    onChange={(value) => setAnswer(question.key, value)}
                    rows={question.type === "table" ? getRows(question.key) : []}
                    onRowsChange={(updater) => updateRows(question.key, updater)}
                    csvText={csvInputs[question.key] ?? ""}
                    onCsvTextChange={(text) =>
                      setCsvInputs((prev) => ({ ...prev, [question.key]: text }))
                    }
                    onCsvError={(msg) => setError(msg)}
                  />
                ))}
              </div>
            ))}
            <div className="vb-btn-row">
              <button
                className="vb-btn"
                type="button"
                onClick={onSaveSetup}
                disabled={busy !== null}
                data-testid="save-setup-button"
              >
                {busy === "setup" ? "Saving…" : "Save setup"}
              </button>
              <a
                className="vb-btn"
                href={`/orgs/${slug}`}
                style={{ textDecoration: "none" }}
              >
                Back to dashboard
              </a>
            </div>
          </>
        )}
      </section>
    </>
  );
}

function QuestionField({
  question,
  value,
  onChange,
  rows,
  onRowsChange,
  csvText,
  onCsvTextChange,
  onCsvError,
}: {
  question: SetupQuestion;
  value: unknown;
  onChange: (value: unknown) => void;
  rows: Array<Record<string, unknown>>;
  onRowsChange: (
    updater: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>
  ) => void;
  csvText: string;
  onCsvTextChange: (text: string) => void;
  onCsvError: (message: string) => void;
}) {
  if (question.type === "table") {
    return (
      <TableQuestionField
        question={question}
        rows={rows}
        onRowsChange={onRowsChange}
        csvText={csvText}
        onCsvTextChange={onCsvTextChange}
        onCsvError={onCsvError}
      />
    );
  }

  const label = (
    <>
      {question.label}
      {question.required ? <span style={{ color: "#b91c1c" }}> *</span> : null}
      {question.key ? (
        <span style={{ color: "#5b6577", fontSize: 12 }}> · {question.key}</span>
      ) : null}
    </>
  );

  if (question.type === "boolean") {
    return (
      <label
        style={{ ...fieldStyle, marginBottom: 10, flexDirection: "row", alignItems: "center" }}
        data-testid={`question-${question.key}`}
      >
        <input
          type="checkbox"
          checked={Boolean(value ?? question.default)}
          onChange={(e) => onChange(e.target.checked)}
        />
        {label}
        {question.help ? (
          <span style={{ color: "#5b6577", fontSize: 12 }}> — {question.help}</span>
        ) : null}
      </label>
    );
  }

  const stringValue =
    value === undefined || value === null
      ? question.default !== undefined
        ? String(question.default)
        : ""
      : String(value);

  return (
    <label style={{ ...fieldStyle, marginBottom: 10 }} data-testid={`question-${question.key}`}>
      {label}
      {question.type === "long_text" ? (
        <textarea
          style={{ ...inputStyle, minHeight: 72 }}
          value={stringValue}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : question.type === "select" ? (
        <select
          style={inputStyle}
          value={stringValue}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">— select —</option>
          {(question.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : (
        <input
          style={inputStyle}
          type={
            question.type === "number"
              ? "number"
              : question.type === "date"
                ? "date"
                : "text"
          }
          value={stringValue}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {question.help ? (
        <span style={{ color: "#5b6577", fontSize: 12 }}>{question.help}</span>
      ) : null}
    </label>
  );
}

function TableQuestionField({
  question,
  rows,
  onRowsChange,
  csvText,
  onCsvTextChange,
  onCsvError,
}: {
  question: SetupTableQuestion;
  rows: Array<Record<string, unknown>>;
  onRowsChange: (
    updater: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>
  ) => void;
  csvText: string;
  onCsvTextChange: (text: string) => void;
  onCsvError: (message: string) => void;
}) {
  function updateCell(rowIndex: number, columnKey: string, value: unknown): void {
    onRowsChange((current) =>
      current.map((row, i) => (i === rowIndex ? { ...row, [columnKey]: value } : row))
    );
  }

  return (
    <div style={{ marginBottom: 14 }} data-testid={`question-${question.key}`}>
      <div style={{ fontSize: 14, marginBottom: 6 }}>
        <strong>{question.label}</strong>
        {question.required ? <span style={{ color: "#b91c1c" }}> *</span> : null}
        <span style={{ color: "#5b6577", fontSize: 12 }}>
          {" "}
          · {question.key} → entity <code>{question.entity}</code>
        </span>
        {question.help ? (
          <div style={{ color: "#5b6577", fontSize: 12 }}>{question.help}</div>
        ) : null}
      </div>
      <div style={{ overflowX: "auto" }}>
        <table className="vb-table">
          <thead>
            <tr>
              {question.columns.map((col) => (
                <th key={col.key}>
                  {col.label}
                  {col.required ? <span style={{ color: "#b91c1c" }}> *</span> : null}
              </th>
              ))}
              <th style={{ width: 70 }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={question.columns.length + 1} style={{ color: "#5b6577" }}>
                  No rows yet — add a row or import CSV below.
                </td>
              </tr>
            ) : (
              rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {question.columns.map((col) => {
                    const cell = row[col.key];
                    const str = cell === undefined || cell === null ? "" : String(cell);
                    return (
                      <td key={col.key}>
                        {col.type === "select" ? (
                          <select
                            style={{ ...inputStyle, width: "100%" }}
                            value={str}
                            onChange={(e) => updateCell(rowIndex, col.key, e.target.value)}
                          >
                            <option value="">—</option>
                            {(col.options ?? []).map((option) => (
                              <option key={option} value={option}>
                                {option}
                              </option>
                            ))}
                          </select>
                        ) : col.type === "boolean" ? (
                          <input
                            type="checkbox"
                            checked={str === "true" || cell === true}
                            onChange={(e) => updateCell(rowIndex, col.key, e.target.checked)}
                          />
                        ) : (
                          <input
                            style={{ ...inputStyle, width: "100%", minWidth: 90 }}
                            type={
                              col.type === "number" || col.type === "currency"
                                ? "number"
                                : col.type === "date"
                                  ? "date"
                                  : col.type === "datetime"
                                    ? "datetime-local"
                                    : "text"
                            }
                            value={str}
                            onChange={(e) => updateCell(rowIndex, col.key, e.target.value)}
                          />
                        )}
                      </td>
                    );
                  })}
                  <td>
                    <button
                      className="vb-btn"
                      type="button"
                      onClick={() =>
                        onRowsChange((current) => current.filter((_, i) => i !== rowIndex))
                      }
                      data-testid={`remove-row-${question.key}-${rowIndex}`}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <div className="vb-btn-row" style={{ marginTop: 8 }}>
        <button
          className="vb-btn"
          type="button"
          onClick={() => onRowsChange((current) => [...current, {}])}
          data-testid={`add-row-${question.key}`}
        >
          Add row
        </button>
        <button
          className="vb-btn"
          type="button"
          onClick={() => onCsvTextChange(tableRowsToCsv(question, rows))}
          data-testid={`export-csv-${question.key}`}
        >
          Export CSV
        </button>
        <button
          className="vb-btn"
          type="button"
          onClick={() => {
            const result = importTableCsv(question, csvText);
            if (!result.ok) {
              onCsvError(result.error);
              return;
            }
            onRowsChange(() => result.rows);
          }}
          data-testid={`import-csv-${question.key}`}
        >
          Import CSV
        </button>
      </div>
      <label style={{ ...fieldStyle, marginTop: 8 }}>
        CSV paste (import / export)
        <textarea
          style={{
            ...inputStyle,
            minHeight: 64,
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            fontSize: 12,
          }}
          value={csvText}
          onChange={(e) => onCsvTextChange(e.target.value)}
          placeholder="Title,Status,Due date&#10;First item,active,2026-01-10"
          data-testid={`csv-${question.key}`}
        />
      </label>
    </div>
  );
}
