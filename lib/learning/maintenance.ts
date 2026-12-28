import { analyzePendingExperiences, extractLessons, type ExtractedLesson } from "./analyzer";
import { isLearningEnabled } from "./experience";
import { exportLearningSnapshotFileBestEffort } from "./persistence";

/**
 * Deterministic post-run learning maintenance.
 *
 * Analysis and lesson extraction are token-free and best-effort; they never
 * alter agent execution. Evaluation and strategy promotion remain explicit
 * operator actions (see scripts/learning.ts).
 */

export interface LearningMaintenanceOptions {
  minFailureOccurrences?: number;
  minSuccessOccurrences?: number;
  limit?: number;
}

export interface LearningMaintenanceResult {
  analyzed: number;
  lessons: ExtractedLesson[];
}

export function isLearningMaintenanceEnabled(env: Partial<NodeJS.ProcessEnv> = process.env): boolean {
  if (!isLearningEnabled(env)) return false;
  const raw = String(env.BUILDER_LEARNING_MAINTENANCE ?? "").trim().toLowerCase();
  return !(raw === "0" || raw === "off" || raw === "false" || raw === "disabled");
}

export function runLearningMaintenance(opts: LearningMaintenanceOptions = {}): LearningMaintenanceResult {
  if (!isLearningMaintenanceEnabled()) return { analyzed: 0, lessons: [] };
  const analyses = analyzePendingExperiences(opts.limit ?? 500);
  const lessons = extractLessons(opts);
  return { analyzed: analyses.length, lessons };
}

export function runLearningMaintenanceBestEffort(opts: LearningMaintenanceOptions = {}): LearningMaintenanceResult | null {
  try {
    return runLearningMaintenance(opts);
  } catch {
    return null;
  }
}

export interface FinalizeLearningResult {
  maintenance: LearningMaintenanceResult | null;
  exported: boolean;
}

/**
 * Run deterministic maintenance and, when a snapshot path is configured,
 * persist portable learning state for the next run. All failures are swallowed.
 */
export function finalizeLearningBestEffort(opts: { statePath?: string | null } = {}): FinalizeLearningResult {
  const maintenance = runLearningMaintenanceBestEffort();
  let exported = false;
  if (opts.statePath) {
    exported = exportLearningSnapshotFileBestEffort(opts.statePath);
  }
  return { maintenance, exported };
}
