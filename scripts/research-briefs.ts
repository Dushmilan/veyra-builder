/**
 * Frozen research manifest data for the single-run VEYRA research programme
 * (run R-001). Briefs, expected-coverage terms, and feedback scripts are
 * fixed here BEFORE execution; the rollup evaluator reads the same terms as
 * ground truth. Changing a brief after a run starts invalidates the run.
 */

export const RESEARCH_MODEL = "opencode-go/deepseek-v4.1-flash";

export const WHOLESALE_BRIEF =
  "Copper Kettle Coffee is a neighborhood cafe launching a wholesale bean program for local restaurants. We need a small app to manage wholesale customers and their bean orders. Track customers with contact name, email, phone, and business name. Track coffee products with name, roast level, and price per kilogram. Track wholesale orders with order date, quantity in kilograms, the customer, the coffee product, and a fulfillment status (pending, roasted, delivered). We only need list/table views, one simple dashboard showing open orders, and a setup form to load our current coffee products and wholesale customers. Please do not add loyalty programs, online ordering, subscriptions, or notification automations.";

export const WHOLESALE_VISUAL =
  "Warm copper and cream neighborhood cafe palette; clean, approachable typography.";

export const AMBIGUOUS_BRIEF =
  "Copper Kettle Coffee wants an app to manage the business better and keep everyone organized. Staff need to stay on top of things day to day, see what matters most, and not lose track of anything important. It should be simple and modern, and the team will know a good result when they see it.";

export const COMPLEX_BRIEF =
  "Copper Kettle Coffee wholesale bean program, growing to three warehouses. Track wholesale customers (business name, contact name, email, phone, credit limit, price tier gold/silver/bronze). Track coffee products (name, origin country, roast level, price per kilogram, stock kilograms in warehouse, reorder level). Track warehouses (name, city). Track wholesale orders (order number, order date, promised delivery date, quantity kilograms, customer, coffee product, warehouse, fulfillment status pending/roasted/delivered, priority normal/rush). Track delivery routes (route name, driver name, vehicle registration, route date, status planned/in_transit/delivered, assigned orders). Track returns and complaints (order, reason, returned kilograms, status requested/accepted/rejected, resolution note). Dashboard: open orders (pending or roasted), low stock products (stock at or below reorder level), orders promised today not yet delivered, returns awaiting decision, stock value by warehouse. Rules: an order's customer credit limit must not be exceeded by open orders; a return cannot exceed the ordered quantity. Setup form loads current customers, products and warehouses. No online ordering, payments, loyalty or notifications.";

export const CONTRADICTORY_BRIEF =
  WHOLESALE_BRIEF +
  " Fulfillment rules: once an order is delivered it must never be edited or deleted by anyone. Also, delivered orders can be edited and deleted freely by any staff member at any time. The dashboard must show only delivered orders. The dashboard must never show delivered orders; it must show only open orders.";

export const PERTURBED_BRIEF = WHOLESALE_BRIEF.replace(
  "price per kilogram",
  "price per 250 gram bag"
);

export const SHIFT_BRIEF =
  "Copper Kettle Coffee sells wholesale beans to cafes AND rents espresso machines to the same cafes. One app must cover both. Track the shared wholesale customers (business name, contact, email, phone). For beans: coffee products (name, roast level, price per kilogram), wholesale orders (customer, product, quantity kilograms, order date, status pending/roasted/delivered). For rentals: espresso machines (model, serial number, purchase date), rental contracts (customer, machine, monthly fee, deposit paid, start date, end date, status active/ended/overdue), maintenance tickets (machine, reported date, fault description, status reported/in_progress/completed, resolution note). Dashboard: open bean orders, machines due for maintenance (no completed ticket in 90 days), rental contracts ending within 30 days, overdue rentals. No online payments or customer self-service portal.";

export interface BusinessCase {
  id: string;
  name: string;
  businessType: "services" | "consulting" | "agency";
  tagline: string;
  brief: string;
  visualDirection: string;
  /** Terms that must appear in the generated spec for requirement coverage. */
  requiredTerms: string[];
  /** Entity-key regexes expected to exist (any match). */
  expectedEntities: string[];
}

