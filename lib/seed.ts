import { createHash } from "node:crypto";
import { Client } from "pg";
import { getDb, runMigrations } from "./db";
import { assertValidSlug } from "./git";
import { appDatabaseUrl, dbNameFor, provisionDatabase } from "./provision";
import { agencyTemplate } from "./seed-templates/agency";
import { consultingTemplate } from "./seed-templates/consulting";
import { servicesTemplate } from "./seed-templates/services";
import type { BusinessProfile, BusinessType, SeedTemplate } from "./seed-templates/types";

/**
 * Profile-driven preview seed generator (Task 7).
 *
 * Fills each org's preview DB (`bop_org_<slug>`) with business-specific
 * synthetic rows after provisioning. Later tasks (feedback inbox,
 * iteration engine, approval/release) assume seeded orgs exist.
 *
 * Rules (per spec + brief):
 * - Deterministic: fixed-seed RNG, so the same profile always yields the
 *   same rows; UUIDs are UUIDv5 derived from the slug (unique per org).
 * - Never copies production data: every row is generated from the
 *   template word banks + the onboarding business profile.
 * - Preview data persists across versions: nothing here hooks into the
 *   publish path, and re-seeding an existing org is a no-op recount.
 * - Reset is explicit-only: `resetPreviewData` runs solely on operator
 *   action; nothing auto-wipes on publish or re-provision.
 */

const TEMPLATES: Record<BusinessType, SeedTemplate> = {
  consulting: consultingTemplate,
  agency: agencyTemplate,
  services: servicesTemplate,
};

/**
 * VEYRA's five built-in organization roles (mirror of
 * backend/internal/platform/authz/policy.go BuiltInRoles and the frozen
 * migration 000036 backfill). New organizations own these rows; the
 * organization_members FK (organization_id, role) -> roles(organization_id,
 * slug) requires them before any membership insert.
 */
const BUILT_IN_ROLES = [
  { slug: "owner", name: "Owner" },
  { slug: "admin", name: "Administrator" },
  { slug: "manager", name: "Manager" },
  { slug: "employee", name: "Employee" },
  { slug: "external_collaborator", name: "External collaborator" },
] as const;

type BuiltInRoleSlug = (typeof BUILT_IN_ROLES)[number]["slug"];

const ALL_ROLES: readonly BuiltInRoleSlug[] = [
  "owner",
  "admin",
  "manager",
  "employee",
  "external_collaborator",
];

/**
 * Built-in role permission matrix (mirror of authz.SeedPermissions / the
 * 000036 backfill). Seeded preview orgs get the same baseline grants as
 * organizations created through VEYRA's CreateWithOwner path.
 */
