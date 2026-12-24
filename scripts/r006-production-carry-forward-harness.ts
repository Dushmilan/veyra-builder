import { runProductionCarryForwardHarness } from "../lib/production-carry-forward-harness";

/**
 * R-006 M6 faithful production carry-forward harness CLI. Prints structured
 * JSON; without an approved Next request/cache invocation path it reports
 * `not_evaluated` and never claims production carry-forward evidence.
 *
 * Usage:
 *   BUILDER_ORG_ID=1 BUILDER_SLUG=my-org BUILDER_ACTION=saveBlueprint \
 *   npx tsx scripts/r006-production-carry-forward-harness.ts '<formDataJSON>'
 */
async function main(): Promise<void> {
  const organizationId = Number(process.env.BUILDER_ORG_ID);
  const slug = process.env.BUILDER_SLUG ?? "";
  const action = process.env.BUILDER_ACTION === "saveSetup" ? "saveSetup" : "saveBlueprint";
  if (!Number.isInteger(organizationId) || organizationId <= 0 || !slug) {
    throw new Error("set BUILDER_ORG_ID and BUILDER_SLUG");
  }
  const rawForm = process.argv[2] ?? "{}";
  const formData = JSON.parse(rawForm) as Record<string, string>;
  const result = await runProductionCarryForwardHarness({
    organizationId,
    slug,
    action,
    formData,
  });
  console.log(JSON.stringify(result, null, 2));
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
