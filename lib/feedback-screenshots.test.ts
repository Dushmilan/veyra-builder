import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "./db";
import { dataDir } from "./git";
import { recordVersion } from "../worker/validate";
import { publishVersion, type PublishDeps } from "../worker/publish";
import { recordFeedback } from "../worker/proxy";
import {
  SCREENSHOT_MAX_BYTES,
  ScreenshotUploadError,
  assertSafeClientFilename,
  detectScreenshotExt,
  parseMultipartFeedback,
  resolveStoredScreenshotPath,
  screenshotRelPath,
  writeFeedbackScreenshot,
} from "./feedback-screenshots";

// Isolated sqlite root so this suite never touches the developer
// checkout's data/ dir (same pattern as the other feedback suites).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-shot-unit-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-shot-unit-${process.pid}`);

beforeAll(() => {
  closeDb();
  rmSync(process.env.BUILDER_DB_PATH as string, { force: true });
  rmSync(process.env.BUILDER_DATA_DIR as string, { recursive: true, force: true });
});

beforeEach(() => {
  runMigrations();
});

const SHA_A = "a".repeat(40);

function okDeps(): PublishDeps {
  let nextPort = 4910;
  return {
    buildRelease: async (_worktree, _versionId) => join("releases", String(_versionId)),
    findPorts: async () => {
      nextPort += 2;
      return { apiPort: nextPort, webPort: nextPort + 1000 };
    },
    spawnPreview: async () => ({ stop: async () => {} }),
    waitReady: async () => {},
    worktreeFor: (slug) => join(tmpdir(), `wt-${slug}`),
    // I-1: fake worktrees are not git repos — report HEAD == recorded SHA, clean tree.
    readWorktreeState: (_worktree, ctx) => ({ head: ctx.commitSha, porcelain: "" }),
  };
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
// Minimal JPEG: SOI + APP0 marker, then padding. Magic FF D8 FF is what counts.
const JPEG_MIN = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(64, 0x41)]);
const GIF_89A = Buffer.from("GIF89a" + "x".repeat(64));
const TEXT_BYTES = Buffer.from("this is not an image");

