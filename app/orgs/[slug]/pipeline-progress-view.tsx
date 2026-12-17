import type { PipelineProgress } from "../../../lib/pipeline-progress";

/**
 * Presentational live pipeline diagnostics (issue #5). Kept free of
 * "use client" so the server page renders it directly for SSR and tests;
 * the client poller (`PipelineProgressLive`) wraps it for live updates.
 */

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe}ms`;
  const totalSeconds = Math.floor(safe / 1000);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  if (hours > 0) {
    return `${hours}h ${minutes}m${seconds ? ` ${seconds}s` : ""}`;
  }
  if (totalMinutes > 0) {
    return `${totalMinutes}m${seconds ? ` ${seconds}s` : ""}`;
  }
  return `${totalSeconds}s`;
}

function timingSummary(progress: PipelineProgress): string {
  const elapsed = formatDuration(progress.elapsedMs);
  if (progress.timeoutMs === null) {
    return `${elapsed} elapsed · no timeout budget for this stage`;
  }
  const budget = formatDuration(progress.timeoutMs);
  if (progress.remainingMs === null) {
    return `${elapsed} elapsed / ${budget} timeout`;
  }
  if (progress.remainingMs < 0) {
    return `${elapsed} elapsed / ${budget} timeout · over budget by ${formatDuration(-progress.remainingMs)}`;
  }
  return `${elapsed} elapsed / ${budget} timeout · ${formatDuration(progress.remainingMs)} remaining`;
}

function pauseSummary(progress: PipelineProgress): string {
  const pause = progress.pause;
  if (!pause.paused) return "Not paused";
  const where = pause.stage ? ` at ${pause.stage}` : "";
  const reason = pause.reason ? ` [${pause.reason}]` : "";
  const detail = pause.detail ? ` — ${pause.detail}` : "";
  return `${pause.label ?? "Paused"}${where}${reason}${detail}`;
}

function resumeSummary(progress: PipelineProgress): string {
  const resume = progress.resume;
  if (resume.available) return `${resume.label} — resume action available`;
  return `Resume unavailable — ${resume.blockedReason ?? resume.label}`;
}

const rowStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(120px, 160px) 1fr",
  gap: 8,
  padding: "4px 0",
  fontSize: 14,
};

const dtStyle: React.CSSProperties = {
  color: "#5b6577",
  fontWeight: 600,
};

const ddStyle: React.CSSProperties = { margin: 0 };

export function PipelineProgressView({ progress }: { progress: PipelineProgress }) {
  const stage =
    progress.currentStage === null
      ? "—"
      : `${progress.currentStage}${progress.stageStatus ? ` (${progress.stageStatus})` : ""}`;
  return (
    <div
      data-testid="pipeline-progress"
      data-status={progress.pause.paused ? "paused" : progress.resume.available ? "resumable" : "active"}
      style={{
        marginTop: 12,
        padding: 12,
        border: "1px solid var(--line)",
        borderRadius: 8,
        background: "#f8fafc",
      }}
    >
      <dl style={{ margin: 0 }}>
        <div style={rowStyle}>
          <dt style={dtStyle}>Current stage</dt>
          <dd style={ddStyle} data-testid="progress-current-stage">
            {stage} · attempt {progress.attempt}
          </dd>
        </div>
        <div style={rowStyle}>
          <dt style={dtStyle}>Last activity</dt>
          <dd style={ddStyle} data-testid="progress-last-activity">
            {progress.lastActivityAt ?? "—"}
            {progress.lastActivityAt && progress.lastActivitySource
              ? ` (${progress.lastActivitySource})`
              : ""}
          </dd>
        </div>
        <div style={rowStyle}>
          <dt style={dtStyle}>Elapsed / timeout</dt>
          <dd
            style={{
              ...ddStyle,
              color: progress.timeoutExceeded ? "#b91c1c" : undefined,
            }}
            data-testid="progress-timing"
          >
            {timingSummary(progress)}
            {progress.timeoutAt ? ` · deadline ${progress.timeoutAt}` : ""}
          </dd>
        </div>
        <div style={rowStyle}>
          <dt style={dtStyle}>Pause reason</dt>
          <dd
            style={{
              ...ddStyle,
              color: progress.pause.paused ? "#b91c1c" : undefined,
            }}
            data-testid="progress-pause"
            data-reason={progress.pause.reason ?? ""}
          >
            {pauseSummary(progress)}
          </dd>
        </div>
        <div style={rowStyle}>
          <dt style={dtStyle}>Candidate version</dt>
          <dd style={ddStyle} data-testid="progress-candidate">
            {progress.candidate.label}
          </dd>
        </div>
        <div style={rowStyle}>
          <dt style={dtStyle}>Resume state</dt>
          <dd
            style={{
              ...ddStyle,
              color: progress.resume.available ? "#15803d" : undefined,
            }}
            data-testid="progress-resume"
          >
            {resumeSummary(progress)}
          </dd>
        </div>
      </dl>
      {progress.agent.runId !== null ? (
        <p
          style={{ margin: "8px 0 0", fontSize: 12, color: "#5b6577" }}
          data-testid="progress-agent"
        >
          Agent run #{progress.agent.runId}
          {progress.agent.stage ? ` · ${progress.agent.stage}` : ""}
          {progress.agent.model ? ` · ${progress.agent.model}` : ""}
          {progress.agent.status ? ` · ${progress.agent.status}` : ""}
          {progress.agent.toolCalls !== null ? ` · ${progress.agent.toolCalls} tool calls` : ""}
          {progress.agent.editCalls !== null ? ` · ${progress.agent.editCalls} edits` : ""}
        </p>
      ) : null}
    </div>
  );
}
