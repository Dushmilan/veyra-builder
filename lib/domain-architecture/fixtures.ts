import { BASELINE_CAPABILITY_CATALOGUE } from "./catalogue";
import type {
  CapabilityDisposition,
  CapabilityMapping,
  CapabilityMappingEntry,
  ImplementationDestination,
  NewCapabilityDescription,
} from "./capability-mapping";
import {
  DOMAIN_MODEL_SCHEMA,
  DOMAIN_MODEL_VERSION,
  type DomainCapability,
  type DomainContext,
  type DomainEntity,
  type DomainEntityOwnership,
  type DomainField,
  type DomainModel,
  type DomainPriority,
  type DomainProvenance,
  type DomainRequirement,
  type DomainRole,
  type DomainRule,
  type DomainWorkflow,
  type UnresolvedDecision,
} from "./domain-model";
import type {
  UiDashboard,
  UiNavigationItem,
  UiPage,
  UiRoleExperience,
  UiSection,
  UiSpec,
} from "./ui-spec";
import { UI_SPEC_SCHEMA, UI_SPEC_VERSION } from "./ui-spec";
import { CAPABILITY_MAPPING_SCHEMA, CAPABILITY_MAPPING_VERSION } from "./capability-mapping";

/**
 * Frozen business fixtures used by tests and evaluation examples. They are
 * authored from business descriptions only (never from baseline features) and
 * intentionally differ in entities, workflows, roles and UI architecture.
 */

function prov(reqRefs: string[], source: DomainProvenance["source"] = "customer_stated"): DomainProvenance {
  return { source, requirementRefs: reqRefs };
}

function ownership(
  ownerContext: string,
  readableBy: string[],
  writableBy: string[],
  opts: {
    createdByWorkflows?: string[];
    transitionedByWorkflows?: string[];
    invariants?: string[];
    exposedVia: string;
  }
): DomainEntityOwnership {
  return {
    ownerContext,
    readableBy,
    writableBy,
    createdByWorkflows: opts.createdByWorkflows ?? [],
    transitionedByWorkflows: opts.transitionedByWorkflows ?? [],
    invariants: opts.invariants ?? [],
    exposedVia: opts.exposedVia,
  };
}

interface BundleInput {
  business: { name: string; description: string; domain: string };
  requirements: Array<[string, string, DomainPriority?]>;
  contexts: Array<[string, string, string]>;
  capabilities: Array<{
    id: string;
    name: string;
    description: string;
    context: string;
    reqRefs: string[];
    priority?: DomainPriority;
    source?: DomainProvenance["source"];
  }>;
  entities: Array<{
    id: string;
    name: string;
    description: string;
    context: string;
    fields: DomainField[];
    ownership: DomainEntityOwnership;
    reqRefs: string[];
  }>;
  workflows: Array<{
    id: string;
    name: string;
    entity: string;
    context: string;
    initial: string;
    states: Array<[string, string, DomainWorkflow["states"][number]["category"]]>;
    transitions: Array<[string, string, string[]?]>;
    capabilities: string[];
    reqRefs: string[];
  }>;
  roles: Array<{
    id: string;
    name: string;
    description: string;
    capabilities: string[];
    platformRole?: DomainRole["platformRole"];
    reqRefs: string[];
  }>;
  rules: Array<{
    id: string;
    name: string;
    description: string;
    entity?: string;
    context?: string;
    capability?: string;
    invariant?: string;
    reqRefs: string[];
  }>;
  unresolvedDecisions?: UnresolvedDecision[];
}

function makeDomain(input: BundleInput): DomainModel {
  const requirements: DomainRequirement[] = input.requirements.map(([id, statement, priority]) => ({
    id,
    statement,
    priority: priority ?? "must",
  }));
  const contexts: DomainContext[] = input.contexts.map(([id, name, description]) => ({
    id,
    name,
    description,
  }));
  const capabilities: DomainCapability[] = input.capabilities.map((cap) => ({
    id: cap.id,
    name: cap.name,
    description: cap.description,
    context: cap.context,
    priority: cap.priority ?? "must",
    provenance: prov(cap.reqRefs, cap.source ?? "customer_stated"),
  }));
  const entities: DomainEntity[] = input.entities.map((entity) => ({
    id: entity.id,
    name: entity.name,
    description: entity.description,
    context: entity.context,
    fields: entity.fields,
    ownership: entity.ownership,
    provenance: prov(entity.reqRefs),
  }));
  const workflows: DomainWorkflow[] = input.workflows.map((wf) => ({
    id: wf.id,
    name: wf.name,
    entity: wf.entity,
    context: wf.context,
    initial: wf.initial,
    states: wf.states.map(([key, label, category]) => ({ key, label, category })),
    transitions: wf.transitions.map(([from, to, roles]) => ({
      from,
      to,
      ...(roles && roles.length > 0 ? { roles } : {}),
    })),
    capabilities: wf.capabilities,
    provenance: prov(wf.reqRefs),
  }));
  const roles: DomainRole[] = input.roles.map((role) => ({
    id: role.id,
    name: role.name,
    description: role.description,
    capabilities: role.capabilities,
    ...(role.platformRole ? { platformRole: role.platformRole } : {}),
    provenance: prov(role.reqRefs),
  }));
  const rules: DomainRule[] = input.rules.map((rule) => ({
    id: rule.id,
    name: rule.name,
    description: rule.description,
    ...(rule.entity ? { entity: rule.entity } : {}),
    ...(rule.context ? { context: rule.context } : {}),
    ...(rule.capability ? { capability: rule.capability } : {}),
    ...(rule.invariant ? { invariant: rule.invariant } : {}),
    provenance: prov(rule.reqRefs),
  }));
  return {
    owner: "pipeline",
    schema: DOMAIN_MODEL_SCHEMA,
    domainModelVersion: DOMAIN_MODEL_VERSION,
    business: input.business,
    requirements,
    contexts,
    capabilities,
    entities,
    workflows,
    roles,
    rules,
    ...(input.unresolvedDecisions ? { unresolvedDecisions: input.unresolvedDecisions } : {}),
  };
}

function makeMapping(
  domain: DomainModel,
  entries: Array<{
    capabilityId: string;
    disposition: CapabilityDisposition;
    baselineCapabilities?: string[];
    newCapability?: NewCapabilityDescription;
    destination: ImplementationDestination;
    rationale: string;
    requirementRefs?: string[];
    reuseLimitationsAcknowledged?: boolean;
    protectedApprovalRef?: string;
  }>
): CapabilityMapping {
  const mappings: CapabilityMappingEntry[] = entries.map((entry) => ({
    id: `map-${entry.capabilityId}`,
    capabilityId: entry.capabilityId,
    disposition: entry.disposition,
    baselineCapabilities: entry.baselineCapabilities ?? [],
    ...(entry.newCapability ? { newCapability: entry.newCapability } : {}),
    destination: entry.destination,
    rationale: entry.rationale,
    requirementRefs:
      entry.requirementRefs ??
      domain.capabilities.find((cap) => cap.id === entry.capabilityId)?.provenance
        .requirementRefs ??
      [],
    ...(entry.reuseLimitationsAcknowledged !== undefined
      ? { reuseLimitationsAcknowledged: entry.reuseLimitationsAcknowledged }
      : {}),
    ...(entry.protectedApprovalRef ? { protectedApprovalRef: entry.protectedApprovalRef } : {}),
  }));
  return {
    owner: "pipeline",
    schema: CAPABILITY_MAPPING_SCHEMA,
    mappingVersion: CAPABILITY_MAPPING_VERSION,
    baselineSha: BASELINE_CAPABILITY_CATALOGUE.baselineSha,
    catalogueVersion: BASELINE_CAPABILITY_CATALOGUE.catalogueVersion,
    mappings,
  };
}

