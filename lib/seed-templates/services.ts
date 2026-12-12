import type { BusinessProfile, SeedTemplate } from "./types";

export { type BusinessProfile, type SeedTemplate } from "./types";

/** Example onboarding profile used by tests and the Builder UI. */
export const servicesProfile: BusinessProfile = {
  businessName: "Harborline Services",
  businessType: "services",
  tagline: "Home services crew for the metro area",
};

export const servicesTemplate: SeedTemplate = {
  key: "services",
  displayName: "Services",
  clientNoun: "customer",
  projectNoun: "job",
  team: ["Rosa Diaz", "Eddie Marsh", "Tara Quinn", "Dev Shah", "Ana Ruiz"],
  clients: [
    "Maple Street Dental",
    "Cedar Grove School",
    "Bayview Gym",
    "Old Mill Bakery",
    "Hilltop Clinic",
  ],
  projectTasks: [
    "Site visit and estimate",
    "Quote sent",
    "Parts ordered",
    "Job scheduled",
    "On-site service",
    "Quality walkthrough",
    "Follow-up call",
    "Review request",
  ],
  tasksPerClient: 6,
  operationsLists: [
    {
      name: "Billing & Invoices",
      domain: "billing",
      tasks: [
        "Invoice batch — weekly jobs",
        "Invoice parts reimbursement",
        "Chase overdue invoice reminders",
        "Reconcile monthly payouts",
      ],
    },
    {
      name: "Crew Scheduling",
      domain: "internal",
      tasks: [
        "Assign next-week routes",
        "Van maintenance check",
        "Safety refresher session",
      ],
    },
  ],
  spaces: { work: "Service Jobs", operations: "Back Office" },
  blueprintName: "Recurring service plan",
};
