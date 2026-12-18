"use server";

import { revalidatePath } from "next/cache";
import {
  assertValidBlueprint,
  buildSeedRows,
  getLatestBriefRevision,
  saveBriefRevision,
  type AppBlueprint,
  type BriefRevision,
  type SeedRow,
  type SetupData,
} from "../../../../lib/customization-brief";
import { getOrganization, type OrganizationWithProject } from "../../../../lib/orgs";
import { validateSetupData } from "../../../../lib/setup-form";
import { discoverAppBlueprint } from "../../../../worker/discovery";

export type SetupActionOk = {
  ok: true;
  revision: BriefRevision;
  blueprint: AppBlueprint;
  setupData: SetupData;
  seedRows: SeedRow[];
};

export type SetupActionResult = SetupActionOk | { error: string };

function err(message: unknown): { error: string } {
  return { error: message instanceof Error ? message.message : String(message) };
}

function formString(formData: FormData | undefined, key: string): string {
  const value = formData?.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch (e) {
    throw new Error(`${label} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function discoveryProfile(org: OrganizationWithProject): {
  businessName: string;
  businessType: string;
  tagline: string;
} {
  return {
    businessName: org.project?.profile.businessName ?? org.name,
    businessType: org.project?.profile.businessType ?? "services",
    tagline: org.project?.profile.tagline ?? "",
  };
}

function defaultDescription(org: OrganizationWithProject): string {
  const latest = getLatestBriefRevision(org.id);
  return (
    latest?.businessDescription ||
    org.project?.businessDescription ||
    ""
  );
}

function defaultVisualDirection(org: OrganizationWithProject): string {
  return getLatestBriefRevision(org.id)?.visualDirection ?? "";
}

function revalidate(slug: string): void {
  revalidatePath(`/orgs/${slug}/setup`);
  revalidatePath(`/orgs/${slug}`);
  revalidatePath("/orgs");
}

function okResult(revision: BriefRevision): SetupActionOk {
  return {
    ok: true,
    revision,
    blueprint: revision.blueprint,
    setupData: revision.setupData,
    seedRows: revision.seedRows,
  };
}

/** Call the discovery agent, save the generated blueprint as a new revision. */
export async function generateBlueprintAction(
  slug: string,
  formData?: FormData
): Promise<SetupActionResult> {
  try {
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}` };
    const description =
      formString(formData, "businessDescription") || defaultDescription(org);
    if (!description) {
      return { error: "describe the business before generating a blueprint" };
    }
    const visualDirection =
      formString(formData, "visualDirection") || defaultVisualDirection(org);
    const blueprint = await discoverAppBlueprint({
      description,
      profile: discoveryProfile(org),
      visualDirection,
      slug,
    });
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: description,
      visualDirection,
      blueprint,
      setupData: {},
      seedRows: [],
    });
    revalidate(slug);
    return okResult(revision);
  } catch (e) {
    return err(e);
  }
}

/** Validate + save edited blueprint JSON; preserves current/latest setup data. */
export async function saveBlueprintAction(
  slug: string,
  formData?: FormData
): Promise<SetupActionResult> {
  try {
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}` };
    const blueprintJson = formString(formData, "blueprintJson");
    if (!blueprintJson) return { error: "blueprint JSON is required" };
    const blueprint = assertValidBlueprint(parseJson(blueprintJson, "blueprint"));
    const description =
      formString(formData, "businessDescription") || defaultDescription(org);
    const visualDirection =
      formString(formData, "visualDirection") || defaultVisualDirection(org);
    const setupDataJson = formString(formData, "setupDataJson");
    let setupData: SetupData | undefined;
    if (setupDataJson) {
      const parsed = parseJson(setupDataJson, "setup data");
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { error: "setup data must be a JSON object" };
      }
      setupData = parsed as SetupData;
    }
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: description,
      visualDirection,
      blueprint,
      ...(setupData !== undefined ? { setupData } : {}),
    });
    revalidate(slug);
    return okResult(revision);
  } catch (e) {
    return err(e);
  }
}

/** Validate required setup answers, build seed rows and save a new revision. */
export async function saveSetupAction(
  slug: string,
  formData?: FormData
): Promise<SetupActionResult> {
  try {
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}` };
    const latest = getLatestBriefRevision(org.id);
    const blueprintJson = formString(formData, "blueprintJson");
    let blueprint: AppBlueprint;
    if (blueprintJson) {
      blueprint = assertValidBlueprint(parseJson(blueprintJson, "blueprint"));
    } else if (latest) {
      blueprint = latest.blueprint;
    } else {
      return { error: "generate or save a blueprint before saving setup data" };
    }
    const description =
      formString(formData, "businessDescription") || defaultDescription(org);
    const setupDataJson = formString(formData, "setupDataJson");
    if (!setupDataJson) return { error: "setup data is required" };
    const parsedSetup = parseJson(setupDataJson, "setup data");
    if (typeof parsedSetup !== "object" || parsedSetup === null || Array.isArray(parsedSetup)) {
      return { error: "setup data must be a JSON object" };
    }
    const setupData = parsedSetup as SetupData;
    const problems = validateSetupData(blueprint, setupData);
    if (problems.length > 0) {
      return { error: `Setup validation failed: ${problems.join("; ")}` };
    }
    const seedRows = buildSeedRows(blueprint, setupData);
    const visualDirection =
      formString(formData, "visualDirection") || defaultVisualDirection(org);
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: description,
      visualDirection,
      blueprint,
      setupData,
      seedRows,
    });
    revalidate(slug);
    return okResult(revision);
  } catch (e) {
    return err(e);
  }
}