function nav(
  id: string,
  label: string,
  type: UiNavigationItem["target"]["type"],
  targetId: string,
  capability?: string
): UiNavigationItem {
  return { id, label, target: { type, id: targetId }, ...(capability ? { capability } : {}) };
}

function section(input: {
  id: string;
  title?: string;
  component: string;
  source: string;
  capability?: string;
  entity?: string;
  fields?: string[];
  dataAccess?: UiSection["dataAccess"];
  roles?: string[];
  card?: UiSection["card"];
}): UiSection {
  return {
    id: input.id,
    ...(input.title ? { title: input.title } : {}),
    component: input.component,
    source: input.source,
    ...(input.capability ? { capability: input.capability } : {}),
    ...(input.entity ? { entity: input.entity } : {}),
    ...(input.fields ? { fields: input.fields } : {}),
    ...(input.dataAccess ? { dataAccess: input.dataAccess } : {}),
    ...(input.roles ? { roles: input.roles } : {}),
    ...(input.card ? { card: input.card } : {}),
  };
}

function makeUiSpec(input: {
  application: { name: string; purpose: string };
  navigation: UiNavigationItem[];
  pages: UiPage[];
  dashboards?: UiDashboard[];
  roleExperiences: UiRoleExperience[];
  accessibility?: string[];
}): UiSpec {
  return {
    owner: "pipeline",
    schema: UI_SPEC_SCHEMA,
    uiSpecVersion: UI_SPEC_VERSION,
    application: input.application,
    navigation: input.navigation,
    dashboards: input.dashboards ?? [],
    pages: input.pages,
    roleExperiences: input.roleExperiences,
    accessibility: {
      requirements: input.accessibility ?? [
        "contrast_aa",
        "keyboard_operable",
        "form_labels",
        "semantic_headings",
      ],
    },
  };
}

export interface DomainArchitectureFixture {
  id: string;
  domain: DomainModel;
  capabilityMapping: CapabilityMapping;
  uiSpec: UiSpec;
}

// ---------------------------------------------------------------------------
// Fixture 1 — Copper Kettle Wholesale Distribution
// ---------------------------------------------------------------------------

const wholesaleDomain = makeDomain({
  business: {
    name: "Copper Kettle Wholesale",
    description:
      "Wholesale coffee distributor managing product stock, supplier purchase orders, customer sales orders and reorder thresholds.",
    domain: "Wholesale distribution",
  },
  requirements: [
    ["req-stock-visibility", "Operators must identify products at or below their reorder threshold.", "must"],
    ["req-purchase-orders", "Purchasing staff must track supplier purchase orders from draft to received.", "must"],
    ["req-sales-orders", "Sales coordinators must process wholesale customer orders through fulfilment.", "must"],
    ["req-supplier-catalog", "Purchasing staff must maintain supplier contacts and active status.", "must"],
    ["req-role-views", "Warehouse managers, purchasing staff, sales coordinators and owners need role-specific operational views.", "should"],
  ],
  contexts: [
    ["inventory", "Inventory", "Stock levels, movements and replenishment."],
    ["purchasing", "Purchasing", "Supplier records and purchase orders."],
    ["sales", "Sales", "Wholesale customer sales orders."],
  ],
  capabilities: [
    { id: "cap-inventory-health", name: "Inventory health", description: "Monitor product stock levels and stock movements.", context: "inventory", reqRefs: ["req-stock-visibility"] },
    { id: "cap-low-stock-alert", name: "Low stock reorder alerting", description: "Identify products at or below the reorder threshold and surface reorder actions.", context: "inventory", reqRefs: ["req-stock-visibility"] },
    { id: "cap-purchase-orders", name: "Purchase order management", description: "Create, order and receive supplier purchase orders.", context: "purchasing", reqRefs: ["req-purchase-orders"] },
    { id: "cap-supplier-management", name: "Supplier management", description: "Maintain supplier contact details and active status.", context: "purchasing", reqRefs: ["req-supplier-catalog"] },
    { id: "cap-purchase-documents", name: "Purchase document attachments", description: "Attach supplier invoices and receiving documents to purchase orders.", context: "purchasing", reqRefs: ["req-purchase-orders"], priority: "should" },
    { id: "cap-sales-orders", name: "Sales order processing", description: "Capture and fulfil wholesale customer sales orders.", context: "sales", reqRefs: ["req-sales-orders"] },
  ],
  entities: [
    {
      id: "product",
      name: "Product",
      description: "Wholesale coffee product with stock level and reorder threshold.",
      context: "inventory",
      fields: [
        { key: "sku", label: "SKU", type: "text", required: true },
        { key: "name", label: "Product name", type: "text", required: true },
        { key: "stock_level", label: "Stock level", type: "number", required: true },
        { key: "reorder_threshold", label: "Reorder threshold", type: "number", required: true },
        { key: "unit_price", label: "Unit price", type: "currency", required: true },
        { key: "active", label: "Active", type: "boolean" },
      ],
      ownership: ownership("inventory", ["inventory", "purchasing", "sales"], ["inventory"], {
        invariants: ["stock_level must never be negative"],
        exposedVia: "Inventory service over /api/orgs/{orgId}/inventory/products",
      }),
      reqRefs: ["req-stock-visibility"],
    },
    {
      id: "stock_movement",
      name: "Stock movement",
      description: "Audit record of stock receipts, shipments and adjustments.",
      context: "inventory",
      fields: [
        { key: "product", label: "Product", type: "relation", relationTo: "product", required: true },
        { key: "movement_type", label: "Movement type", type: "select", required: true, options: ["receipt", "shipment", "adjustment"] },
        { key: "quantity", label: "Quantity", type: "number", required: true },
        { key: "occurred_at", label: "Occurred at", type: "datetime", required: true },
      ],
      ownership: ownership("inventory", ["inventory", "purchasing"], ["inventory"], {
        invariants: ["movement quantity is non-zero"],
        exposedVia: "Inventory service over /api/orgs/{orgId}/inventory/movements",
      }),
      reqRefs: ["req-stock-visibility"],
    },
    {
      id: "supplier",
      name: "Supplier",
      description: "Coffee roaster or wholesaler supplying products.",
      context: "purchasing",
      fields: [
        { key: "name", label: "Supplier name", type: "text", required: true },
        { key: "contact_email", label: "Contact email", type: "text" },
        { key: "phone", label: "Phone", type: "text" },
        { key: "active", label: "Active", type: "boolean" },
      ],
      ownership: ownership("purchasing", ["purchasing", "inventory"], ["purchasing"], {
        exposedVia: "Purchasing service over /api/orgs/{orgId}/purchasing/suppliers",
      }),
      reqRefs: ["req-supplier-catalog"],
    },
    {
      id: "purchase_order",
      name: "Purchase order",
      description: "Order placed with a supplier for stock replenishment.",
      context: "purchasing",
      fields: [
        { key: "po_number", label: "PO number", type: "text", required: true },
        { key: "supplier", label: "Supplier", type: "relation", relationTo: "supplier", required: true },
        { key: "status", label: "Status", type: "select", required: true, options: ["draft", "ordered", "received", "cancelled"] },
        { key: "expected_date", label: "Expected date", type: "date" },
        { key: "total_amount", label: "Total amount", type: "currency" },
      ],
      ownership: ownership("purchasing", ["purchasing", "inventory"], ["purchasing"], {
        createdByWorkflows: ["po-lifecycle"],
        transitionedByWorkflows: ["po-lifecycle"],
        exposedVia: "Purchasing service over /api/orgs/{orgId}/purchasing/purchase-orders",
      }),
      reqRefs: ["req-purchase-orders"],
    },
    {
      id: "sales_order",
      name: "Sales order",
      description: "Wholesale customer order for products.",
      context: "sales",
      fields: [
        { key: "order_number", label: "Order number", type: "text", required: true },
        { key: "customer_name", label: "Customer name", type: "text", required: true },
        { key: "status", label: "Status", type: "select", required: true, options: ["draft", "confirmed", "fulfilled", "cancelled"] },
        { key: "order_date", label: "Order date", type: "date", required: true },
        { key: "total_amount", label: "Total amount", type: "currency" },
      ],
      ownership: ownership("sales", ["sales", "inventory"], ["sales"], {
        createdByWorkflows: ["so-lifecycle"],
        transitionedByWorkflows: ["so-lifecycle"],
        exposedVia: "Sales service over /api/orgs/{orgId}/sales/orders",
      }),
      reqRefs: ["req-sales-orders"],
    },
  ],
  workflows: [
    {
      id: "po-lifecycle",
      name: "Purchase order lifecycle",
      entity: "purchase_order",
      context: "purchasing",
      initial: "draft",
      states: [
        ["draft", "Draft", "not_started"],
        ["ordered", "Ordered", "active"],
        ["received", "Received", "done"],
        ["cancelled", "Cancelled", "cancelled"],
      ],
      transitions: [
        ["draft", "ordered", ["purchasing_manager"]],
        ["ordered", "received", ["purchasing_manager", "warehouse_manager"]],
        ["draft", "cancelled", ["purchasing_manager"]],
        ["ordered", "cancelled", ["purchasing_manager"]],
      ],
      capabilities: ["cap-purchase-orders"],
      reqRefs: ["req-purchase-orders"],
    },
    {
      id: "so-lifecycle",
      name: "Sales order lifecycle",
      entity: "sales_order",
      context: "sales",
      initial: "draft",
      states: [
        ["draft", "Draft", "not_started"],
        ["confirmed", "Confirmed", "active"],
        ["fulfilled", "Fulfilled", "done"],
        ["cancelled", "Cancelled", "cancelled"],
      ],
      transitions: [
        ["draft", "confirmed", ["sales_coordinator"]],
        ["confirmed", "fulfilled", ["sales_coordinator", "warehouse_manager"]],
        ["draft", "cancelled", ["sales_coordinator"]],
        ["confirmed", "cancelled", ["sales_coordinator"]],
      ],
      capabilities: ["cap-sales-orders"],
      reqRefs: ["req-sales-orders"],
    },
  ],
  roles: [
    { id: "owner", name: "Business owner", description: "Oversees inventory, purchasing and sales performance.", capabilities: ["cap-inventory-health", "cap-sales-orders"], platformRole: "owner", reqRefs: ["req-role-views"] },
    { id: "warehouse_manager", name: "Warehouse manager", description: "Runs stock operations, receiving and reorder actions.", capabilities: ["cap-inventory-health", "cap-low-stock-alert"], platformRole: "manager", reqRefs: ["req-role-views"] },
    { id: "purchasing_manager", name: "Purchasing manager", description: "Maintains suppliers and purchase orders.", capabilities: ["cap-purchase-orders", "cap-supplier-management", "cap-purchase-documents"], platformRole: "manager", reqRefs: ["req-role-views"] },
    { id: "sales_coordinator", name: "Sales coordinator", description: "Processes wholesale customer orders.", capabilities: ["cap-sales-orders"], platformRole: "employee", reqRefs: ["req-role-views"] },
  ],
  rules: [
    {
      id: "reorder-rule",
      name: "Reorder threshold rule",
      description: "A product at or below its reorder threshold must be surfaced for replenishment.",
      entity: "product",
      context: "inventory",
      capability: "cap-low-stock-alert",
      invariant: "stock_level <= reorder_threshold implies replenishment required",
      reqRefs: ["req-stock-visibility"],
    },
  ],
});