const BUILT_IN_ROLE_PERMISSIONS: readonly {
  action: string;
  resource: string;
  roles: readonly BuiltInRoleSlug[];
}[] = [
  { action: "view", resource: "organization", roles: ALL_ROLES },
  { action: "update", resource: "organization", roles: ["owner", "admin"] },
  { action: "invite", resource: "members", roles: ["owner", "admin"] },
  { action: "remove", resource: "members", roles: ["owner", "admin"] },
  { action: "update", resource: "members", roles: ["owner", "admin"] },
  { action: "view", resource: "members", roles: ALL_ROLES },
  { action: "view", resource: "invitations", roles: ["owner", "admin", "manager"] },
  { action: "view", resource: "workspace", roles: ALL_ROLES },
  { action: "create", resource: "workspace", roles: ["owner", "admin", "manager"] },
  { action: "update", resource: "workspace", roles: ["owner", "admin"] },
  { action: "archive", resource: "workspace", roles: ["owner", "admin"] },
  { action: "view", resource: "workspace_members", roles: ALL_ROLES },
  { action: "invite", resource: "workspace_members", roles: ["owner", "admin", "manager"] },
  { action: "remove", resource: "workspace_members", roles: ["owner", "admin", "manager"] },
  { action: "view", resource: "space", roles: ALL_ROLES },
  { action: "create", resource: "space", roles: ["owner", "admin", "manager"] },
  { action: "update", resource: "space", roles: ["owner", "admin", "manager"] },
  { action: "archive", resource: "space", roles: ["owner", "admin"] },
  { action: "view", resource: "folder", roles: ALL_ROLES },
  { action: "create", resource: "folder", roles: ["owner", "admin", "manager"] },
  { action: "update", resource: "folder", roles: ["owner", "admin", "manager"] },
  { action: "archive", resource: "folder", roles: ["owner", "admin"] },
  { action: "view", resource: "list", roles: ALL_ROLES },
  { action: "create", resource: "list", roles: ["owner", "admin", "manager"] },
  { action: "update", resource: "list", roles: ["owner", "admin", "manager"] },
  { action: "archive", resource: "list", roles: ["owner", "admin"] },
  { action: "view", resource: "task", roles: ALL_ROLES },
  { action: "create", resource: "task", roles: ["owner", "admin", "manager", "employee"] },
  { action: "update", resource: "task", roles: ["owner", "admin", "manager", "employee"] },
  { action: "archive", resource: "task", roles: ["owner", "admin", "manager"] },
  { action: "view", resource: "comment", roles: ALL_ROLES },
  { action: "create", resource: "comment", roles: ALL_ROLES },
  { action: "update", resource: "comment", roles: ALL_ROLES },
  { action: "delete", resource: "comment", roles: ALL_ROLES },
  { action: "view", resource: "document", roles: ALL_ROLES },
  { action: "create", resource: "document", roles: ALL_ROLES },
  { action: "update", resource: "document", roles: ALL_ROLES },
  { action: "archive", resource: "document", roles: ALL_ROLES },
  { action: "delete", resource: "document", roles: ALL_ROLES },
  { action: "view", resource: "attachment", roles: ALL_ROLES },
  { action: "create", resource: "attachment", roles: ["owner", "admin", "manager", "employee"] },
  { action: "delete", resource: "attachment", roles: ["owner", "admin", "manager"] },
  { action: "view", resource: "dependency", roles: ALL_ROLES },
  { action: "create", resource: "dependency", roles: ["owner", "admin", "manager", "employee"] },
  { action: "delete", resource: "dependency", roles: ["owner", "admin", "manager", "employee"] },
  { action: "view", resource: "activity", roles: ALL_ROLES },
  { action: "view", resource: "status", roles: ALL_ROLES },
  { action: "create", resource: "status", roles: ["owner", "admin"] },
  { action: "update", resource: "status", roles: ["owner", "admin"] },
  { action: "archive", resource: "status", roles: ["owner", "admin"] },
  { action: "view", resource: "customfield", roles: ALL_ROLES },
  { action: "create", resource: "customfield", roles: ["owner", "admin"] },
  { action: "update", resource: "customfield", roles: ["owner", "admin"] },
  { action: "archive", resource: "customfield", roles: ["owner", "admin"] },
  { action: "view", resource: "savedview", roles: ALL_ROLES },
  { action: "create", resource: "savedview", roles: ALL_ROLES },
  { action: "update", resource: "savedview", roles: ALL_ROLES },
  { action: "delete", resource: "savedview", roles: ALL_ROLES },
  { action: "view", resource: "template", roles: ALL_ROLES },
  { action: "create", resource: "template", roles: ["owner", "admin"] },
  { action: "delete", resource: "template", roles: ["owner", "admin"] },
  { action: "view", resource: "notification", roles: ALL_ROLES },
  { action: "update", resource: "notification", roles: ALL_ROLES },
  { action: "view", resource: "dashboard", roles: ALL_ROLES },
  { action: "view", resource: "search", roles: ALL_ROLES },
  { action: "view", resource: "timeentry", roles: ALL_ROLES },
  { action: "create", resource: "timeentry", roles: ALL_ROLES },
  { action: "update", resource: "timeentry", roles: ALL_ROLES },
  { action: "delete", resource: "timeentry", roles: ALL_ROLES },
];

