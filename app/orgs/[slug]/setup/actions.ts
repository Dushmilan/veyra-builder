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
import {
  getBlockingSpecDecisions,
  getSpecProvenance,
  resolveSpecDecision,
  saveSpecProvenance,
} from "../../../../lib/spec-provenance-store";
import {
  normalizeProvenance,
  type SpecDecision,
  type SpecProvenance,
} from "../../../../lib/app-spec-contract";
import { discoverAppBlueprintWithMetadata } from "../../../../worker/discovery";

export type SetupActionOk = {
  ok: true;
  revision: BriefRevision;
  blueprint: AppBlueprint;
  setupData: SetupData;
  seedRows: SeedRow[];
};

export type SetupActionResult = SetupActionOk | { error: string; unresolved?: SpecDecision[] };

export type ResolveSpecDecisionOk = {
  ok: true;
  revisionId: number;
  provenance: SpecProvenance;
  blocking: SpecDecision[];
};

export type ResolveSpecDecisionResult =
  | ResolveSpecDecisionOk
  | { error: string };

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
    const outcome = await discoverAppBlueprintWithMetadata({
      description,
      profile: discoveryProfile(org),
      visualDirection,
      slug,
      organizationId: org.id,
    });
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: description,
      visualDirection,
      blueprint: outcome.blueprint,
      setupData: {},
      seedRows: [],
    });
    if (outcome.contractVersion === 2 && outcome.provenance) {
      saveSpecProvenance(revision.id, org.id, outcome.provenance);
    }
    revalidate(slug);
    if (outcome.unresolved.length > 0) {
      return {
        error:
          "operator decision required before generation: " +
          outcome.unresolved
            .map(
              (decision) =>
                `${decision.path} (${decision.assumptionClass}): ${
                  decision.question ?? "confirm or remove this assumption"
                }`
            )
            .join("; "),
        unresolved: outcome.unresolved,
      };
    }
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
    const priorLatest = getLatestBriefRevision(org.id);
    const revision = saveBriefRevision({
      organizationId: org.id,
      businessDescription: description,
      visualDirection,
      blueprint,
      ...(setupData !== undefined ? { setupData } : {}),
    });
    const priorProvenance = priorLatest ? getSpecProvenance(priorLatest.id) : null;
    if (priorProvenance) {
      saveSpecProvenance(
        revision.id,
        org.id,
        normalizeProvenance(blueprint, priorProvenance)
      );
    }
    revalidate(slug);
    return okResult(revision);
  } catch (e) {
    return err(e);
  }
}

/** Resolve one blocking spec provenance decision on the latest brief revision. */
export async function resolveSpecDecisionAction(
  slug: string,
  formData?: FormData
): Promise<ResolveSpecDecisionResult> {
  try {
    const org = getOrganization(slug);
    if (!org) return { error: `unknown org ${JSON.stringify(slug)}` };
    const latest = getLatestBriefRevision(org.id);
    if (!latest) return { error: "generate a blueprint before resolving decisions" };
    const path = formString(formData, "path");
    if (!path) return { error: "decision path is required" };
    const originRaw = formString(formData, "origin");
    const origin =
      originRaw === "customer_stated" || originRaw === "operator_confirmed"
        ? originRaw
        : undefined;
    const evidence = formString(formData, "evidence");
    if (origin === "customer_stated" && !evidence) {
      return { error: "customer_stated resolution requires evidence" };
    }
    const resolvedBy = formString(formData, "resolvedBy") || "operator";
    const provenance = resolveSpecDecision(latest.id, path, {
      resolvedBy,
      ...(origin ? { origin } : {}),
      ...(evidence ? { evidence } : {}),
    });
    revalidate(slug);
    return {
      ok: true,
      revisionId: latest.id,
      provenance,
      blocking: getBlockingSpecDecisions(latest.id),
    };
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
    const priorProvenance = latest ? getSpecProvenance(latest.id) : null;
    if (priorProvenance) {
      saveSpecProvenance(
        revision.id,
        org.id,
        normalizeProvenance(blueprint, priorProvenance)
      );
    }
    revalidate(slug);
    return okResult(revision);
  } catch (e) {
    return err(e);
  }
}
