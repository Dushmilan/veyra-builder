import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb } from "../lib/db";
import { recordVersion } from "./validate";
import { captureReviewSet, type ReviewPage } from "./capture-review";

const preflightOkFetch = (async () =>
  new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as unknown as typeof fetch;

process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-capture-accept-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-capture-accept-${process.pid}`);

const SHA = "a".repeat(40);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.REVIEW_CAPTURE_SETTLE_MS = "0";
  process.env.REVIEW_CAPTURE_RETRY_BACKOFF_MS = "0";
});

function versionFor(slug: string): number {
  return recordVersion({ slug, commitSha: SHA, result: { ok: true, checks: [], buildLog: "" } });
}

function fakeBrowser(opts: {
  status?: number | null;
  evaluate?: (pageIndex: number) => Promise<unknown> | unknown;
}): () => Promise<{
  newContext(): Promise<{
    newPage(): Promise<ReviewPage>;
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
}> {
  return async () => {
    let pageIndex = 0;
    return {
      async newContext() {
        return {
          async newPage(): Promise<ReviewPage> {
            const index = pageIndex++;
            let current = "about:blank";
            const page = {
              async goto(url: string) {
                current = url;
                return opts.status === null
                  ? undefined
                  : opts.status === undefined
                    ? { status: () => 200 }
                    : { status: () => opts.status };
              },
              async fill() {},
              async click() {},
              async waitForURL() {},
              async waitForFunction() {},
              async setViewportSize() {},
              async screenshot() {
                return PNG;
              },
              on() {},
              off() {},
              async close() {},
              url() {
                return current;
              },
              ...(opts.evaluate !== undefined
                ? { evaluate: () => Promise.resolve(opts.evaluate!(index)) }
                : {}),
            };
            return page as unknown as ReviewPage;
          },
          async close() {},
        };
      },
      async close() {},
    };
  };
}

describe("capture evidence snapshots for acceptance checks", () => {
  test("records structured snapshot and HTTP status in evidence.json", async () => {
    const slug = "snap-structured";
    const versionId = versionFor(slug);
    const snapshot = {
      text: "Tools\nWrench\nReady\nYes",
      headings: ["Tools"],
      tables: [
        {
          label: "Tools table",
          headers: ["Name", "Condition", "Needs Service"],
          rows: [["Wrench", "Ready", "Yes"]],
        },
      ],
      selects: [
        {
          label: "Condition *",
          name: "condition",
          value: "Ready",
          options: [
            { value: "", text: "Select…" },
            { value: "Ready", text: "Ready" },
          ],
        },
      ],
      links: [{ text: "Tools", href: "/orgs/org-1/app/tools" }],
    };
    await captureReviewSet({
      slug,
      versionId,
      attempt: 0,
      targets: [{ key: "dashboard", path: "/orgs/org-1/app" }],
      token: "tok",
      login: async () => {},
      preflightFetch: preflightOkFetch,
      browserFactory: fakeBrowser({ status: 200, evaluate: () => snapshot }),
    });
    const dir = join(process.env.BUILDER_DATA_DIR as string, "reviews", String(versionId), "attempt-0");
    const evidence = JSON.parse(readFileSync(join(dir, "evidence.json"), "utf8"));
    expect(evidence.pages).toHaveLength(2);
    for (const page of evidence.pages) {
      expect(page.httpStatus).toBe(200);
      expect(page.status).toBe("ok");
      expect(page.snapshot).toMatchObject({
        text: "Tools\nWrench\nReady\nYes",
        headings: ["Tools"],
      });
      expect(page.snapshot.tables[0]).toEqual({
        label: "Tools table",
        headers: ["Name", "Condition", "Needs Service"],
        rows: [["Wrench", "Ready", "Yes"]],
      });
      expect(page.snapshot.selects[0].options).toEqual([
        { value: "", text: "Select…" },
        { value: "Ready", text: "Ready" },
      ]);
      expect(page.snapshot.links).toEqual([{ text: "Tools", href: "/orgs/org-1/app/tools" }]);
    }
  });

  test("accepts a plain text snapshot returned by page evaluation", async () => {
    const slug = "snap-text";
    const versionId = versionFor(slug);
    await captureReviewSet({
      slug,
      versionId,
      attempt: 0,
      targets: [{ key: "entity-tools", path: "/orgs/org-1/app/tools" }],
      token: "tok",
      login: async () => {},
      preflightFetch: preflightOkFetch,
      browserFactory: fakeBrowser({ evaluate: () => "Tools\nWrench\nReady" }),
    });
    const dir = join(process.env.BUILDER_DATA_DIR as string, "reviews", String(versionId), "attempt-0");
    const evidence = JSON.parse(readFileSync(join(dir, "evidence.json"), "utf8"));
    expect(evidence.pages[0].snapshot).toMatchObject({ text: "Tools\nWrench\nReady" });
  });

  test("records snapshot extraction failure and non-OK HTTP status for fail-closed checks", async () => {
    const slug = "snap-failed";
    const versionId = versionFor(slug);
    await captureReviewSet({
      slug,
      versionId,
      attempt: 0,
      targets: [{ key: "entity-tools", path: "/orgs/org-1/app/tools" }],
      token: "tok",
      login: async () => {},
      preflightFetch: preflightOkFetch,
      browserFactory: fakeBrowser({
        status: 500,
        evaluate: () => {
          throw new Error("evaluation context destroyed");
        },
      }),
    });
    const dir = join(process.env.BUILDER_DATA_DIR as string, "reviews", String(versionId), "attempt-0");
    const evidence = JSON.parse(readFileSync(join(dir, "evidence.json"), "utf8"));
    for (const page of evidence.pages) {
      expect(page.httpStatus).toBe(500);
      expect(page.snapshot).toBeUndefined();
      expect(page.snapshotError).toMatch(/evaluation context destroyed/);
    }
    // Screenshot still recorded; acceptance checks (not capture infra) decide the failure.
    expect(evidence.pages[0].screenshot).toContain("entity-tools-1440x900.png");
  });

  test("page without evaluate still captures normally with no snapshot", async () => {
    const slug = "snap-no-eval";
    const versionId = versionFor(slug);
    await captureReviewSet({
      slug,
      versionId,
      attempt: 0,
      targets: [{ key: "dashboard", path: "/orgs/org-1/app" }],
      token: "tok",
      login: async () => {},
      preflightFetch: preflightOkFetch,
      browserFactory: fakeBrowser({ status: null }),
    });
    const dir = join(process.env.BUILDER_DATA_DIR as string, "reviews", String(versionId), "attempt-0");
    const evidence = JSON.parse(readFileSync(join(dir, "evidence.json"), "utf8"));
    expect(evidence.pages).toHaveLength(2);
    expect(evidence.pages[0].snapshot).toBeUndefined();
    expect(evidence.pages[0].httpStatus).toBeUndefined();
  });
});