const wholesaleMapping = makeMapping(wholesaleDomain, [
  {
    capabilityId: "cap-inventory-health",
    disposition: "introduce",
    newCapability: {
      description: "Inventory health ledger and operational metrics over products and stock movements.",
      moduleBoundary: "frontend/features/inventory/** with app-spec inventory entities",
    },
    destination: "app_spec",
    rationale: "No baseline capability models stock levels, movements or reorder thresholds; introduce inventory domain entities and UI.",
  },
  {
    capabilityId: "cap-low-stock-alert",
    disposition: "introduce",
    newCapability: {
      description: "Field-to-field reorder threshold comparison and replenishment actions.",
      moduleBoundary: "frontend/features/inventory/** custom components",
    },
    destination: "custom_frontend",
    rationale: "App Spec view filters use static literals and cannot compare stock_level <= reorder_threshold; the comparison needs custom frontend logic.",
  },
  {
    capabilityId: "cap-purchase-orders",
    disposition: "introduce",
    newCapability: {
      description: "Purchase order entity and lifecycle across supplier and receiving stages.",
      moduleBoundary: "app-spec purchase_order entity plus purchasing frontend features",
    },
    destination: "app_spec",
    rationale: "Generic work-item management would force task semantics onto purchase orders; introduce a dedicated purchase order domain entity and workflow.",
  },
  {
    capabilityId: "cap-supplier-management",
    disposition: "introduce",
    newCapability: {
      description: "Supplier records with contacts and active status.",
      moduleBoundary: "app-spec supplier entity plus purchasing frontend features",
    },
    destination: "app_spec",
    rationale: "User lifecycle records are platform operators, not suppliers; supplier data must be a domain entity.",
  },
  {
    capabilityId: "cap-purchase-documents",
    disposition: "reuse",
    baselineCapabilities: ["document-management"],
    destination: "app_spec",
    rationale: "Baseline document/attachment storage already fits invoice and receiving document storage.",
    reuseLimitationsAcknowledged: true,
  },
  {
    capabilityId: "cap-sales-orders",
    disposition: "introduce",
    newCapability: {
      description: "Sales order entity with customer, dates and fulfilment lifecycle.",
      moduleBoundary: "app-spec sales_order entity plus sales frontend features",
    },
    destination: "app_spec",
    rationale: "Sales orders carry pricing, customer and fulfilment semantics absent from baseline task records; introduce dedicated entities and workflow.",
  },
]);

