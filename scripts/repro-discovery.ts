import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getLatestBriefRevision } from "../lib/customization-brief";
import { getOrganization } from "../lib/orgs";
import { hashJson } from "../lib/agent-trace";
import { blockingDecisions, semanticFingerprint } from "../lib/app-spec-contract";
import { discoverAppBlueprintWithMetadata } from "../worker/discovery";

/**
 * Repeat the discovery study against an existing organization's latest brief.
 *
 * Usage (isolated DB recommended):
 *   BUILDER_DB_PATH=/tmp/repro-study/builder.db REPRO_SLUG=demo-copper-kettle \
 *   REPRO_REPEATS=3 npx tsx scripts/repro-discovery.ts
 *
 * Output records each repeat's compiled semantic fingerprint, provenance hash,
 * blocking decision paths, contract version, and unresolved count. The study
 * passes when normalized fingerprints and unresolved decision sets match
 * across repeats; raw wording differences are irrelevant.
 */

const slug = process.env.REPRO_SLUG ?? "demo-copper-kettle";
const repeats = Number(process.env.REPRO_REPEATS ?? "3");
const outPath = resolve(
  process.env.REPRO_OUT ?? "docs/observability/repro-study.json"
);

// DeepSeek-only policy for Builder test runs.
const DEEPSEEK_MODEL = "opencode-go/deepseek-v4.1-flash";
for (const key of [
  "BUILDER_PLANNER_MODEL",
  "BUILDER_AGENT_MODEL",
  "BUILDER_REVIEW_MODEL",
] as const) {
  const configured = process.env[key];
  if (configured && configured !== DEEPSEEK_MODEL) {
    throw new Error(
      `${key}=${JSON.stringify(configured)} is not allowed in test runs; use ${DEEPSEEK_MODEL}`
    );
  }
  process.env[key] = DEEPSEEK_MODEL;
}

async function main(): Promise<void> {
  const org = getOrganization(slug);
  if (!org) throw new Error(`unknown organization ${JSON.stringify(slug)}`);
  const brief = getLatestBriefRevision(org.id);
  if (!brief) throw new Error(`organization ${slug} has no brief revision`);
  const profile = {
    businessName: org.project?.profile.businessName ?? org.name,
    businessType: org.project?.profile.businessType ?? "services",
    tagline: org.project?.profile.tagline ?? "",
  };
  const results: unknown[] = [];
  for (let repeat = 1; repeat <= repeats; repeat += 1) {
    const started = Date.now();
    try {
      const outcome = await discoverAppBlueprintWithMetadata({
        description: brief.businessDescription,
        visualDirection: brief.visualDirection,
        profile,
        slug,
        organizationId: org.id,
      });
      const unresolved = blockingDecisions(outcome.provenance).map((d) => ({
        path: d.path,
        origin: d.origin,
        assumptionClass: d.assumptionClass,
      }));
      results.push({
        repeat,
        status: "completed",
        durationMs: Date.now() - started,
        contractVersion: outcome.contractVersion,
        semanticFingerprint: semanticFingerprint(outcome.blueprint),
        provenanceSha256: hashJson(outcome.provenance),
        unresolved,
        unresolvedCount: unresolved.length,
        entityKeys: outcome.blueprint.spec.entities.map((e) => e.key),
      });
    } catch (error) {
      results.push({
        repeat,
        status: "failed",
        durationMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const completed = results.filter(
    (r): r is Record<string, unknown> =>
      typeof r === "object" && r !== null && (r as { status?: string }).status === "completed"
  );
  const fingerprints = new Set(completed.map((r) => r.semanticFingerprint));
  const unresolvedSets = new Set(
    completed.map((r) => JSON.stringify((r.unresolved as unknown[]).map((d) => (d as { path: string }).path)))
  );
  const report = {
    slug,
    briefRevision: brief.revision,
    promptTemplateVersion: "discovery-v2",
    repeats: results,
    summary: {
      completed: completed.length,
      failed: results.length - completed.length,
      distinctSemanticFingerprints: fingerprints.size,
      distinctUnresolvedSets: unresolvedSets.size,
      reproducible:
        completed.length === repeats && repeats > 0 && fingerprints.size === 1 && unresolvedSets.size === 1,
    },
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({ outPath, summary: report.summary }, null, 2));
  process.exitCode = report.summary.reproducible ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