/**
 * Dev-only login credential hash for seeded users.
 *
 * Only the hash is exported: production code paths must never be able to
 * import the plaintext (the test suite holds it locally for its
 * verify round-trip).
 *
 * The hash must use the format the VEYRA login path accepts: argon2id PHC
 * (`$argon2id$v=19$m=65536,t=3,p=2$<salt>$<key>`) as produced by
 * `backend/internal/platform/password.Hash` (m=65536, t=3, p=2,
 * 16-byte salt, 32-byte key, RawStdEncoding) and checked by
 * `password.Verify`, which parses the params out of the string itself.
 * The constant below is a real argon2id hash of the dev-only password
 * generated with those exact parameters (see task-7 report for details).
 * NEVER use this outside local preview environments.
 */
export const SEED_PASSWORD_HASH =
  "$argon2id$v=19$m=65536,t=3,p=2$UajRDlPod7IBVS6oXAUFHA$ghl+TFQuaZd6I4aRBJrbsxPvCvOHuD38pE1fQC5G2v4";

/** Fixed base timestamp so re-seeds produce identical rows (seq = minutes). */
const SEED_BASE_MS = Date.UTC(2026, 0, 5, 9, 0, 0);

/** Seeded row counts, including domain aliases over VEYRA-native tables. */
export interface SeedCounts {
  users: number;
  workspaces: number;
  spaces: number;
  folders: number;
  lists: number;
  tasks: number;
  savedViews: number;
  templates: number;
  /** Domain entity lists (clients / brands / customers). */
  clients: number;
  /** Project tasks inside client lists (engagements / campaigns / jobs). */
  projects: number;
  /** Billing tasks (VEYRA has no invoices table; these are task rows). */
  invoices: number;
}

export interface SeedResult {
  orgId: string;
  userId: string;
  counts: SeedCounts;
}

/** Counts returned by an explicit preview-data reset. */
export interface ResetCounts {
  users: number;
  workspaces: number;
  spaces: number;
  lists: number;
  tasks: number;
  savedViews: number;
  templates: number;
}

export interface PlannedUser {
  id: string;
  email: string;
  name: string;
  role: string;
  passwordHash: string;
}

export interface PlannedList {
  id: string;
  spaceId: string;
  name: string;
  domain: "client" | "billing" | "internal";
}

export interface PlannedTask {
  id: string;
  listId: string;
  title: string;
  description: string;
  statusId: string;
  priority: "low" | "normal" | "high" | "urgent";
  dueAt: string;
  tags: string[];
  completedAt: string | null;
  assigneeIds: string[];
  createdBy: string;
}

export interface PlannedView {
  id: string;
  listId: string;
  name: string;
  visibility: "personal" | "shared";
  viewType: "list" | "board" | "table";
  config: Record<string, unknown>;
}

export interface SeedPlan {
  slug: string;
  profile: BusinessProfile;
  templateKey: BusinessType;
  org: { id: string; name: string };
  users: PlannedUser[];
  workspace: { id: string; name: string };
  spaces: { id: string; name: string }[];
  statuses: {
    id: string;
    spaceId: string;
    name: string;
    position: number;
    category: string;
    isDefault: boolean;
  }[];
  lists: PlannedList[];
  tasks: PlannedTask[];
  views: PlannedView[];
  blueprint: { id: string; name: string; description: string; snapshot: Record<string, unknown> };
}

