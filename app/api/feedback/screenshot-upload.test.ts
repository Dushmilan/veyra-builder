import { describe, expect, test, beforeAll, beforeEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { closeDb, getDb, runMigrations } from "../../../lib/db";
import { recordVersion } from "../../../worker/validate";
import { publishVersion, type PublishDeps } from "../../../worker/publish";
import { POST } from "./route";
import { GET as GET_SCREENSHOT, POST as POST_SCREENSHOT } from "./[id]/screenshot/route";

// Isolated sqlite root so this suite never touches the developer
// checkout's data/ dir (same pattern as the other feedback suites).
process.env.BUILDER_DB_PATH = join(tmpdir(), `veyra-builder-shot-routes-${process.pid}.db`);
process.env.BUILDER_DATA_DIR = join(tmpdir(), `veyra-builder-shot-routes-${process.pid}`);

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
  let nextPort = 5010;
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

async function seedOrg(slug: string): Promise<void> {
  const v = recordVersion({ slug, commitSha: SHA_A, result: { ok: true, checks: [], buildLog: "" } });
  await publishVersion(v, okDeps());
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const JPEG_MIN = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(64, 0x42)]);
const GIF_89A = Buffer.from("GIF89a" + "x".repeat(64));

function multipartReq(slug: string, message: string, file?: { bytes: Buffer; filename: string; type: string }): Request {
  const form = new FormData();
  form.set("slug", slug);
  form.set("message", message);
  if (file) {
    form.set("screenshot", new File([new Uint8Array(file.bytes)], file.filename, { type: file.type }));
  }
  return new Request("http://builder.local/api/feedback", { method: "POST", body: form });
}

function shotPath(id: number, slug?: string): string {
  return slug === undefined
    ? `http://builder.local/api/feedback/${id}/screenshot`
    : `http://builder.local/api/feedback/${id}/screenshot?slug=${slug}`;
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

describe("POST /api/feedback multipart uploads", () => {
  test("PNG upload creates the item with a relative screenshot_path on disk", async () => {
    await seedOrg("up-png");
    const res = await POST(multipartReq("up-png", "look here", { bytes: PNG_1X1, filename: "canvas.png", type: "image/png" }));
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: number };
    const row = getDb().prepare("SELECT screenshot_path FROM feedback_items WHERE id = ?").get(id) as {
      screenshot_path: string | null;
    };
    expect(row.screenshot_path).toBe(join("feedback", "up-png", `${id}.png`));
    expect(row.screenshot_path!.startsWith("/")).toBe(false);
    const abs = join(process.env.BUILDER_DATA_DIR as string, row.screenshot_path!);
    expect(existsSync(abs)).toBe(true);
    expect(readFileSync(abs).equals(PNG_1X1)).toBe(true);
    const hit = await GET_SCREENSHOT(new Request(shotPath(id)), { params: { id: String(id) } });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await hit.arrayBuffer()).equals(PNG_1X1)).toBe(true);
  });

  test("JPEG upload is stored as .jpg and served as image/jpeg", async () => {
    await seedOrg("up-jpg");
    const res = await POST(multipartReq("up-jpg", "photo", { bytes: JPEG_MIN, filename: "p.jpg", type: "image/jpeg" }));
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: number };
    const row = getDb().prepare("SELECT screenshot_path FROM feedback_items WHERE id = ?").get(id) as {
      screenshot_path: string | null;
    };
    expect(row.screenshot_path).toBe(join("feedback", "up-jpg", `${id}.jpg`));
    const hit = await GET_SCREENSHOT(new Request(shotPath(id)), { params: { id: String(id) } });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await hit.arrayBuffer()).equals(JPEG_MIN)).toBe(true);
  });

  test("GIF upload fails 400 invalid_screenshot_type with no row", async () => {
    await seedOrg("up-gif");
    const before = countFor("up-gif");
    const res = await POST(multipartReq("up-gif", "anim", { bytes: GIF_89A, filename: "a.gif", type: "image/gif" }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_screenshot_type");
    expect(countFor("up-gif")).toBe(before);
  });

  test("oversize upload fails 413 screenshot_too_large with no row", async () => {
    await seedOrg("up-big");
    const over = Buffer.concat([PNG_1X1, Buffer.alloc(5 * 1024 * 1024, 0)]);
    const before = countFor("up-big");
    const res = await POST(multipartReq("up-big", "huge", { bytes: over, filename: "big.png", type: "image/png" }));
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toBe("screenshot_too_large");
    expect(countFor("up-big")).toBe(before);
  });

  test("traversal filename is rejected and neutralized", async () => {
    await seedOrg("up-trav");
    const before = countFor("up-trav");
    const res = await POST(
      multipartReq("up-trav", "evil", { bytes: PNG_1X1, filename: "../../evil.png", type: "image/png" })
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_screenshot_type");
    expect(countFor("up-trav")).toBe(before);
    expect(existsSync(join(process.env.BUILDER_DATA_DIR as string, "evil.png"))).toBe(false);
  });

  test("JSON flow without screenshot is unchanged (NULL path)", async () => {
    await seedOrg("up-json");
    const res = await POST(
      new Request("http://builder.local/api/feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug: "up-json", message: "plain" }),
      })
    );
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: number };
    const row = getDb().prepare("SELECT screenshot_path FROM feedback_items WHERE id = ?").get(id) as {
      screenshot_path: string | null;
    };
    expect(row.screenshot_path).toBeNull();
  });
});

