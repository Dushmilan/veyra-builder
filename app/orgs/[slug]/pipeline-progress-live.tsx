"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { PipelineProgress } from "../../../lib/pipeline-progress";
import { PipelineProgressView } from "./pipeline-progress-view";

/**
 * Live polling wrapper around the pipeline diagnostics view (issue #5).
 * Polls the existing `/api/orgs/[slug]/status` route while the page is open
 * so stage/attempt, last activity, elapsed-vs-timeout, pause reason,
 * candidate state and resume state refresh without a manual reload. When the
 * iteration identity/status/stage changes, refreshes the server page so the
 * stage table and operator action buttons stay in sync too.
 */

interface StatusResponse {
  iteration?: {
    id: number;
    status: string;
    phase: string | null;
    attempt: number;
    progress?: PipelineProgress;
  } | null;
}

function signature(parts: {
  iterationId: number | null;
  status: string | null;
  stage: string | null;
  attempt: number | null;
}): string {
  return [parts.iterationId ?? "", parts.status ?? "", parts.stage ?? "", parts.attempt ?? ""].join("|");
}

export function PipelineProgressLive({
  slug,
  initialProgress,
  initialIterationId,
  initialStatus,
  initialStage,
  initialAttempt,
  pollMs = 2000,
}: {
  slug: string;
  initialProgress: PipelineProgress;
  initialIterationId: number | null;
  initialStatus: string | null;
  initialStage: string | null;
  initialAttempt: number | null;
  pollMs?: number;
}) {
  const router = useRouter();
  const [progress, setProgress] = useState(initialProgress);
  const signatureRef = useRef(
    signature({
      iterationId: initialIterationId,
      status: initialStatus,
      stage: initialStage,
      attempt: initialAttempt,
    })
  );

  useEffect(() => {
    setProgress(initialProgress);
  }, [initialProgress]);

  useEffect(() => {
    let cancelled = false;
    const poll = async (): Promise<void> => {
      try {
        const res = await fetch(`/api/orgs/${encodeURIComponent(slug)}/status`, {
          cache: "no-store",
        });
        if (!res.ok) return;
        const data = (await res.json()) as StatusResponse;
        if (cancelled) return;
        if (data.iteration?.progress) setProgress(data.iteration.progress);
        const iteration = data.iteration ?? null;
        const nextSignature = signature({
          iterationId: iteration?.id ?? null,
          status: iteration?.status ?? null,
          stage: iteration?.phase ?? null,
          attempt: iteration?.attempt ?? null,
        });
        if (nextSignature !== signatureRef.current) {
          signatureRef.current = nextSignature;
          router.refresh();
        }
      } catch {
        // Transient poll failures leave the last rendered diagnostics in place.
      }
    };
    const timer = setInterval(() => {
      void poll();
    }, pollMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [slug, pollMs, router]);

  return (
    <div>
      <PipelineProgressView progress={progress} />
      <p style={{ margin: "6px 0 0", fontSize: 12, color: "#5b6577" }}>
        Live diagnostics refresh every {Math.round(pollMs / 1000)}s while this page is open.
      </p>
    </div>
  );
}
