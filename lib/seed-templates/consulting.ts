import type { BusinessProfile, SeedTemplate } from "./types";

export { type BusinessProfile, type SeedTemplate } from "./types";

/** Example onboarding profile used by tests and the Builder UI. */
export const consultingProfile: BusinessProfile = {
  businessName: "Acme Consulting",
  businessType: "consulting",
  tagline: "Operations transformation for mid-market firms",
};

export const consultingTemplate: SeedTemplate = {
  key: "consulting",
  displayName: "Consulting",
  clientNoun: "client",
  projectNoun: "engagement",
  team: ["Ava Stone", "Liam Park", "Maya Chen", "Noah Reyes"],
  clients: [
    "Northwind Traders",
    "Globex Corp",
    "Initech LLC",
    "Umbrella Health",
    "Stark Logistics",
  ],
  // Rotated per client so every engagement list reads differently.
  projectTasks: [
    "Discovery workshops",
    "Current-state audit",
    "Stakeholder interviews",
    "Solution blueprint",
    "Implementation sprint 1",
    "Implementation sprint 2",
    "Change-readiness review",
    "Pilot rollout",
    "Handover and training",
    "Outcomes report",
  ],
  tasksPerClient: 6,
  operationsLists: [
    {
      name: "Billing & Invoices",
      domain: "billing",
      tasks: [
        "Invoice retainer — discovery phase",
        "Invoice milestone — blueprint sign-off",
        "Invoice milestone — pilot rollout",
        "Chase overdue invoice reminders",
      ],
    },
    {
      name: "Team & Hiring",
      domain: "internal",
      tasks: [
        "Screen senior consultant pipeline",
        "Plan quarterly offsite",
        "Renew contractor agreements",
      ],
    },
  ],
  spaces: { work: "Client Engagements", operations: "Internal Operations" },
  blueprintName: "Client onboarding",
};