describe("GET /api/feedback/[id]/screenshot slug scoping", () => {
  test("wrong slug → 404 (never 403); right slug → 200", async () => {
    await seedOrg("scope-a");
    await seedOrg("scope-b");
    const created = (await (
      await POST(multipartReq("scope-a", "mine", { bytes: PNG_1X1, filename: "s.png", type: "image/png" }))
    ).json()) as { id: number };
    const wrong = await GET_SCREENSHOT(new Request(shotPath(created.id, "scope-b")), {
      params: { id: String(created.id) },
    });
    expect(wrong.status).toBe(404);
    const right = await GET_SCREENSHOT(new Request(shotPath(created.id, "scope-a")), {
      params: { id: String(created.id) },
    });
    expect(right.status).toBe(200);
    const unscoped = await GET_SCREENSHOT(new Request(shotPath(created.id)), {
      params: { id: String(created.id) },
    });
    expect(unscoped.status).toBe(200);
    const ghost = await GET_SCREENSHOT(new Request(shotPath(999999, "scope-a")), {
      params: { id: "999999" },
    });
    expect(ghost.status).toBe(404);
  });
});

describe("POST /api/feedback/[id]/screenshot attach", () => {
  function attachReq(id: number, file: { bytes: Buffer; filename: string; type: string } | null, slug?: string): Request {
    const form = new FormData();
    if (file) {
      form.set("screenshot", new File([new Uint8Array(file.bytes)], file.filename, { type: file.type }));
    }
    if (slug !== undefined) form.set("slug", slug);
    return new Request(`http://builder.local/api/feedback/${id}/screenshot`, { method: "POST", body: form });
  }

  test("attaches to an existing item and the thumbnail serves it", async () => {
    await seedOrg("attach-a");
    const created = (await (
      await POST(
        new Request("http://builder.local/api/feedback", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ slug: "attach-a", message: "add shot" }),
        })
      )
    ).json()) as { id: number };
    expect(
      (
        await GET_SCREENSHOT(new Request(shotPath(created.id)), {
          params: { id: String(created.id) },
        })
      ).status
    ).toBe(404);
    const res = await POST_SCREENSHOT(attachReq(created.id, { bytes: JPEG_MIN, filename: "late.jpg", type: "image/jpeg" }, "attach-a"), {
      params: { id: String(created.id) },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { screenshot_path: string };
    expect(body.screenshot_path).toBe(join("feedback", "attach-a", `${created.id}.jpg`));
    const hit = await GET_SCREENSHOT(new Request(shotPath(created.id, "attach-a")), {
      params: { id: String(created.id) },
    });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await hit.arrayBuffer()).equals(JPEG_MIN)).toBe(true);
  });

  test("slug mismatch → 404; missing file → 400; bad/unknown id → 400/404", async () => {
    await seedOrg("attach-b");
    await seedOrg("attach-c");
    const created = (await (
      await POST(
        new Request("http://builder.local/api/feedback", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ slug: "attach-b", message: "guard me" }),
        })
      )
    ).json()) as { id: number };
    const mismatch = await POST_SCREENSHOT(
      attachReq(created.id, { bytes: PNG_1X1, filename: "s.png", type: "image/png" }, "attach-c"),
      { params: { id: String(created.id) } }
    );
    expect(mismatch.status).toBe(404);
    expect(
      (
        await POST_SCREENSHOT(attachReq(created.id, null), {
          params: { id: String(created.id) },
        })
      ).status
    ).toBe(400);
    expect((await POST_SCREENSHOT(attachReq(123, { bytes: PNG_1X1, filename: "s.png", type: "image/png" }), { params: { id: "abc" } })).status).toBe(
      400
    );
    expect(
      (
        await POST_SCREENSHOT(attachReq(999999, { bytes: PNG_1X1, filename: "s.png", type: "image/png" }), {
          params: { id: "999999" },
        })
      ).status
    ).toBe(404);
    // GIF attach rejected without touching the row.
    const gif = await POST_SCREENSHOT(
      attachReq(created.id, { bytes: GIF_89A, filename: "a.gif", type: "image/gif" }),
      { params: { id: String(created.id) } }
    );
    expect(gif.status).toBe(400);
    const row = getDb().prepare("SELECT screenshot_path FROM feedback_items WHERE id = ?").get(created.id) as {
      screenshot_path: string | null;
    };
    expect(row.screenshot_path).toBeNull();
  });
});
