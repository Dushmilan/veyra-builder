import { afterAll, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateAppSpec, type AppSpec } from "../lib/app-spec";
import { loadCaptureEvidence, runCandidateAcceptanceChecks } from "./acceptance-checks";

const ROOT = mkdtempSync(join(tmpdir(), "veyra-acceptance-evidence-"));

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function makeSpec(): AppSpec {
  const validated = validateAppSpec({
    specVersion: 1,
    app: { name: "Workshop", tagline: "Keep tools ready", timezone: "UTC", currency: "USD" },
    entities: [
      {
        key: "tools",
        name: "Tool",
        pluralName: "Tools",
        titleField: "name",
        fields: [
          { key: "name", label: "Name", type: "text" },
          { key: "condition", label: "Condition", type: "select", options: ["Ready", "Broken"] },
          { key: "needs_service", label: "Needs Service", type: "boolean" },
        ],
        views: [
          { key: "all", name: "All", type: "table", columns: ["name", "condition", "needs_service"] },
        ],
      },
    ],
    rules: [
      {
        key: "flag_broken_on_create",
        trigger: { entity: "tools", event: "create" },
        effects: [{ type: "setField", field: "needs_service", value: true }],
      },
    ],
    dashboards: [
      {
        key: "main",
        name: "Tool Board",
        cards: [{ key: "tools_card", title: "Service Queue", type: "list", entity: "tools", view: "all" }],
      },
    ],
    navigation: [{ label: "Tools", entity: "tools" }],
  });
  if (!validated.ok) throw new Error(JSON.stringify(validated.errors));
  return validated.spec;
}

function writeEvidence(
  name: string,
  pages: unknown[],
  fileName = "evidence.json"
): { dir: string; shot: string } {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, fileName), JSON.stringify({ slug: "shop", versionId: 1, attempt: 0, pages }));
  const shot = join(dir, "dashboard-1440x900.png");
  writeFileSync(shot, "png");
  return { dir, shot };
}

describe("capture evidence loading for acceptance checks", () => {
  test("returns present:false when injected/legacy capture wrote no evidence.json", () => {
    const dir = join(ROOT, "no-evidence");
    mkdirSync(dir, { recursive: true });
    const shot = join(dir, "dashboard-1440x900.png");
    writeFileSync(shot, "png");
    const loaded = loadCaptureEvidence([shot]);
    expect(loaded.present).toBe(false);
    expect(loaded.pages).toEqual([]);
    expect(loaded.errors).toEqual([]);
  });

  test("aggregates viewport pages per target, preferring desktop snapshot and recording http status", () => {
    const { shot } = writeEvidence("aggregate", [
      {
        target: "dashboard",
        path: "/orgs/org-1/app",
        url: "http://org-shop.localhost:4000/orgs/org-1/app",
        status: "ok",
        ready: true,
        httpStatus: 200,
        viewport: { width: 390, height: 844 },
        snapshot: { text: "mobile" },
      },
      {
        target: "dashboard",
        path: "/orgs/org-1/app",
        url: "http://org-shop.localhost:4000/orgs/org-1/app",
        status: "ok",
        ready: true,
        httpStatus: 200,
        viewport: { width: 1440, height: 900 },
        snapshot: { text: "desktop" },
      },
      {
        target: "entity-tools",
        path: "/orgs/org-1/app/tools",
        status: "ok",
        ready: true,
        httpStatus: 503,
        viewport: { width: 1440, height: 900 },
        snapshot: { text: "Tools" },
      },
    ]);
    const loaded = loadCaptureEvidence([shot]);
    expect(loaded.present).toBe(true);
    expect(loaded.errors).toEqual([]);
    expect(loaded.pages).toHaveLength(2);
    const dash = loaded.pages.find((page) => page.key === "dashboard")!;
    expect(dash.snapshot?.text).toBe("desktop");
    expect(dash.httpStatus).toBe(200);
    const tools = loaded.pages.find((page) => page.key === "entity-tools")!;
    expect(tools.httpStatus).toBe(503);
  });

  test("reports malformed evidence instead of silently skipping", () => {
    const { shot } = writeEvidence("bad-json", [], "evidence.json");
    writeFileSync(join(ROOT, "bad-json", "evidence.json"), "{not json");
    const loaded = loadCaptureEvidence([shot]);
    expect(loaded.present).toBe(true);
    expect(loaded.errors[0]).toMatch(/unreadable/i);

    const badShape = writeEvidence("bad-shape", []);
    writeFileSync(join(badShape.dir, "evidence.json"), JSON.stringify({ slug: "shop" }));
    const loadedShape = loadCaptureEvidence([badShape.shot]);
    expect(loadedShape.present).toBe(true);
    expect(loadedShape.errors[0]).toMatch(/missing pages/i);
  });

  test("runCandidateAcceptanceChecks evaluates loaded evidence and skips rendered checks only when absent", () => {
    const spec = makeSpec();
    const seedRows = [{ entity: "tools", key: "wrench", data: { name: "Wrench", condition: "Ready" } }];
    const dir = join(ROOT, "no-evidence-skip");
    mkdirSync(dir, { recursive: true });
    const shot = join(dir, "dashboard-1440x900.png");
    writeFileSync(shot, "png");
    const skipped = runCandidateAcceptanceChecks({ spec, requiredSpec: spec, seedRows, candidateShots: [shot] });
    expect(skipped.ok).toBe(true);
    expect(skipped.renderedChecked).toBe(false);

    const pages = [
      {
        target: "dashboard",
        path: "/orgs/org-1/app",
        status: "ok",
        ready: true,
        httpStatus: 200,
        viewport: { width: 1440, height: 900 },
        snapshot: { text: "Tool Board\nService Queue\nTools", links: [{ text: "Tools", href: "/orgs/org-1/app/tools" }] },
      },
      {
        target: "entity-tools",
        path: "/orgs/org-1/app/tools",
        status: "ok",
        ready: true,
        httpStatus: 200,
        viewport: { width: 1440, height: 900 },
        snapshot: {
          text: "Tools\nWrench\nReady\nYes",
          tables: [{ headers: ["Name", "Condition", "Needs Service"], rows: [["Wrench", "Ready", "Yes"]] }],
          links: [{ text: "Tools", href: "/orgs/org-1/app/tools" }],
        },
      },
    ];
    const { shot: goodShot } = writeEvidence("good-run", pages);
    const passing = runCandidateAcceptanceChecks({
      spec,
      requiredSpec: spec,
      seedRows,
      candidateShots: [goodShot],
    });
    expect(passing.renderedChecked).toBe(true);
    expect(passing.failures).toEqual([]);
    expect(passing.ok).toBe(true);

    const brokenPages = pages.map((page) =>
      (page as { target: string }).target === "entity-tools"
        ? {
            ...page,
            snapshot: {
              text: "Tools\nWrench\nReady\nNo",
              tables: [{ headers: ["Name", "Condition", "Needs Service"], rows: [["Wrench", "Ready", "No"]] }],
              links: [{ text: "Tools", href: "/orgs/org-1/app/tools" }],
            },
          }
        : page
    );
    const { shot: brokenShot } = writeEvidence("broken-run", brokenPages);
    const failing = runCandidateAcceptanceChecks({
      spec,
      requiredSpec: spec,
      seedRows,
      candidateShots: [brokenShot],
    });
    expect(failing.ok).toBe(false);
    expect(failing.failures.some((failure) => failure.kind === "derived-field")).toBe(true);
  });
});
