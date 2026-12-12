import type { BusinessProfile, SeedTemplate } from "./types";

export { type BusinessProfile, type SeedTemplate } from "./types";

/** Example onboarding profile used by tests and the Builder UI. */
export const agencyProfile: BusinessProfile = {
  businessName: "Brightbird Studio",
  businessType: "agency",
  tagline: "Brand and campaign studio for consumer startups",
};

export const agencyTemplate: SeedTemplate = {
  key: "agency",
  displayName: "Agency",
  clientNoun: "brand",
  projectNoun: "campaign",
  team: ["June Park", "Theo Alvarez", "Priya Nair", "Sam Okafor"],
  clients: [
    "Fern Coffee",
    "Loop Athletics",
    "Copperline Denim",
    "Juniper Skincare",
  ],
  projectTasks: [
    "Creative kickoff",
    "Moodboards and references",
    "Concept routes v1",
    "Client review and feedback",
    "Design system lock",
    "Copy deck draft",
    "Asset production",
    "Launch QA and delivery",
  ],
  tasksPerClient: 6,
  operationsLists: [
    {
      name: "Billing & Invoices",
      domain: "billing",
      tasks: [
        "Invoice retainer — creative services",
        "Invoice milestone — concept approval",
        "Invoice final delivery",
      ],
    },
    {
      name: "New Business",
      domain: "internal",
      tasks: [
        "Draft proposal for inbound lead",
        "Portfolio site refresh",
        "Case study write-up",
      ],
    },
  ],
  spaces: { work: "Brand Campaigns", operations: "Studio Operations" },
  blueprintName: "Campaign launch",
};