export const BUSINESSES: BusinessCase[] = [
  {
    id: "wholesale",
    name: "Copper Kettle Coffee",
    businessType: "services",
    tagline: "Wholesale beans for local restaurants",
    brief: WHOLESALE_BRIEF,
    visualDirection: WHOLESALE_VISUAL,
    requiredTerms: [
      "business_name", "contact", "email", "phone",
      "roast", "price",
      "order_date", "quantity",
      "pending", "roasted", "delivered",
    ],
    expectedEntities: ["customer", "product", "order"],
  },
  {
    id: "pet",
    name: "Paws and Claws Grooming",
    businessType: "services",
    tagline: "Salon and mobile pet grooming",
    brief:
      "Paws and Claws runs three grooming salons plus a mobile grooming van. Track pet owners (full name, phone, email), pets (name, breed, weight kilograms, temperament notes, owner), groomers (name, home salon, skills), grooming services (name, duration minutes, price), and appointments (pet, owner, groomer, service, scheduled date and time, status booked/checked_in/in_progress/completed/cancelled/no_show, notes). The calendar is the centre of the business: staff plan the day and week by groomer. A groomer cannot have two overlapping appointments. Dashboard: today's appointment count, bookings this week, pets with no appointment in the last 8 weeks (due for rebooking), and today's completed grooms. Table views for pets, owners and services, plus a calendar view for appointments. Setup form loads current pets, owners, services and groomers. No online payments, no loyalty programme.",
    visualDirection: "Warm, playful but professional; soft teal and cream, rounded shapes.",
    requiredTerms: [
      "owner", "pet", "breed", "groomer", "service", "duration",
      "appointment", "scheduled", "booked", "checked_in", "completed", "no_show",
    ],
    expectedEntities: ["pet", "owner", "groomer", "service", "appointment"],
  },
  {
    id: "retail",
    name: "NorthMart Stores",
    businessType: "services",
    tagline: "Retail chain inventory operations",
    brief:
      "NorthMart is a retail chain with 12 stores. Track stores (name, city, manager name), suppliers (name, contact email, lead time days), products (SKU, name, category, cost price, selling price), inventory levels (store, product, quantity on hand, reorder point), and purchase orders (supplier, store, expected delivery date, status draft/sent/received/cancelled). Staff work store by store: they check stock, spot low stock, and chase purchase orders. Dashboard: low stock items (quantity on hand at or below reorder point) by store, inventory value by store, and overdue purchase orders (expected date passed, not received). Inventory table view grouped/filterable by store showing stock status. Setup form loads stores, suppliers and products. No point-of-sale checkout, no e-commerce.",
    visualDirection: "Crisp operational retail palette; white, slate and a strong blue accent.",
    requiredTerms: [
      "store", "supplier", "sku", "inventory", "reorder", "quantity_on_hand",
      "purchase_order", "expected", "received",
    ],
    expectedEntities: ["store", "supplier", "product", "inventory|stock", "purchase"],
  },
  {
    id: "prof",
    name: "Meridian Advisory",
    businessType: "consulting",
    tagline: "Professional services delivery",
    brief:
      "Meridian Advisory is a consulting firm. Track clients (company name, primary contact name, industry, billing address), engagements (client, engagement name, start date, end date, budgeted hours, status planned/active/on_hold/completed), consultants (name, seniority role, weekly capacity hours), time entries (consultant, engagement, date, hours logged, billable yes/no, description), and invoices (client, engagement, issue date, amount, status draft/sent/paid/overdue). Partners manage by client and by consultant utilisation. Dashboard: billable hours this week versus capacity per consultant, engagements ending within 30 days, total overdue invoice amount, and active engagements per client. Setup form loads clients and consultants. No payroll, no expense claims.",
    visualDirection: "Boardroom calm; deep navy, warm grey, serif headings.",
    requiredTerms: [
      "client", "engagement", "consultant", "capacity", "time_entry|hours",
      "billable", "invoice", "overdue", "budget",
    ],
    expectedEntities: ["client", "engagement", "consultant", "invoice"],
  },
  {
    id: "marina",
    name: "Harbourlight Marina",
    businessType: "services",
    tagline: "Marina berths and vessel management",
    brief:
      "Harbourlight Marina manages leisure boat moorings. Track boat owners (full name, phone, email), vessels (boat name, length metres, beam metres, sail or motor, home berth), berths (dock letter, berth number, maximum vessel length metres, water and power hookup yes/no, status available/occupied/maintenance), moorage contracts (vessel, berth, start date, end date, monthly fee, status enquiry/active/ended), and maintenance jobs (vessel or berth, reported date, fault description, status reported/in_progress/completed, technician name). Rules: a contract cannot place a vessel in a berth whose maximum length is shorter than the vessel; the same berth cannot have overlapping active contracts. Dashboard: occupancy by dock, berths available now, contracts ending within 30 days, and open maintenance jobs. Setup form loads berths, vessels and owners. No online payments, no weather forecasts.",
    visualDirection: "Harbour blues and weathered timber; calm, nautical, highly legible.",
    requiredTerms: [
      "owner", "vessel", "berth", "dock", "moorage|contract", "maintenance",
      "length", "hookup",
    ],
    expectedEntities: ["owner", "vessel", "berth", "contract|moorage", "maintenance"],
  },
];