async function seedOrg(slug: string): Promise<number> {
  const v = recordVersion({ slug, commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
  await publishVersion(v, okDeps());
  return v;
}

function countFor(slug: string): number {
  return (
    getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM feedback_items f JOIN organizations o ON o.id = f.organization_id WHERE o.slug = ?`
      )
      .get(slug) as { n: number }
  ).n;
}

describe("detectScreenshotExt", () => {
  test("accepts PNG and JPEG magic, rejects GIF/text/truncated/empty", () => {
    expect(detectScreenshotExt(PNG_1X1)).toBe("png");
    expect(detectScreenshotExt(JPEG_MIN)).toBe("jpg");
    expect(detectScreenshotExt(GIF_89A)).toBeNull();
    expect(detectScreenshotExt(TEXT_BYTES)).toBeNull();
    expect(detectScreenshotExt(Buffer.alloc(0))).toBeNull();
    expect(detectScreenshotExt(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(detectScreenshotExt(Buffer.from([0x89, 0x50, 0x4e]))).toBeNull();
  });

  test("size cap is exactly 5 MiB", () => {
    expect(SCREENSHOT_MAX_BYTES).toBe(5 * 1024 * 1024);
  });
});

describe("assertSafeClientFilename", () => {
  test("rejects path separators and dot-dot, allows plain names", () => {
    expect(() => assertSafeClientFilename("shot.png")).not.toThrow();
    expect(() => assertSafeClientFilename(undefined)).not.toThrow();
    expect(() => assertSafeClientFilename("")).not.toThrow();
    for (const bad of ["../../evil.png", "..\\evil.jpg", "/abs/x.png", "a/b.png", "C:\\x.png", "shot..png"]) {
      expect(() => assertSafeClientFilename(bad), bad).toThrow(ScreenshotUploadError);
    }
  });
});

describe("screenshotRelPath", () => {
  test("is data-root-relative and server-chosen (client names never leak in)", () => {
    const rel = screenshotRelPath("acme", 42, "png");
    expect(rel).toBe(join("feedback", "acme", "42.png"));
    expect(rel.startsWith("/")).toBe(false);
    expect(rel).not.toContain("..");
  });
});

describe("writeFeedbackScreenshot / resolveStoredScreenshotPath", () => {
  test("round-trips bytes under data/feedback/<slug>/ with 0700 dirs", async () => {
    await seedOrg("store");
    const rel = writeFeedbackScreenshot("store", 7, PNG_1X1);
    expect(rel.startsWith("/")).toBe(false);
    const abs = resolveStoredScreenshotPath(rel);
    expect(abs).not.toBeNull();
    expect(abs!.startsWith(dataDir())).toBe(true);
    expect(readFileSync(abs!).equals(PNG_1X1)).toBe(true);
    const mode = statSync(join(dataDir(), "feedback", "store")).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  test("refuses absolute and escaping stored paths", () => {
    expect(resolveStoredScreenshotPath("/etc/passwd")).toBeNull();
    expect(resolveStoredScreenshotPath("../escape.png")).toBeNull();
    expect(resolveStoredScreenshotPath("feedback/../escape.png")).toBeNull();
    expect(resolveStoredScreenshotPath(null)).toBeNull();
  });
});

describe("recordFeedback with screenshots", () => {
  test("stores PNG under feedback/<slug>/<id>.png, keeps JPEG as .jpg", async () => {
    await seedOrg("shots");
    const pngId = recordFeedback({ host: "org-shots.localhost:4000", message: "see this", screenshot: { bytes: PNG_1X1, filename: "canvas.png" } });
    const jpgId = recordFeedback({ host: "org-shots.localhost:4000", message: "and this", screenshot: { bytes: JPEG_MIN, filename: "photo.jpg" } });
    const rows = getDb()
      .prepare("SELECT id, screenshot_path FROM feedback_items WHERE id IN (?, ?) ORDER BY id")
      .all(pngId, jpgId) as { id: number; screenshot_path: string | null }[];
    expect(rows[0].screenshot_path).toBe(join("feedback", "shots", `${pngId}.png`));
    expect(rows[1].screenshot_path).toBe(join("feedback", "shots", `${jpgId}.jpg`));
    for (const r of rows) {
      expect(r.screenshot_path!.startsWith("/")).toBe(false);
      expect(existsSync(resolveStoredScreenshotPath(r.screenshot_path)!)).toBe(true);
    }
    expect(readFileSync(resolveStoredScreenshotPath(rows[0].screenshot_path)!).equals(PNG_1X1)).toBe(true);
  });

  test("file-less flow is unchanged (NULL screenshot_path)", async () => {
    await seedOrg("plain");
    const id = recordFeedback({ host: "org-plain.localhost:4000", message: "no shot" });
    const row = getDb().prepare("SELECT screenshot_path FROM feedback_items WHERE id = ?").get(id) as {
      screenshot_path: string | null;
    };
    expect(row.screenshot_path).toBeNull();
  });

  test("GIF and text uploads fail with invalid_screenshot_type and insert no row", async () => {
    await seedOrg("gifrej");
    for (const bytes of [GIF_89A, TEXT_BYTES]) {
      const before = countFor("gifrej");
      let code: string | null = null;
      try {
        recordFeedback({ host: "org-gifrej.localhost:4000", message: "bad", screenshot: { bytes, filename: "x.bin" } });
      } catch (err) {
        code = (err as ScreenshotUploadError).code ?? null;
      }
      expect(code).toBe("invalid_screenshot_type");
      expect(countFor("gifrej")).toBe(before);
    }
  });

  test("oversize upload fails with screenshot_too_large and inserts no row", async () => {
    await seedOrg("big");
    const over = Buffer.concat([PNG_1X1, Buffer.alloc(SCREENSHOT_MAX_BYTES, 0)]);
    expect(over.length).toBeGreaterThan(SCREENSHOT_MAX_BYTES);
    const before = countFor("big");
    let code: string | null = null;
    try {
      recordFeedback({ host: "org-big.localhost:4000", message: "huge", screenshot: { bytes: over } });
    } catch (err) {
      code = (err as ScreenshotUploadError).code ?? null;
    }
    expect(code).toBe("screenshot_too_large");
    expect(countFor("big")).toBe(before);
    // Exactly-at-cap bytes pass validation (insert proceeds to routing).
    await seedOrg("atcap");
    const atCap = Buffer.concat([PNG_1X1, Buffer.alloc(SCREENSHOT_MAX_BYTES - PNG_1X1.length, 0)]);
    expect(atCap.length).toBe(SCREENSHOT_MAX_BYTES);
    const id = recordFeedback({ host: "org-atcap.localhost:4000", message: "max", screenshot: { bytes: atCap } });
    expect(typeof id).toBe("number");
  });

  test("traversal filename is rejected and neutralized (no escape, no row)", async () => {
    await seedOrg("trav");
    const before = countFor("trav");
    for (const filename of ["../../evil.png", "..\\evil.jpg", "/abs/evil.png"]) {
      let code: string | null = null;
      try {
        recordFeedback({ host: "org-trav.localhost:4000", message: "evil", screenshot: { bytes: PNG_1X1, filename } });
      } catch (err) {
        code = (err as ScreenshotUploadError).code ?? null;
      }
      expect(code, filename).toBe("invalid_screenshot_type");
    }
    expect(countFor("trav")).toBe(before);
    expect(existsSync(join(dataDir(), "evil.png"))).toBe(false);
  });

  test("storage failure answers 500-class with no half-written row", async () => {
    await seedOrg("storerr");
    // Block the upload dir with a regular file so mkdir/write cannot succeed.
    mkdirSync(join(dataDir(), "feedback"), { recursive: true });
    writeFileSync(join(dataDir(), "feedback", "storerr"), "blocker");
    const before = countFor("storerr");
    let code: string | null = null;
    try {
      recordFeedback({ host: "org-storerr.localhost:4000", message: "doomed", screenshot: { bytes: PNG_1X1 } });
    } catch (err) {
      code = (err as ScreenshotUploadError).code ?? null;
    }
    expect(code).toBe("screenshot_storage_failed");
    expect(countFor("storerr")).toBe(before);
  });
});

describe("parseMultipartFeedback", () => {
  function multipart(parts: { name: string; value?: string; filename?: string; bytes?: Buffer }[]): {
    body: Buffer;
    contentType: string;
  } {
    const boundary = "----veyra-test-boundary";
    const chunks: Buffer[] = [];
    for (const p of parts) {
      chunks.push(Buffer.from(`--${boundary}\r\n`, "utf8"));
      if (p.filename !== undefined) {
        chunks.push(
          Buffer.from(
            `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
            "utf8"
          )
        );
        chunks.push(p.bytes ?? Buffer.alloc(0));
        chunks.push(Buffer.from("\r\n", "utf8"));
      } else {
        chunks.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n`, "utf8"));
        chunks.push(Buffer.from(p.value ?? "", "utf8"));
        chunks.push(Buffer.from("\r\n", "utf8"));
      }
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
    return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
  }

  test("extracts text fields and binary file bytes verbatim", () => {
    const { body, contentType } = multipart([
      { name: "message", value: "overlap here" },
      { name: "page", value: "/pricing" },
      { name: "screenshot", filename: "shot.png", bytes: PNG_1X1 },
    ]);
    const parsed = parseMultipartFeedback(body, contentType);
    expect(parsed.fields.message).toBe("overlap here");
    expect(parsed.fields.page).toBe("/pricing");
    expect(parsed.screenshot).not.toBeNull();
    expect(parsed.screenshot!.filename).toBe("shot.png");
    expect(parsed.screenshot!.bytes.equals(PNG_1X1)).toBe(true);
  });

  test("binary with CRLF sequences round-trips; missing file yields null", () => {
    const tricky = Buffer.concat([PNG_1X1, Buffer.from("\r\n--tricky\r\n", "utf8"), PNG_1X1]);
    const { body, contentType } = multipart([
      { name: "message", value: "x" },
      { name: "screenshot", filename: "a.png", bytes: tricky },
    ]);
    expect(parseMultipartFeedback(body, contentType).screenshot!.bytes.equals(tricky)).toBe(true);
    const noFile = multipart([{ name: "message", value: "plain" }]);
    const parsed = parseMultipartFeedback(noFile.body, noFile.contentType);
    expect(parsed.screenshot).toBeNull();
    expect(parsed.fields.message).toBe("plain");
  });

  test("malformed bodies throw (caller answers 400)", () => {
    expect(() => parseMultipartFeedback(Buffer.from("junk"), "multipart/form-data")).toThrow(/boundary/);
    expect(() => parseMultipartFeedback(Buffer.from("junk"), null)).toThrow();
  });
});