/** UUIDv5 (SHA-1, DNS namespace) rendered in canonical 8-4-4-4-12 form. */
export function uuidv5(name: string): string {
  const namespace = Buffer.from("6ba7b8109dad11d180b400c04fd430c8", "hex");
  const digest = createHash("sha1").update(namespace).update(name, "utf8").digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Deterministic per-org UUID for a seed entity. Unique per org via slug. */
export function seedUuid(slug: string, ...parts: string[]): string {
  return uuidv5(`veyra-seed:${slug}:${parts.join(":")}`);
}

/** Fixed-seed PRNG (mulberry32 over an FNV-1a hash of the seed string). */
export function rngFor(seed: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function slugifyBusiness(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function resolveTemplate(profile: BusinessProfile): SeedTemplate {
  const template = (profile as { businessType?: string }).businessType
    ? TEMPLATES[profile.businessType as BusinessType]
    : undefined;
  if (!template) {
    throw new Error(
      `unknown businessType ${JSON.stringify((profile as { businessType?: unknown }).businessType)}: want one of consulting, agency, services`
    );
  }
  return template;
}

/**
 * Pure deterministic plan: same (slug, profile) always yields the same
 * rows and ids. No I/O — safe to call anywhere (tests, UI previews).
 */
export function buildSeedPlan(slug: string, profile: BusinessProfile): SeedPlan {
  assertValidSlug(slug);
  if (!profile || profile.businessName.trim().length === 0) {
    throw new Error("business profile needs a non-empty businessName");
  }
  const template = resolveTemplate(profile);
  const businessName = profile.businessName.trim();
  const biz = slugifyBusiness(businessName) || slug;
  const rng = rngFor(`${slug}:${template.key}`);
  const rand = (n: number): number => Math.floor(rng() * n);

  const org = { id: seedUuid(slug, "org"), name: businessName };
  const roles = ["owner", "manager", "employee", "employee", "employee"];
  const users: PlannedUser[] = template.team.map((name, i) => ({
    id: seedUuid(slug, "user", String(i)),
    email: `${name.toLowerCase().replace(/[^a-z]+/g, ".").replace(/^\.|\.$/g, "")}@${biz}.example.com`,
    name,
    role: roles[Math.min(i, roles.length - 1)],
    passwordHash: SEED_PASSWORD_HASH,
  }));
  const ownerId = users[0].id;

  const workspace = { id: seedUuid(slug, "workspace"), name: `${businessName} HQ` };
  const workSpace = { id: seedUuid(slug, "space", "work"), name: template.spaces.work };
  const opsSpace = { id: seedUuid(slug, "space", "ops"), name: template.spaces.operations };

  // Canonical space-level statuses (mirror backend migration 000012
  // defaults) so every seeded task maps to a status in its space.
  const statusDefs = [
    { name: "todo", position: 0, category: "not_started", isDefault: true },
    { name: "in_progress", position: 1, category: "active", isDefault: false },
    { name: "done", position: 2, category: "done", isDefault: false },
  ];
  const statuses = [workSpace, opsSpace].flatMap((space) =>
    statusDefs.map((s) => ({
      id: seedUuid(slug, "status", space.id, s.name),
      spaceId: space.id,
      ...s,
    }))
  );
  const statusIdFor = (spaceId: string, name: string): string =>
    statuses.find((s) => s.spaceId === spaceId && s.name === name)?.id as string;

  const lists: PlannedList[] = [];
  const tasks: PlannedTask[] = [];
  let seq = 0;
  const at = (): string => new Date(SEED_BASE_MS + seq++ * 60_000).toISOString();
  const priorities = ["low", "normal", "high", "urgent"] as const;

  const pickStatus = (): string => {
    const r = rng();
    if (r < 0.4) return "todo";
    if (r < 0.75) return "in_progress";
    return "done";
  };
  const pickPriority = (): (typeof priorities)[number] => {
    const r = rng();
    if (r < 0.15) return "low";
    if (r < 0.6) return "normal";
    if (r < 0.85) return "high";
    return "urgent";
  };

  const addTask = (
    list: PlannedList,
    spaceId: string,
    title: string,
    description: string,
    tag: string,
    index: number
  ): void => {
    const status = pickStatus();
    const id = seedUuid(slug, "task", list.id, String(index));
    const primary = users[index % users.length].id;
    const secondary = users[(index * 2 + 1) % users.length].id;
    const assigneeIds = primary === secondary || rng() > 0.4 ? [primary] : [primary, secondary];
    tasks.push({
      id,
      listId: list.id,
      title,
      description,
      statusId: statusIdFor(spaceId, status),
      priority: pickPriority(),
      dueAt: new Date(SEED_BASE_MS + (7 + rand(21)) * 86_400_000).toISOString(),
      tags: [tag, template.projectNoun],
      completedAt: status === "done" ? at() : null,
      assigneeIds,
      createdBy: ownerId,
    });
  };

  // Work space: one list per client, project tasks rotated per client.
  template.clients.forEach((client, ci) => {
    const list: PlannedList = {
      id: seedUuid(slug, "list", "client", String(ci)),
      spaceId: workSpace.id,
      name: client,
      domain: "client",
    };
    lists.push(list);
    const clientTag = slugifyBusiness(client) || `client-${ci}`;
    for (let i = 0; i < template.tasksPerClient; i++) {
      const title = template.projectTasks[(ci + i) % template.projectTasks.length];
      addTask(list, workSpace.id, title, `${template.projectNoun} for ${client} — ${businessName}`, clientTag, i);
    }
  });

  // Operations space: billing + internal lists verbatim from the template.
  template.operationsLists.forEach((spec, li) => {
    const list: PlannedList = {
      id: seedUuid(slug, "list", "ops", String(li)),
      spaceId: opsSpace.id,
      name: spec.name,
      domain: spec.domain === "billing" ? "billing" : "internal",
    };
    lists.push(list);
    spec.tasks.forEach((title, i) =>
      addTask(list, opsSpace.id, title, `${businessName} ${spec.name.toLowerCase()}`, "operations", i)
    );
  });

  const clientLists = lists.filter((l) => l.domain === "client");
  const views: PlannedView[] = clientLists.slice(0, 2).map((list, i) => ({
    id: seedUuid(slug, "view", list.id),
    listId: list.id,
    name: i === 0 ? "Pipeline" : "All items",
    visibility: i === 0 ? "shared" : "personal",
    viewType: i === 0 ? "board" : "table",
    config: i === 0 ? { groupBy: "status" } : { sort: "dueAt" },
  }));

  const blueprint = {
    id: seedUuid(slug, "blueprint"),
    name: `${businessName} ${template.blueprintName}`,
    description: `Reusable ${template.projectNoun} blueprint for ${businessName}`,
    snapshot: {
      template: template.blueprintName,
      businessType: template.key,
      clientNoun: template.clientNoun,
      projectNoun: template.projectNoun,
      lists: template.clients,
      fields: ["budget", "start_date", "owner"],
    },
  };

  return {
    slug,
    profile,
    templateKey: template.key,
    org,
    users,
    workspace,
    spaces: [workSpace, opsSpace],
    statuses,
    lists,
    tasks,
    views,
    blueprint,
  };
}

function planCounts(plan: SeedPlan): SeedCounts {
  const clientListIds = new Set(plan.lists.filter((l) => l.domain === "client").map((l) => l.id));
  const billingListIds = new Set(plan.lists.filter((l) => l.domain === "billing").map((l) => l.id));
  return {
    users: plan.users.length,
    workspaces: 1,
    spaces: plan.spaces.length,
    folders: 0,
    lists: plan.lists.length,
    tasks: plan.tasks.length,
    savedViews: plan.views.length,
    templates: 1,
    clients: clientListIds.size,
    projects: plan.tasks.filter((t) => clientListIds.has(t.listId)).length,
    invoices: plan.tasks.filter((t) => billingListIds.has(t.listId)).length,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Connect as the app role (RLS enforced; caller sets app.organization_id). */
function appClient(dbName: string): Client {
  return new Client({ connectionString: appDatabaseUrl(dbName) });
}

/** Guard: org ids are generator-produced UUIDs, safe to SET as a GUC. */
function orgGuc(orgId: string): string {
  if (!UUID_RE.test(orgId)) throw new Error(`refusing to SET GUC to non-uuid org id ${JSON.stringify(orgId)}`);
  return orgId;
}

/**
 * Seed the five built-in roles and their permission matrix for a freshly
 * inserted organization, mirroring VEYRA's CreateWithOwner path. Must run
 * before organization_members (composite FK on organization_id, role).
 */
async function seedBuiltInRoles(client: Client, orgId: string): Promise<void> {
  // Older VEYRA checkouts (before migration 000036) have no roles table and
  // enforce membership roles with a CHECK constraint instead. Only seed
  // the DB-backed built-ins when the schema actually has them.
  const present = await client.query("SELECT to_regclass('public.roles') IS NOT NULL AS present");
  if (!(present.rows[0] as { present: boolean }).present) return;
  for (const role of BUILT_IN_ROLES) {
    await client.query(
      "INSERT INTO roles (organization_id, slug, name, is_system) VALUES ($1, $2, $3, true)",
      [orgId, role.slug, role.name]
    );
  }
  const grants = BUILT_IN_ROLE_PERMISSIONS.flatMap((p) =>
    p.roles.map((role) => ({ role, action: p.action, resource: p.resource }))
  );
  await client.query(
    `INSERT INTO role_permissions (organization_id, role_id, action, resource)
     SELECT $1, r.id, p.action, p.resource
       FROM roles r
       JOIN unnest($2::text[], $3::text[], $4::text[])
         AS p(role_slug, action, resource) ON r.slug = p.role_slug
      WHERE r.organization_id = $1`,
    [
      orgId,
      grants.map((g) => g.role),
      grants.map((g) => g.action),
      grants.map((g) => g.resource),
    ]
  );
}

async function insertPlan(client: Client, plan: SeedPlan): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL app.organization_id = '${orgGuc(plan.org.id)}'`);
    await client.query("INSERT INTO organizations (id, name) VALUES ($1, $2)", [plan.org.id, plan.org.name]);
    await seedBuiltInRoles(client, plan.org.id);
    for (const u of plan.users) {
      await client.query("INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, $3, $4)", [
        u.id,
        u.email,
        u.passwordHash,
        u.name,
      ]);
    }
    for (const u of plan.users) {
      await client.query(
        "INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1, $2, $3)",
        [plan.org.id, u.id, u.role]
      );
    }
    await client.query("INSERT INTO workspaces (id, organization_id, name) VALUES ($1, $2, $3)", [
      plan.workspace.id,
      plan.org.id,
      plan.workspace.name,
    ]);
    for (const u of plan.users) {
      await client.query(
        "INSERT INTO workspace_members (organization_id, workspace_id, user_id) VALUES ($1, $2, $3)",
        [plan.org.id, plan.workspace.id, u.id]
      );
    }
    for (const s of plan.spaces) {
      await client.query("INSERT INTO spaces (id, organization_id, workspace_id, name) VALUES ($1, $2, $3, $4)", [
        s.id,
        plan.org.id,
        plan.workspace.id,
        s.name,
      ]);
    }
    for (const st of plan.statuses) {
      await client.query(
        "INSERT INTO task_statuses (id, organization_id, scope, space_id, name, position, category, is_default) VALUES ($1, $2, 'space', $3, $4, $5, $6, $7)",
        [st.id, plan.org.id, st.spaceId, st.name, st.position, st.category, st.isDefault]
      );
    }
    for (const l of plan.lists) {
      await client.query(
        "INSERT INTO lists (id, organization_id, space_id, name) VALUES ($1, $2, $3, $4)",
        [l.id, plan.org.id, l.spaceId, l.name]
      );
    }
    for (const t of plan.tasks) {
      await client.query(
        "INSERT INTO tasks (id, organization_id, list_id, title, description, status_id, priority, due_at, tags, completed_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
        [
          t.id,
          plan.org.id,
          t.listId,
          t.title,
          t.description,
          t.statusId,
          t.priority,
          t.dueAt,
          t.tags,
          t.completedAt,
          t.createdBy,
        ]
      );
      for (const assignee of t.assigneeIds) {
        await client.query(
          "INSERT INTO task_assignees (organization_id, task_id, user_id) VALUES ($1, $2, $3)",
          [plan.org.id, t.id, assignee]
        );
      }
    }
    for (const v of plan.views) {
      await client.query(
        "INSERT INTO saved_views (id, organization_id, list_id, owner_id, name, visibility, view_type, config) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [
          v.id,
          plan.org.id,
          v.listId,
          plan.users[0].id,
          v.name,
          v.visibility,
          v.viewType,
          JSON.stringify(v.config),
        ]
      );
    }
    await client.query(
      "INSERT INTO templates (id, organization_id, created_by, name, description, snapshot) VALUES ($1, $2, $3, $4, $5, $6)",
      [
        plan.blueprint.id,
        plan.org.id,
        plan.users[0].id,
        plan.blueprint.name,
        plan.blueprint.description,
        JSON.stringify(plan.blueprint.snapshot),
      ]
    );
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* already failed */
    }
    throw err;
  }
}

/** Recount what actually exists (exact for domain aliases via plan ids). */
async function recount(client: Client, plan: SeedPlan): Promise<SeedCounts> {
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL app.organization_id = '${orgGuc(plan.org.id)}'`);
    const userCount = async (): Promise<number> => {
      // users is a global (non-tenant) table: count seed users via membership.
      const { rows } = await client.query(
        "SELECT COUNT(*)::int AS n FROM users u JOIN organization_members m ON m.user_id = u.id WHERE m.organization_id = $1",
        [plan.org.id]
      );
      return (rows[0] as { n: number }).n;
    };
    const count = async (table: string): Promise<number> => {
      const { rows } = await client.query(
        `SELECT COUNT(*)::int AS n FROM ${table} WHERE organization_id = $1`,
        [plan.org.id]
      );
      return (rows[0] as { n: number }).n;
    };
    const present = async (table: string, ids: string[]): Promise<number> => {
      if (ids.length === 0) return 0;
      const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE id = ANY($1::uuid[])`, [
        ids,
      ]);
      return (rows[0] as { n: number }).n;
    };
    const clientListIds = plan.lists.filter((l) => l.domain === "client").map((l) => l.id);
    const billingListIds = plan.lists.filter((l) => l.domain === "billing").map((l) => l.id);
    const projectTaskIds = plan.tasks.filter((t) => clientListIds.includes(t.listId)).map((t) => t.id);
    const invoiceTaskIds = plan.tasks.filter((t) => billingListIds.includes(t.listId)).map((t) => t.id);
    // Sequential: a single pg Client cannot run concurrent queries.
    const users = await userCount();
    const workspaces = await count("workspaces");
    const spaces = await count("spaces");
    const lists = await count("lists");
    const tasks = await count("tasks");
    const savedViews = await count("saved_views");
    const templates = await count("templates");
    const clients = await present("lists", clientListIds);
    const projects = await present("tasks", projectTaskIds);
    const invoices = await present("tasks", invoiceTaskIds);
    await client.query("COMMIT");
    return { users, workspaces, spaces, folders: 0, lists, tasks, savedViews, templates, clients, projects, invoices };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* already failed */
    }
    throw err;
  }
}

/** Record seed status in the Builder control-plane DB (status only). */
function markDataEnvironment(slug: string, dbName: string, status: "seeded" | "provisioned"): void {
  runMigrations();
  const db = getDb();
  const org = db.prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as
    | { id: number }
    | undefined;
  if (!org) return;
  const info = db
    .prepare("UPDATE preview_data_environments SET status = ? WHERE organization_id = ? AND db_name = ?")
    .run(status, org.id, dbName);
  if (info.changes === 0) {
    db.prepare(
      "INSERT INTO preview_data_environments (organization_id, db_name, status) VALUES (?, ?, ?)"
    ).run(org.id, dbName, status);
  }
}

/**
 * Seed the org preview DB from the onboarding business profile.
 * Idempotent: a fully-provisioned DB is ensured first (via
 * provisionDatabase), and an already-seeded org is recounted, never
 * duplicated. Preview data persists across versions — this never wipes.
 */
export async function seedPreviewDb(slug: string, profile: BusinessProfile): Promise<SeedResult> {
  const plan = buildSeedPlan(slug, profile);
  const { dbName } = await provisionDatabase(slug);
  const client = appClient(dbName);
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL app.organization_id = '${orgGuc(plan.org.id)}'`);
    const existing = await client.query("SELECT id FROM organizations WHERE id = $1", [plan.org.id]);
    const alreadySeeded = (existing.rowCount ?? 0) > 0;
    await client.query("COMMIT");
    if (!alreadySeeded) {
      await insertPlan(client, plan);
    }
    const counts = await recount(client, plan);
    markDataEnvironment(slug, dbName, "seeded");
    return { orgId: plan.org.id, userId: plan.users[0].id, counts };
  } finally {
    await client.end();
  }
}

/**
 * Explicit-only preview data reset. Deletes exactly the seeded org's
 * rows from its preview DB (FK-safe order), then flips the control-plane
 * status back to "provisioned". Never called from the publish path —
 * preview data survives version flips; only an operator calls this.
 * No-op (zero counts) when the DB or org does not exist.
 */
export async function resetPreviewData(slug: string): Promise<ResetCounts> {
  assertValidSlug(slug);
  const dbName = dbNameFor(slug);
  const orgId = seedUuid(slug, "org");
  const zero: ResetCounts = {
    users: 0,
    workspaces: 0,
    spaces: 0,
    lists: 0,
    tasks: 0,
    savedViews: 0,
    templates: 0,
  };
  const client = appClient(dbName);
  try {
    await client.connect();
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "3D000") return zero;
    throw err;
  }
  try {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL app.organization_id = '${orgGuc(orgId)}'`);
      const existing = await client.query("SELECT id FROM organizations WHERE id = $1", [orgId]);
      if ((existing.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return zero;
      }
      const count = async (table: string): Promise<number> => {
        const { rows } = await client.query(
          `SELECT COUNT(*)::int AS n FROM ${table} WHERE organization_id = $1`,
          [orgId]
        );
        return (rows[0] as { n: number }).n;
      };
      // Sequential: a single pg Client cannot run concurrent queries.
      const users = await client
        .query("SELECT COUNT(*)::int AS n FROM users u JOIN organization_members m ON m.user_id = u.id WHERE m.organization_id = $1", [orgId])
        .then((r) => (r.rows[0] as { n: number }).n);
      const workspaces = await count("workspaces");
      const spaces = await count("spaces");
      const lists = await count("lists");
      const tasks = await count("tasks");
      const savedViews = await count("saved_views");
      const templates = await count("templates");
      const memberIds = (
        await client.query("SELECT user_id AS id FROM organization_members WHERE organization_id = $1", [orgId])
      ).rows as { id: string }[];
      // FK-safe deletion order: leaves first, org + users last.
      await client.query("DELETE FROM task_assignees WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM tasks WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM saved_views WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM templates WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM task_statuses WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM lists WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM folders WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM spaces WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM workspace_members WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM workspaces WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM organization_members WHERE organization_id = $1", [orgId]);
      await client.query("DELETE FROM organizations WHERE id = $1", [orgId]);
      for (const m of memberIds) {
        await client.query("DELETE FROM users WHERE id = $1", [m.id]);
      }
      await client.query("COMMIT");
      markDataEnvironment(slug, dbName, "provisioned");
      return { users, workspaces, spaces, lists, tasks, savedViews, templates };
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* already failed */
      }
      throw err;
    }
  } finally {
    await client.end();
  }
}
