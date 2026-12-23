import type {
  RequirementClarification,
  RequirementSource,
  RequirementStatement,
  StructuredRequirement,
} from "./requirements";

/**
 * Read-only view helpers for rendering a structured requirement on customer
 * and operator pages. Labels are plain language; the underlying `source`
 * value is never relabeled into something stronger than what it means
 * (an inferred statement stays "inferred", a baseline one stays "existing
 * app", only customer answers are "confirmed").
 */

export const REQUIREMENT_SOURCE_LABELS: Record<RequirementSource, string> = {
  explicit: "stated by you",
  inferred: "inferred from context",
  baseline: "existing app",
  unresolved: "unresolved",
  confirmed: "confirmed by you",
};

export interface RequirementViewSection {
  key: string;
  label: string;
  statements: RequirementStatement[];
}

/** Non-empty statement groups in a stable reading order. */
export function requirementSections(requirement: StructuredRequirement): RequirementViewSection[] {
  const sections: RequirementViewSection[] = [
    { key: "intent", label: "Intent", statements: requirement.intent },
    { key: "businessContext", label: "Business context", statements: requirement.businessContext },
    { key: "expectedBehavior", label: "Expected behavior", statements: requirement.expectedBehavior },
    { key: "scope.pages", label: "Pages in scope", statements: requirement.scope.pages },
    { key: "scope.entities", label: "Entities in scope", statements: requirement.scope.entities },
    { key: "scope.workflows", label: "Workflows in scope", statements: requirement.scope.workflows },
    { key: "constraints", label: "Constraints", statements: requirement.constraints },
    { key: "acceptanceCriteria", label: "Acceptance criteria", statements: requirement.acceptanceCriteria },
  ];
  return sections.filter((section) => section.statements.length > 0);
}

export interface RequirementClarificationGroups {
  openBlocking: RequirementClarification[];
  openOptional: RequirementClarification[];
  answered: RequirementClarification[];
}

/** Split clarifications for rendering: blocking open first, optional open next, answered last. */
export function clarificationGroups(
  requirement: StructuredRequirement
): RequirementClarificationGroups {
  const open = requirement.clarifications.filter((c) => c.status === "open");
  return {
    openBlocking: open.filter((c) => c.blocking),
    openOptional: open.filter((c) => !c.blocking),
    answered: requirement.clarifications.filter((c) => c.status === "answered"),
  };
}