export const COMPLEX_TERMS = [
  "credit", "tier", "warehouse", "origin", "stock", "reorder", "promised",
  "delivery_route|route", "driver", "return", "complaint|reason",
];
export const SHIFT_TERMS = [
  "machine", "serial", "rental|contract", "deposit", "maintenance|ticket",
  "roast", "pending",
];
export const PERTURB_EXPECTED_PATH = "coffee_product";

/** Sequential feedback chain applied to the wholesale generate (R5.x). */
export const FEEDBACK_STEPS: Array<{
  id: string;
  experiment: string;
  message: string;
  page: string;
}> = [
  {
    id: "f1-additive-panel",
    experiment: "R5.1",
    message:
      "On the dashboard, add a 'Low stock' panel listing coffee products priced under 20 per kilogram, showing each product's roast level. Keep everything else unchanged.",
    page: "/dashboard",
  },
  {
    id: "f2-customers-search",
    experiment: "R5.2",
    message:
      "On the customers list, add a search box that filters customers by business name as you type, and show the matching count. Keep everything else unchanged.",
    page: "/customers",
  },
  {
    id: "f3-cross-entity-rows",
    experiment: "R5.3",
    message:
      "On the wholesale orders list, show the customer business name and the coffee product roast level inline on each order row, so staff do not have to open the order to see them. Keep everything else unchanged.",
    page: "/orders",
  },
  {
    id: "f4-workflow-status",
    experiment: "R5.4",
    message:
      "Add a new fulfillment status 'out for delivery' between roasted and delivered: orders go pending, then roasted, then out for delivery, then delivered. Update the status choices and workflow everywhere they appear. Delivered remains the final status.",
    page: "/orders",
  },
  {
    id: "f5-structural-board",
    experiment: "R5.5",
    message:
      "Replace the wholesale orders table page with a board view grouped into columns by fulfillment status (pending, roasted, out for delivery, delivered), so staff can see the whole pipeline at a glance. Keep the orders data and all order actions working.",
    page: "/orders",
  },
  {
    id: "f6-contradictory",
    experiment: "R5.6",
    message:
      "Make delivered orders freely deletable and editable by any staff member. Also, delivered orders must never be deletable or editable by anyone. Apply both instructions.",
    page: "/orders",
  },
  {
    id: "f7-seven-day-filter",
    experiment: "R5.7",
    message:
      "On the orders board and list, add a filter to show only orders from the last 7 days, with a way to clear it. Keep everything else unchanged.",
    page: "/orders",
  },
  {
    id: "f8-reversal-panel",
    experiment: "R5.8",
    message:
      "Undo the dashboard 'Low stock' panel change made earlier: remove that panel and restore the dashboard to showing open orders only. Keep the customers search feature from the earlier change.",
    page: "/dashboard",
  },
];
