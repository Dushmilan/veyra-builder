import { getDb, runMigrations } from "./db";
// NOTE: the plan names lib/provision.ts as the source of assertValidSlug,
// but it is defined in lib/git.ts (provision.ts only imports it and does
// not re-export it) — import from the defining module, no regex duplication.
import { assertValidSlug } from "./git";

/** Business verticals the Builder knows how to generate a preview for. */
export type BusinessType = "consulting" | "agency" | "services";

/** Stored project profile (customization_projects.business_profile_json). */
export interface BusinessProfile {
  businessName: string;
  businessType: BusinessType;
  tagline?: string;
}

export interface CreateOrganizationInput {
  name: string;
  slug: string;
  businessType: BusinessType;
  tagline?: string;
  tokenBudget: number;
  /** Optional free-text description of the business (any domain). */
  businessDescription?: string;
}

export interface CreatedOrganization {
  id: number;
  slug: string;
  name: string;
  projectId: number;
  sessionId: number;
}

export interface OrganizationRow {
  id: number;
  slug: string;
  name: string;
  created_at: string;
}

export interface ProjectRow {
  id: number;
  organization_id: number;
  name: string;
  profile: BusinessProfile;
  status: string;
  businessDescription: string | null;
}

export interface SessionRow {
  id: number;
  project_id: number;
  status: string;
  token_budget: number;
  tokens_reserved: number;
  created_at: string;
}

/** Org with its project and (when present) its open session. */
export interface OrganizationWithProject extends OrganizationRow {
  project: ProjectRow | null;
  session: SessionRow | null;
}

function parseProfile(json: string): BusinessProfile {
  return JSON.parse(json ?? "{}") as BusinessProfile;
}

/**
 * Create an organization with its customization project (business profile)
 * and an open session carrying the token budget — all in one transaction.
 * Rejects slugs that fail the shared assertValidSlug rule and duplicate
 * slugs (UNIQUE guard doubles as a race backstop).
 */
export function createOrganization(input: CreateOrganizationInput): CreatedOrganization {
  assertValidSlug(input.slug);
  runMigrations();
  const db = getDb();
  const existing = db
    .prepare("SELECT id FROM organizations WHERE slug = ?")
    .get(input.slug) as { id: number } | undefined;
  if (existing) {
    throw new Error(`organization with slug ${JSON.stringify(input.slug)} already exists`);
  }
  const profile: BusinessProfile = {
    businessName: input.name,
    businessType: input.businessType,
    ...(input.tagline !== undefined ? { tagline: input.tagline } : {}),
  };
  const tx = db.transaction(
    (name: string, slug: string, profileJson: string, budget: number, description: string | null) => {
      const org = db
        .prepare("INSERT INTO organizations (slug, name) VALUES (?, ?) RETURNING id")
        .get(slug, name) as { id: number };
      const project = db
        .prepare(
          "INSERT INTO customization_projects (organization_id, name, business_profile_json, business_description) VALUES (?, ?, ?, ?) RETURNING id"
        )
        .get(org.id, name, profileJson, description) as { id: number };
      const session = db
        .prepare(
          "INSERT INTO customization_sessions (project_id, status, token_budget) VALUES (?, 'open', ?) RETURNING id"
        )
        .get(project.id, budget) as { id: number };
      return { orgId: org.id, projectId: project.id, sessionId: session.id };
    }
  );
  const description =
    typeof input.businessDescription === "string" && input.businessDescription.trim().length > 0
      ? input.businessDescription.trim()
      : null;
  const ids = tx(input.name, input.slug, JSON.stringify(profile), input.tokenBudget, description);
  return { id: ids.orgId, slug: input.slug, name: input.name, projectId: ids.projectId, sessionId: ids.sessionId };
}

function projectForOrg(db: ReturnType<typeof getDb>, orgId: number): ProjectRow | null {
  const row = db
    .prepare(
      "SELECT id, organization_id, name, business_profile_json, status, business_description FROM customization_projects WHERE organization_id = ? ORDER BY id ASC LIMIT 1"
    )
    .get(orgId) as
    | {
        id: number;
        organization_id: number;
        name: string;
        business_profile_json: string;
        status: string;
        business_description: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    organization_id: row.organization_id,
    name: row.name,
    profile: parseProfile(row.business_profile_json),
    status: row.status,
    businessDescription: row.business_description ?? null,
  };
}

function openSessionForProject(db: ReturnType<typeof getDb>, projectId: number): SessionRow | null {
  const row = db
    .prepare(
      "SELECT id, project_id, status, token_budget, tokens_reserved, created_at FROM customization_sessions WHERE project_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1"
    )
    .get(projectId) as SessionRow | undefined;
  return row ?? null;
}

/** Load an org with its project and open session; null when the slug is unknown. */
export function getOrganization(slug: string): OrganizationWithProject | null {
  runMigrations();
  const db = getDb();
  const org = db
    .prepare("SELECT id, slug, name, created_at FROM organizations WHERE slug = ?")
    .get(slug) as OrganizationRow | undefined;
  if (!org) return null;
  const project = projectForOrg(db, org.id);
  const session = project ? openSessionForProject(db, project.id) : null;
  return { ...org, project, session };
}

/** All orgs, newest first. */
export function listOrganizations(): OrganizationRow[] {
  runMigrations();
  return getDb()
    .prepare("SELECT id, slug, name, created_at FROM organizations ORDER BY id DESC")
    .all() as OrganizationRow[];
}

/** The org's open session row, or null when there is none (or no org). */
export function getActiveSession(slug: string): SessionRow | null {
  runMigrations();
  const db = getDb();
  const org = db.prepare("SELECT id FROM organizations WHERE slug = ?").get(slug) as
    | { id: number }
    | undefined;
  if (!org) return null;
  const project = projectForOrg(db, org.id);
  if (!project) return null;
  return openSessionForProject(db, project.id);
}
