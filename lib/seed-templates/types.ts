/** Shared shapes for the profile-driven preview seed templates. */

export type BusinessType = "consulting" | "agency" | "services";

/** Minimal onboarding business profile consumed by the seed generator. */
export interface BusinessProfile {
  businessName: string;
  businessType: BusinessType;
  tagline?: string;
}

/** A non-client operational list (billing, hiring, pipeline, ...). */
export interface OperationsListSpec {
  name: string;
  /** "billing" lists feed counts.invoices; everything else is "internal". */
  domain: "billing" | "internal";
  tasks: string[];
}

/**
 * Deterministic content bank for one business vertical. The generator
 * rotates `projectTasks` across `clients` so the same profile always
 * yields the same rows; nothing is copied from production data.
 */
export interface SeedTemplate {
  key: BusinessType;
  displayName: string;
  /** Domain noun for a customer row, e.g. "client" | "brand" | "customer". */
  clientNoun: string;
  /** Domain noun for a unit of work, e.g. "engagement" | "campaign" | "job". */
  projectNoun: string;
  /** Full names; first entry becomes the org owner. */
  team: string[];
  /** One list per entry is seeded in the work space. */
  clients: string[];
  /** Rotated across clients to title project tasks. */
  projectTasks: string[];
  tasksPerClient: number;
  operationsLists: OperationsListSpec[];
  spaces: { work: string; operations: string };
  /** Name of the reusable blueprint snapshot row. */
  blueprintName: string;
}