const wholesaleUi = makeUiSpec({
  application: {
    name: "Copper Kettle Wholesale Operations",
    purpose: "Run stock health, supplier purchasing and wholesale sales order operations.",
  },
  navigation: [
    nav("nav-inventory", "Inventory", "page", "inventory-health", "cap-inventory-health"),
    nav("nav-purchasing", "Purchase Orders", "page", "purchase-orders", "cap-purchase-orders"),
    nav("nav-sales", "Sales Orders", "page", "sales-orders", "cap-sales-orders"),
    nav("nav-suppliers", "Suppliers", "page", "suppliers", "cap-supplier-management"),
    nav("nav-restock", "Restock Board", "page", "restock-board", "cap-low-stock-alert"),
    nav("nav-overview", "Operations Overview", "dashboard", "inventory-overview", "cap-inventory-health"),
  ],
  dashboards: [
    {
      id: "inventory-overview",
      name: "Inventory operations overview",
      purpose: "Monitor product stock counts and open purchase orders.",
      roles: ["owner", "warehouse_manager"],
      capabilities: ["cap-inventory-health", "cap-purchase-orders"],
      expressibility: "app_spec",
      sections: [
        section({
          id: "product-count",
          title: "Products tracked",
          component: "metric_group",
          source: "inventory.product_count",
          entity: "product",
          dataAccess: "app_spec_runtime",
          card: { type: "metric", entity: "product", aggregate: "count" },
        }),
        section({
          id: "open-po-list",
          title: "Purchase orders",
          component: "list_view",
          source: "purchasing.purchase_orders",
          entity: "purchase_order",
          fields: ["po_number", "status", "expected_date"],
          dataAccess: "app_spec_runtime",
          card: { type: "list", entity: "purchase_order", limit: 10 },
        }),
      ],
      requirementRefs: ["req-stock-visibility", "req-purchase-orders"],
    },
  ],
  pages: [
    {
      id: "inventory-health",
      domainContext: "inventory",
      purpose: "Monitor stock health and product records.",
      roles: ["warehouse_manager", "owner"],
      capabilities: ["cap-inventory-health", "cap-low-stock-alert"],
      archetype: "overview",
      entity: "product",
      expressibility: "app_spec",
      sections: [
        section({
          id: "inventory-metrics",
          title: "Stock summary",
          component: "metric_group",
          source: "inventory.metrics",
          capability: "cap-inventory-health",
          dataAccess: "platform_api",
          card: { type: "metric", entity: "product", aggregate: "count" },
        }),
        section({
          id: "product-table",
          title: "Products",
          component: "data_table",
          source: "inventory.products",
          capability: "cap-inventory-health",
          entity: "product",
          fields: ["sku", "name", "stock_level", "reorder_threshold", "unit_price"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["sku", "name", "stock_level", "reorder_threshold"] },
      requirementRefs: ["req-stock-visibility"],
    },
    {
      id: "purchase-orders",
      domainContext: "purchasing",
      purpose: "Track supplier purchase orders through ordering and receiving.",
      roles: ["purchasing_manager", "owner"],
      capabilities: ["cap-purchase-orders", "cap-purchase-documents"],
      archetype: "list-workspace",
      entity: "purchase_order",
      expressibility: "app_spec",
      sections: [
        section({
          id: "po-table",
          component: "data_table",
          source: "purchasing.purchase_orders",
          capability: "cap-purchase-orders",
          entity: "purchase_order",
          fields: ["po_number", "supplier", "status", "expected_date", "total_amount"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["po_number", "status", "expected_date", "total_amount"] },
      requirementRefs: ["req-purchase-orders"],
    },
    {
      id: "sales-orders",
      domainContext: "sales",
      purpose: "Process wholesale customer sales orders.",
      roles: ["sales_coordinator", "owner"],
      capabilities: ["cap-sales-orders"],
      archetype: "list-workspace",
      entity: "sales_order",
      expressibility: "app_spec",
      sections: [
        section({
          id: "so-table",
          component: "data_table",
          source: "sales.orders",
          capability: "cap-sales-orders",
          entity: "sales_order",
          fields: ["order_number", "customer_name", "status", "order_date", "total_amount"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["order_number", "customer_name", "status", "order_date"] },
      requirementRefs: ["req-sales-orders"],
    },
    {
      id: "suppliers",
      domainContext: "purchasing",
      purpose: "Maintain supplier records and active status.",
      roles: ["purchasing_manager"],
      capabilities: ["cap-supplier-management"],
      archetype: "list-workspace",
      entity: "supplier",
      expressibility: "app_spec",
      sections: [
        section({
          id: "supplier-table",
          component: "data_table",
          source: "purchasing.suppliers",
          capability: "cap-supplier-management",
          entity: "supplier",
          fields: ["name", "contact_email", "phone", "active"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["name", "contact_email", "phone", "active"] },
      requirementRefs: ["req-supplier-catalog"],
    },
    {
      id: "restock-board",
      domainContext: "inventory",
      purpose: "Surface products needing replenishment and reorder actions for warehouse managers.",
      roles: ["warehouse_manager"],
      capabilities: ["cap-low-stock-alert"],
      archetype: "role-landing",
      entity: "product",
      expressibility: "custom_frontend",
      sections: [
        section({
          id: "reorder-actions",
          title: "Reorder actions",
          component: "action_toolbar",
          source: "inventory.reorder_actions",
          capability: "cap-low-stock-alert",
          entity: "product",
          dataAccess: "domain_service",
          roles: ["warehouse_manager"],
        }),
      ],
      requirementRefs: ["req-stock-visibility", "req-role-views"],
    },
  ],
  roleExperiences: [
    {
      role: "owner",
      landingPage: "inventory-health",
      navigation: ["nav-overview", "nav-inventory", "nav-purchasing", "nav-sales", "nav-suppliers"],
    },
    {
      role: "warehouse_manager",
      landingPage: "restock-board",
      navigation: ["nav-inventory", "nav-restock", "nav-purchasing"],
    },
    {
      role: "purchasing_manager",
      landingPage: "purchase-orders",
      navigation: ["nav-purchasing", "nav-suppliers", "nav-inventory"],
    },
    {
      role: "sales_coordinator",
      landingPage: "sales-orders",
      navigation: ["nav-sales", "nav-inventory"],
    },
  ],
});

// ---------------------------------------------------------------------------
// Fixture 2 — Northwind Mobile Physiotherapy
// ---------------------------------------------------------------------------

const physioDomain = makeDomain({
  business: {
    name: "Northwind Mobile Physiotherapy",
    description:
      "Mobile physiotherapy practice scheduling home visits across clinicians with client records, visit notes and follow-ups.",
    domain: "Mobile allied healthcare scheduling",
  },
  requirements: [
    ["req-client-records", "Staff must maintain client contact, address and clinical notes.", "must"],
    ["req-appointment-scheduling", "Front desk must schedule appointments between clients and physiotherapists without overlaps.", "must"],
    ["req-today-visits", "Clinicians and front desk need a today's visits worklist.", "must"],
    ["req-treatment-notes", "Clinicians record treatment notes against completed visits.", "must"],
    ["req-follow-ups", "Staff track recommended follow-up visits that are not yet booked.", "should"],
  ],
  contexts: [
    ["clinical", "Clinical records", "Clients, physiotherapists and treatment notes."],
    ["scheduling", "Scheduling", "Appointments, visit capacity and follow-ups."],
  ],
  capabilities: [
    { id: "cap-client-records", name: "Client records", description: "Maintain client demographics, address and notes.", context: "clinical", reqRefs: ["req-client-records"] },
    { id: "cap-clinician-records", name: "Physiotherapist records", description: "Maintain physiotherapist details and weekly capacity.", context: "clinical", reqRefs: ["req-client-records"] },
    { id: "cap-appointment-scheduling", name: "Appointment scheduling", description: "Book and manage client visits with a physiotherapist.", context: "scheduling", reqRefs: ["req-appointment-scheduling"] },
    { id: "cap-today-visits", name: "Today's visits worklist", description: "Show today's scheduled and completed visits.", context: "scheduling", reqRefs: ["req-today-visits"] },
    { id: "cap-treatment-notes", name: "Treatment notes", description: "Record clinical notes after a visit.", context: "clinical", reqRefs: ["req-treatment-notes"] },
    { id: "cap-follow-up-tracking", name: "Follow-up tracking", description: "Track recommended follow-up visits not yet booked.", context: "scheduling", reqRefs: ["req-follow-ups"], priority: "should" },
  ],
  entities: [
    {
      id: "client",
      name: "Client",
      description: "Person receiving mobile physiotherapy.",
      context: "clinical",
      fields: [
        { key: "full_name", label: "Full name", type: "text", required: true },
        { key: "phone", label: "Phone", type: "text", required: true },
        { key: "home_address", label: "Home address", type: "long_text", required: true },
        { key: "date_of_birth", label: "Date of birth", type: "date" },
        { key: "notes", label: "Notes", type: "long_text" },
      ],
      ownership: ownership("clinical", ["clinical", "scheduling"], ["clinical"], {
        exposedVia: "Clinical service over /api/orgs/{orgId}/clinical/clients",
      }),
      reqRefs: ["req-client-records"],
    },
    {
      id: "physiotherapist",
      name: "Physiotherapist",
      description: "Clinician delivering mobile visits.",
      context: "clinical",
      fields: [
        { key: "full_name", label: "Full name", type: "text", required: true },
        { key: "phone", label: "Phone", type: "text", required: true },
        { key: "weekly_capacity", label: "Weekly visit capacity", type: "number" },
        { key: "areas_covered", label: "Areas covered", type: "text" },
      ],
      ownership: ownership("clinical", ["clinical", "scheduling"], ["clinical"], {
        exposedVia: "Clinical service over /api/orgs/{orgId}/clinical/physiotherapists",
      }),
      reqRefs: ["req-client-records"],
    },
    {
      id: "appointment",
      name: "Appointment",
      description: "Scheduled mobile physiotherapy visit.",
      context: "scheduling",
      fields: [
        { key: "client", label: "Client", type: "relation", relationTo: "client", required: true },
        { key: "physiotherapist", label: "Physiotherapist", type: "relation", relationTo: "physiotherapist", required: true },
        { key: "visit_start", label: "Visit start", type: "datetime", required: true },
        { key: "duration_minutes", label: "Duration (minutes)", type: "number", required: true },
        { key: "visit_address", label: "Visit address", type: "long_text", required: true },
        { key: "status", label: "Status", type: "select", required: true, options: ["requested", "scheduled", "in_progress", "completed", "cancelled", "no_show"] },
      ],
      ownership: ownership("scheduling", ["scheduling", "clinical"], ["scheduling"], {
        createdByWorkflows: ["appointment-lifecycle"],
        transitionedByWorkflows: ["appointment-lifecycle"],
        invariants: ["A physiotherapist cannot have overlapping visits", "A client cannot have overlapping visits"],
        exposedVia: "Scheduling service over /api/orgs/{orgId}/scheduling/appointments",
      }),
      reqRefs: ["req-appointment-scheduling", "req-today-visits"],
    },
    {
      id: "treatment_note",
      name: "Treatment note",
      description: "Clinical note recorded after a visit.",
      context: "clinical",
      fields: [
        { key: "appointment", label: "Appointment", type: "relation", relationTo: "appointment", required: true },
        { key: "client", label: "Client", type: "relation", relationTo: "client", required: true },
        { key: "note_text", label: "Note", type: "long_text", required: true },
        { key: "recorded_at", label: "Recorded at", type: "datetime", required: true },
      ],
      ownership: ownership("clinical", ["clinical"], ["clinical"], {
        exposedVia: "Clinical service over /api/orgs/{orgId}/clinical/treatment-notes",
      }),
      reqRefs: ["req-treatment-notes"],
    },
    {
      id: "follow_up",
      name: "Follow-up",
      description: "Recommended follow-up visit not yet booked.",
      context: "scheduling",
      fields: [
        { key: "client", label: "Client", type: "relation", relationTo: "client", required: true },
        { key: "source_appointment", label: "Source appointment", type: "relation", relationTo: "appointment" },
        { key: "recommended_notes", label: "Recommendation", type: "text", required: true },
        { key: "booked", label: "Booked", type: "boolean" },
      ],
      ownership: ownership("scheduling", ["scheduling", "clinical"], ["scheduling"], {
        exposedVia: "Scheduling service over /api/orgs/{orgId}/scheduling/follow-ups",
      }),
      reqRefs: ["req-follow-ups"],
    },
  ],
  workflows: [
    {
      id: "appointment-lifecycle",
      name: "Appointment lifecycle",
      entity: "appointment",
      context: "scheduling",
      initial: "requested",
      states: [
        ["requested", "Requested", "not_started"],
        ["scheduled", "Scheduled", "active"],
        ["in_progress", "In progress", "active"],
        ["completed", "Completed", "done"],
        ["cancelled", "Cancelled", "cancelled"],
        ["no_show", "No show", "cancelled"],
      ],
      transitions: [
        ["requested", "scheduled", ["front_desk"]],
        ["scheduled", "in_progress", ["physiotherapist", "front_desk"]],
        ["in_progress", "completed", ["physiotherapist"]],
        ["requested", "cancelled", ["front_desk"]],
        ["scheduled", "cancelled", ["front_desk"]],
        ["scheduled", "no_show", ["front_desk"]],
      ],
      capabilities: ["cap-appointment-scheduling", "cap-today-visits"],
      reqRefs: ["req-appointment-scheduling"],
    },
  ],
  roles: [
    { id: "owner", name: "Clinic owner", description: "Oversees clinicians, capacity and schedule performance.", capabilities: ["cap-appointment-scheduling", "cap-clinician-records"], platformRole: "owner", reqRefs: ["req-today-visits"] },
    { id: "front_desk", name: "Front desk coordinator", description: "Books visits, manages cancellations and tracks follow-ups.", capabilities: ["cap-appointment-scheduling", "cap-today-visits", "cap-follow-up-tracking"], platformRole: "manager", reqRefs: ["req-today-visits"] },
    { id: "physiotherapist", name: "Physiotherapist", description: "Delivers visits and records treatment notes.", capabilities: ["cap-treatment-notes", "cap-today-visits"], platformRole: "employee", reqRefs: ["req-treatment-notes"] },
  ],
  rules: [
    {
      id: "clinician-overlap-rule",
      name: "No overlapping clinician visits",
      description: "A physiotherapist cannot have two overlapping appointments.",
      entity: "appointment",
      context: "scheduling",
      capability: "cap-appointment-scheduling",
      invariant: "visits for the same physiotherapist do not overlap",
      reqRefs: ["req-appointment-scheduling"],
    },
    {
      id: "client-overlap-rule",
      name: "No double-booked client",
      description: "A client cannot have two overlapping appointments.",
      entity: "appointment",
      context: "scheduling",
      capability: "cap-appointment-scheduling",
      invariant: "visits for the same client do not overlap",
      reqRefs: ["req-appointment-scheduling"],
    },
  ],
});

const physioMapping = makeMapping(physioDomain, [
  { capabilityId: "cap-client-records", disposition: "introduce", newCapability: { description: "Clinical client records with address and notes.", moduleBoundary: "app-spec client entity plus clinical frontend features" }, destination: "app_spec", rationale: "Platform user records are staff accounts; clients are a distinct clinical domain entity." },
  { capabilityId: "cap-clinician-records", disposition: "introduce", newCapability: { description: "Physiotherapist records with capacity and coverage.", moduleBoundary: "app-spec physiotherapist entity plus clinical frontend features" }, destination: "app_spec", rationale: "Physiotherapists are clinical resources with capacity semantics not present in platform membership." },
  { capabilityId: "cap-appointment-scheduling", disposition: "introduce", newCapability: { description: "Appointment entity with client/clinician relations and visit lifecycle.", moduleBoundary: "app-spec appointment entity plus scheduling frontend features" }, destination: "app_spec", rationale: "Appointments have visit timing and lifecycle semantics unlike generic baseline work items." },
  { capabilityId: "cap-today-visits", disposition: "introduce", newCapability: { description: "Day-relative visit worklist computed in frontend code.", moduleBoundary: "frontend/features/scheduling/today-visits.tsx" }, destination: "custom_frontend", rationale: "App Spec view filters use static literal values; a today-relative visit window requires custom frontend logic." },
  { capabilityId: "cap-treatment-notes", disposition: "introduce", newCapability: { description: "Treatment note records linked to appointments and clients.", moduleBoundary: "app-spec treatment_note entity plus clinical frontend features" }, destination: "app_spec", rationale: "Treatment notes are clinical records with retention semantics distinct from generic comments." },
  { capabilityId: "cap-follow-up-tracking", disposition: "introduce", newCapability: { description: "Follow-up recommendation records with booked status.", moduleBoundary: "app-spec follow_up entity plus scheduling frontend features" }, destination: "app_spec", rationale: "Follow-up tracking links clients to source appointments; introduce a dedicated domain entity." },
]);

const physioUi = makeUiSpec({
  application: {
    name: "Northwind Mobile Physiotherapy Scheduling",
    purpose: "Coordinate mobile physiotherapy visits, clinician capacity and clinical records.",
  },
  navigation: [
    nav("nav-today", "Today's Visits", "page", "today-visits", "cap-today-visits"),
    nav("nav-appointments", "Appointments", "page", "appointments", "cap-appointment-scheduling"),
    nav("nav-clients", "Clients", "page", "clients", "cap-client-records"),
    nav("nav-clinicians", "Physiotherapists", "page", "physiotherapists", "cap-clinician-records"),
    nav("nav-follow-ups", "Follow-ups", "page", "follow-ups", "cap-follow-up-tracking"),
    nav("nav-clinic-overview", "Clinic Overview", "dashboard", "clinic-overview", "cap-today-visits"),
  ],
  dashboards: [
    {
      id: "clinic-overview",
      name: "Clinic operations overview",
      purpose: "Track appointment volume and follow-up recommendations.",
      roles: ["owner", "front_desk"],
      capabilities: ["cap-today-visits", "cap-follow-up-tracking"],
      expressibility: "app_spec",
      sections: [
        section({
          id: "appointment-count",
          title: "Appointments",
          component: "metric_group",
          source: "scheduling.appointment_count",
          entity: "appointment",
          dataAccess: "app_spec_runtime",
          card: { type: "metric", entity: "appointment", aggregate: "count" },
        }),
        section({
          id: "follow-up-list",
          title: "Open follow-ups",
          component: "list_view",
          source: "scheduling.follow_ups",
          entity: "follow_up",
          fields: ["client", "recommended_notes", "booked"],
          dataAccess: "app_spec_runtime",
          card: { type: "list", entity: "follow_up", limit: 10 },
        }),
      ],
      requirementRefs: ["req-today-visits", "req-follow-ups"],
    },
  ],
  pages: [
    {
      id: "appointments",
      domainContext: "scheduling",
      purpose: "Schedule and track client visits with clinicians.",
      roles: ["front_desk", "owner"],
      capabilities: ["cap-appointment-scheduling"],
      archetype: "list-workspace",
      entity: "appointment",
      expressibility: "app_spec",
      sections: [
        section({
          id: "appointment-table",
          component: "data_table",
          source: "scheduling.appointments",
          capability: "cap-appointment-scheduling",
          entity: "appointment",
          fields: ["client", "physiotherapist", "visit_start", "status"],
          dataAccess: "app_spec_runtime",
        }),
        section({
          id: "appointment-calendar",
          component: "calendar_view",
          source: "scheduling.appointments.calendar",
          capability: "cap-appointment-scheduling",
          entity: "appointment",
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "calendar", dateField: "visit_start", columns: ["client", "physiotherapist", "status"] },
      requirementRefs: ["req-appointment-scheduling"],
    },
    {
      id: "clients",
      domainContext: "clinical",
      purpose: "Maintain client records and contact details.",
      roles: ["front_desk", "physiotherapist"],
      capabilities: ["cap-client-records"],
      archetype: "list-workspace",
      entity: "client",
      expressibility: "app_spec",
      sections: [
        section({
          id: "client-table",
          component: "data_table",
          source: "clinical.clients",
          capability: "cap-client-records",
          entity: "client",
          fields: ["full_name", "phone", "home_address"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["full_name", "phone", "home_address"] },
      requirementRefs: ["req-client-records"],
    },
    {
      id: "physiotherapists",
      domainContext: "clinical",
      purpose: "Maintain physiotherapist capacity and coverage areas.",
      roles: ["owner", "front_desk"],
      capabilities: ["cap-clinician-records"],
      archetype: "list-workspace",
      entity: "physiotherapist",
      expressibility: "app_spec",
      sections: [
        section({
          id: "physio-table",
          component: "data_table",
          source: "clinical.physiotherapists",
          capability: "cap-clinician-records",
          entity: "physiotherapist",
          fields: ["full_name", "phone", "weekly_capacity", "areas_covered"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["full_name", "weekly_capacity", "areas_covered"] },
      requirementRefs: ["req-client-records"],
    },
    {
      id: "follow-ups",
      domainContext: "scheduling",
      purpose: "Track recommended follow-up visits not yet booked.",
      roles: ["front_desk", "physiotherapist"],
      capabilities: ["cap-follow-up-tracking"],
      archetype: "list-workspace",
      entity: "follow_up",
      expressibility: "app_spec",
      sections: [
        section({
          id: "follow-up-table",
          component: "data_table",
          source: "scheduling.follow_ups",
          capability: "cap-follow-up-tracking",
          entity: "follow_up",
          fields: ["client", "source_appointment", "recommended_notes", "booked"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["client", "recommended_notes", "booked"] },
      requirementRefs: ["req-follow-ups"],
    },
    {
      id: "today-visits",
      domainContext: "scheduling",
      purpose: "Show today's scheduled and completed visits for front desk and clinicians.",
      roles: ["front_desk", "physiotherapist"],
      capabilities: ["cap-today-visits"],
      archetype: "role-landing",
      entity: "appointment",
      expressibility: "custom_frontend",
      sections: [
        section({
          id: "today-visit-list",
          title: "Today's visits",
          component: "list_view",
          source: "scheduling.today_visits",
          capability: "cap-today-visits",
          entity: "appointment",
          fields: ["physiotherapist", "visit_start", "status"],
          dataAccess: "domain_service",
        }),
      ],
      requirementRefs: ["req-today-visits"],
    },
  ],
  roleExperiences: [
    { role: "owner", landingPage: "today-visits", navigation: ["nav-clinic-overview", "nav-appointments", "nav-clients", "nav-clinicians"] },
    { role: "front_desk", landingPage: "today-visits", navigation: ["nav-today", "nav-appointments", "nav-clients", "nav-follow-ups"] },
    { role: "physiotherapist", landingPage: "today-visits", navigation: ["nav-today", "nav-clients"] },
  ],
});

// ---------------------------------------------------------------------------
// Fixture 3 — Oak & Iron Custom Joinery
// ---------------------------------------------------------------------------

const joineryDomain = makeDomain({
  business: {
    name: "Oak & Iron Custom Joinery",
    description:
      "Bespoke joinery workshop delivering client commissions through staged fabrication, change orders and milestone payments.",
    domain: "Bespoke joinery project fabrication",
  },
  requirements: [
    ["req-commission-tracking", "Workshop staff must track each client commission and its stages.", "must"],
    ["req-staged-approvals", "Each commission stage requires staged client approval before advancing.", "must"],
    ["req-change-orders", "Design changes after approval must be recorded as change orders with cost impact.", "must"],
    ["req-milestone-payments", "Owners must track milestone payments against commissions.", "should"],
    ["req-workshop-roles", "Workshop leads and the owner need different commission views.", "should"],
  ],
  contexts: [
    ["commissions", "Commission delivery", "Client commissions and staged fabrication."],
    ["finance", "Finance", "Milestone payments and change order cost impact."],
  ],
  capabilities: [
    { id: "cap-commission-management", name: "Commission management", description: "Create and manage bespoke client commissions.", context: "commissions", reqRefs: ["req-commission-tracking"] },
    { id: "cap-staged-approvals", name: "Staged fabrication approvals", description: "Advance commission stages only after client approval.", context: "commissions", reqRefs: ["req-staged-approvals"] },
    { id: "cap-change-orders", name: "Change order management", description: "Record post-approval design changes with cost and schedule impact.", context: "commissions", reqRefs: ["req-change-orders"] },
    { id: "cap-milestone-payments", name: "Milestone payment tracking", description: "Track payment milestones and receipt against commissions.", context: "finance", reqRefs: ["req-milestone-payments"], priority: "should" },
  ],
  entities: [
    {
      id: "commission",
      name: "Commission",
      description: "Bespoke joinery project commissioned by a client.",
      context: "commissions",
      fields: [
        { key: "commission_number", label: "Commission number", type: "text", required: true },
        { key: "client_name", label: "Client name", type: "text", required: true },
        { key: "status", label: "Status", type: "select", required: true, options: ["draft", "approved", "in_fabrication", "installed", "closed"] },
        { key: "due_date", label: "Due date", type: "date" },
        { key: "agreed_value", label: "Agreed value", type: "currency" },
      ],
      ownership: ownership("commissions", ["commissions", "finance"], ["commissions"], {
        createdByWorkflows: ["commission-lifecycle"],
        transitionedByWorkflows: ["commission-lifecycle"],
        invariants: ["Agreed value must be positive"],
        exposedVia: "Commissions service over /api/orgs/{orgId}/commissions",
      }),
      reqRefs: ["req-commission-tracking"],
    },
    {
      id: "commission_stage",
      name: "Commission stage",
      description: "Staged fabrication milestone with client approval.",
      context: "commissions",
      fields: [
        { key: "commission", label: "Commission", type: "relation", relationTo: "commission", required: true },
        { key: "stage_name", label: "Stage name", type: "text", required: true },
        { key: "status", label: "Status", type: "select", required: true, options: ["planned", "in_progress", "awaiting_approval", "approved"] },
        { key: "client_approved_at", label: "Client approved at", type: "datetime" },
      ],
      ownership: ownership("commissions", ["commissions"], ["commissions"], {
        exposedVia: "Commissions service over /api/orgs/{orgId}/commissions/stages",
      }),
      reqRefs: ["req-staged-approvals"],
    },
    {
      id: "change_request",
      name: "Change request",
      description: "Requested design change after commission approval.",
      context: "commissions",
      fields: [
        { key: "commission", label: "Commission", type: "relation", relationTo: "commission", required: true },
        { key: "description", label: "Description", type: "long_text", required: true },
        { key: "cost_impact", label: "Cost impact", type: "currency" },
        { key: "status", label: "Status", type: "select", required: true, options: ["requested", "approved", "rejected"] },
      ],
      ownership: ownership("commissions", ["commissions", "finance"], ["commissions"], {
        createdByWorkflows: ["change-request-lifecycle"],
        transitionedByWorkflows: ["change-request-lifecycle"],
        exposedVia: "Commissions service over /api/orgs/{orgId}/commissions/change-requests",
      }),
      reqRefs: ["req-change-orders"],
    },
    {
      id: "payment",
      name: "Milestone payment",
      description: "Payment milestone linked to a commission.",
      context: "finance",
      fields: [
        { key: "commission", label: "Commission", type: "relation", relationTo: "commission", required: true },
        { key: "amount", label: "Amount", type: "currency", required: true },
        { key: "due_date", label: "Due date", type: "date", required: true },
        { key: "paid", label: "Paid", type: "boolean" },
      ],
      ownership: ownership("finance", ["finance", "commissions"], ["finance"], {
        invariants: ["Paid payments must have a receipt date"],
        exposedVia: "Finance service over /api/orgs/{orgId}/finance/payments",
      }),
      reqRefs: ["req-milestone-payments"],
    },
  ],
  workflows: [
    {
      id: "commission-lifecycle",
      name: "Commission lifecycle",
      entity: "commission",
      context: "commissions",
      initial: "draft",
      states: [
        ["draft", "Draft", "not_started"],
        ["approved", "Approved", "active"],
        ["in_fabrication", "In fabrication", "active"],
        ["installed", "Installed", "active"],
        ["closed", "Closed", "done"],
      ],
      transitions: [
        ["draft", "approved", ["workshop_lead"]],
        ["approved", "in_fabrication", ["workshop_lead"]],
        ["in_fabrication", "installed", ["workshop_lead"]],
        ["installed", "closed", ["owner"]],
      ],
      capabilities: ["cap-commission-management", "cap-staged-approvals"],
      reqRefs: ["req-commission-tracking"],
    },
    {
      id: "change-request-lifecycle",
      name: "Change request lifecycle",
      entity: "change_request",
      context: "commissions",
      initial: "requested",
      states: [
        ["requested", "Requested", "not_started"],
        ["approved", "Approved", "done"],
        ["rejected", "Rejected", "cancelled"],
      ],
      transitions: [
        ["requested", "approved", ["owner"]],
        ["requested", "rejected", ["owner"]],
      ],
      capabilities: ["cap-change-orders"],
      reqRefs: ["req-change-orders"],
    },
  ],
  roles: [
    { id: "owner", name: "Workshop owner", description: "Approves commissions, change orders and payment milestones.", capabilities: ["cap-commission-management", "cap-milestone-payments"], platformRole: "owner", reqRefs: ["req-workshop-roles"] },
    { id: "workshop_lead", name: "Workshop lead", description: "Runs fabrication stages and client stage approvals.", capabilities: ["cap-staged-approvals", "cap-change-orders"], platformRole: "manager", reqRefs: ["req-workshop-roles"] },
    { id: "client_contact", name: "Client contact", description: "Reviews and approves stages and change orders.", capabilities: ["cap-staged-approvals"], platformRole: "external_collaborator", reqRefs: ["req-staged-approvals"] },
  ],
  rules: [
    {
      id: "stage-approval-rule",
      name: "Stage advances only after approval",
      description: "A commission stage may not advance without recorded client approval.",
      entity: "commission_stage",
      context: "commissions",
      capability: "cap-staged-approvals",
      invariant: "approved stage has client_approved_at",
      reqRefs: ["req-staged-approvals"],
    },
    {
      id: "change-cost-rule",
      name: "Change order cost capture",
      description: "Every approved change request records its cost impact.",
      entity: "change_request",
      context: "commissions",
      capability: "cap-change-orders",
      invariant: "approved change requests carry cost_impact",
      reqRefs: ["req-change-orders"],
    },
  ],
});

const joineryMapping = makeMapping(joineryDomain, [
  { capabilityId: "cap-commission-management", disposition: "introduce", newCapability: { description: "Commission records and lifecycle for bespoke joinery projects.", moduleBoundary: "app-spec commission entity plus commissions frontend features" }, destination: "app_spec", rationale: "Generic task management does not model commissioned fabrication projects; introduce commission domain entities." },
  { capabilityId: "cap-staged-approvals", disposition: "introduce", newCapability: { description: "Commission stage records and client approval gates.", moduleBoundary: "app-spec commission_stage entity plus commissions frontend features" }, destination: "app_spec", rationale: "Stage approval semantics are specific to fabrication delivery and belong to the joinery domain." },
  { capabilityId: "cap-change-orders", disposition: "introduce", newCapability: { description: "Change request records with cost impact and owner approval lifecycle.", moduleBoundary: "app-spec change_request entity plus commissions frontend features" }, destination: "app_spec", rationale: "Change orders require cost impact and approval semantics absent from baseline tasks." },
  { capabilityId: "cap-milestone-payments", disposition: "introduce", newCapability: { description: "Payment milestone records tied to commissions.", moduleBoundary: "app-spec payment entity plus finance frontend features" }, destination: "app_spec", rationale: "Milestone payments are finance domain records with commission relations; introduce a dedicated entity." },
]);

const joineryUi = makeUiSpec({
  application: {
    name: "Oak & Iron Commission Workshop",
    purpose: "Manage bespoke joinery commissions, staged approvals, change orders and milestone payments.",
  },
  navigation: [
    nav("nav-commissions", "Commissions", "page", "commissions", "cap-commission-management"),
    nav("nav-stages", "Fabrication Stages", "page", "commission-stages", "cap-staged-approvals"),
    nav("nav-changes", "Change Orders", "page", "change-orders", "cap-change-orders"),
    nav("nav-payments", "Milestone Payments", "page", "payments", "cap-milestone-payments"),
    nav("nav-workshop-overview", "Workshop Overview", "dashboard", "workshop-overview", "cap-commission-management"),
  ],
  dashboards: [
    {
      id: "workshop-overview",
      name: "Workshop delivery overview",
      purpose: "Track commissions and milestone payments.",
      roles: ["owner", "workshop_lead"],
      capabilities: ["cap-commission-management", "cap-milestone-payments"],
      expressibility: "app_spec",
      sections: [
        section({
          id: "commission-count",
          title: "Commissions",
          component: "metric_group",
          source: "commissions.count",
          entity: "commission",
          dataAccess: "app_spec_runtime",
          card: { type: "metric", entity: "commission", aggregate: "count" },
        }),
        section({
          id: "payment-list",
          title: "Upcoming payments",
          component: "list_view",
          source: "finance.payments",
          entity: "payment",
          fields: ["commission", "amount", "due_date", "paid"],
          dataAccess: "app_spec_runtime",
          card: { type: "list", entity: "payment", limit: 10 },
        }),
      ],
      requirementRefs: ["req-commission-tracking", "req-milestone-payments"],
    },
  ],
  pages: [
    {
      id: "commissions",
      domainContext: "commissions",
      purpose: "Track bespoke client commissions and their delivery lifecycle.",
      roles: ["owner", "workshop_lead"],
      capabilities: ["cap-commission-management"],
      archetype: "list-workspace",
      entity: "commission",
      expressibility: "app_spec",
      sections: [
        section({
          id: "commission-table",
          component: "data_table",
          source: "commissions.list",
          capability: "cap-commission-management",
          entity: "commission",
          fields: ["commission_number", "client_name", "status", "due_date", "agreed_value"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["commission_number", "client_name", "status", "due_date"] },
      requirementRefs: ["req-commission-tracking"],
    },
    {
      id: "commission-stages",
      domainContext: "commissions",
      purpose: "Manage fabrication stages and client approval gates.",
      roles: ["workshop_lead", "client_contact"],
      capabilities: ["cap-staged-approvals"],
      archetype: "list-workspace",
      entity: "commission_stage",
      expressibility: "app_spec",
      sections: [
        section({
          id: "stage-table",
          component: "data_table",
          source: "commissions.stages",
          capability: "cap-staged-approvals",
          entity: "commission_stage",
          fields: ["commission", "stage_name", "status", "client_approved_at"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["commission", "stage_name", "status", "client_approved_at"] },
      requirementRefs: ["req-staged-approvals"],
    },
    {
      id: "change-orders",
      domainContext: "commissions",
      purpose: "Record and approve post-approval design changes with cost impact.",
      roles: ["owner", "workshop_lead"],
      capabilities: ["cap-change-orders"],
      archetype: "list-workspace",
      entity: "change_request",
      expressibility: "app_spec",
      sections: [
        section({
          id: "change-table",
          component: "data_table",
          source: "commissions.change_requests",
          capability: "cap-change-orders",
          entity: "change_request",
          fields: ["commission", "description", "cost_impact", "status"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["commission", "cost_impact", "status"] },
      requirementRefs: ["req-change-orders"],
    },
    {
      id: "payments",
      domainContext: "finance",
      purpose: "Track milestone payments against commissions.",
      roles: ["owner"],
      capabilities: ["cap-milestone-payments"],
      archetype: "list-workspace",
      entity: "payment",
      expressibility: "app_spec",
      sections: [
        section({
          id: "payment-table",
          component: "data_table",
          source: "finance.payments",
          capability: "cap-milestone-payments",
          entity: "payment",
          fields: ["commission", "amount", "due_date", "paid"],
          dataAccess: "app_spec_runtime",
        }),
      ],
      view: { type: "table", columns: ["commission", "amount", "due_date", "paid"] },
      requirementRefs: ["req-milestone-payments"],
    },
    {
      id: "workshop-floor",
      domainContext: "commissions",
      purpose: "Workshop floor landing view for client stage approvals and change orders.",
      roles: ["workshop_lead"],
      capabilities: ["cap-staged-approvals", "cap-change-orders"],
      archetype: "role-landing",
      entity: "commission_stage",
      expressibility: "custom_frontend",
      sections: [
        section({
          id: "workshop-actions",
          title: "Stage and change actions",
          component: "action_toolbar",
          source: "commissions.workshop_actions",
          capability: "cap-staged-approvals",
          entity: "commission_stage",
          dataAccess: "domain_service",
        }),
      ],
      requirementRefs: ["req-staged-approvals", "req-workshop-roles"],
    },
  ],
  roleExperiences: [
    { role: "owner", landingPage: "commissions", navigation: ["nav-workshop-overview", "nav-commissions", "nav-changes", "nav-payments"] },
    { role: "workshop_lead", landingPage: "workshop-floor", navigation: ["nav-commissions", "nav-stages", "nav-changes"] },
    { role: "client_contact", landingPage: "commission-stages", navigation: ["nav-stages"] },
  ],
});

export const DOMAIN_ARCHITECTURE_FIXTURES: DomainArchitectureFixture[] = [
  { id: "wholesale", domain: wholesaleDomain, capabilityMapping: wholesaleMapping, uiSpec: wholesaleUi },
  { id: "physiotherapy", domain: physioDomain, capabilityMapping: physioMapping, uiSpec: physioUi },
  { id: "joinery", domain: joineryDomain, capabilityMapping: joineryMapping, uiSpec: joineryUi },
];

export function getDomainArchitectureFixture(id: string): DomainArchitectureFixture {
  const fixture = DOMAIN_ARCHITECTURE_FIXTURES.find((f) => f.id === id);
  if (!fixture) throw new Error(`unknown domain architecture fixture ${JSON.stringify(id)}`);
  return fixture;
}
