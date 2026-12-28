import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

/**
 * Small real HTTP + persisted-state application used only by browser
 * integration tests. It is not a generated VEYRA candidate and its passing
 * tests are not evidence about any real application.
 */
export interface VerificationFixtureApp {
  url: string;
  query(sql: string, params?: unknown[]): Promise<Array<Record<string, unknown>>>;
  close(): Promise<void>;
}

export interface VerificationFixtureAppOptions {
  /** Defect injected to prove the oracle catches a UI-success/state-wrong app. */
  defect?: "none" | "stock_not_updated";
}

export async function startVerificationFixtureApp(
  opts: VerificationFixtureAppOptions = {}
): Promise<VerificationFixtureApp> {
  const dir = mkdtempSync(join(tmpdir(), "veyra-verify-app-"));
  const dbPath = join(dir, "app.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE app_records (
      organization_id TEXT NOT NULL,
      entity_key TEXT NOT NULL,
      id TEXT NOT NULL,
      data TEXT NOT NULL,
      deleted_at TEXT,
      PRIMARY KEY (organization_id, entity_key, id)
    );
  `);
  const orgId = "org-fixture";
  const insert = db.prepare(
    "INSERT INTO app_records (organization_id, entity_key, id, data, deleted_at) VALUES (?, ?, ?, ?, NULL)"
  );
  insert.run(orgId, "product", "p1", JSON.stringify({ name: "House Blend", stock_level: 10, reorder_threshold: 3, unit_price: 22 }));
  insert.run(orgId, "product", "p2", JSON.stringify({ name: "Highland Dark", stock_level: 2, reorder_threshold: 3, unit_price: 24 }));
  let orderSequence = 0;
  let sessionCounter = 0;
  const sessions = new Set<string>();

  function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
  }

  function page(title: string, body: string): string {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body>
<nav><a href="/app">Home</a> <a href="/products">Products</a> <a href="/orders/new">New Order</a> <a href="/orders">Orders</a></nav>
<main>${body}</main>
</body></html>`;
  }

  function readBody(req: import("node:http").IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  function cookieValue(req: import("node:http").IncomingMessage): string {
    const raw = req.headers.cookie ?? "";
    const match = /(?:^|;\s*)session=([^;]+)/.exec(raw);
    return match?.[1] ?? "";
  }

  function redirect(res: import("node:http").ServerResponse, location: string, headers: Record<string, string> = {}): void {
    res.writeHead(302, { Location: location, ...headers });
    res.end();
  }

  function html(res: import("node:http").ServerResponse, status: number, body: string): void {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(body);
  }

  const server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;

      if (path === "/login" && method === "GET") {
        html(
          res,
          200,
          page(
            "Sign in",
            `<h1>Sign in</h1><form method="post" action="/login">
             <label for="email">Email</label><input id="email" name="email" type="email" value="operator@example.test">
             <label for="password">Password</label><input id="password" name="password" type="password" value="fixture-password">
             <button type="submit">Sign in</button></form>`
          )
        );
        return;
      }
      if (path === "/login" && method === "POST") {
        await readBody(req);
        const token = `s${++sessionCounter}`;
        sessions.add(token);
        redirect(res, "/app", { "Set-Cookie": `session=${token}; Path=/; HttpOnly; SameSite=Lax` });
        return;
      }

      const token = cookieValue(req);
      if (!sessions.has(token)) {
        redirect(res, "/login");
        return;
      }

      if (path === "/app" && method === "GET") {
        html(res, 200, page("Home", "<h1>Wholesale operations</h1><p>Choose a task.</p>"));
        return;
      }
      if (path === "/products" && method === "GET") {
        const rows = db
          .prepare("SELECT data FROM app_records WHERE organization_id = ? AND entity_key = 'product' AND deleted_at IS NULL ORDER BY id")
          .all(orgId) as Array<{ data: string }>;
        const items = rows
          .map((row) => JSON.parse(row.data) as { name: string; stock_level: number })
          .map((product) => `<li>${escapeHtml(product.name)} — ${product.stock_level} in stock</li>`)
          .join("");
        html(res, 200, page("Products", `<h1>Products</h1><ul>${items}</ul>`));
        return;
      }
      if (path === "/orders/new" && method === "GET") {
        const rows = db
          .prepare("SELECT data FROM app_records WHERE organization_id = ? AND entity_key = 'product' AND deleted_at IS NULL ORDER BY id")
          .all(orgId) as Array<{ data: string }>;
        const options = rows
          .map((row) => JSON.parse(row.data) as { name: string })
          .map((product) => `<option value="${escapeHtml(product.name)}">${escapeHtml(product.name)}</option>`)
          .join("");
        html(
          res,
          200,
          page(
            "New Order",
            `<h1>New Order</h1><form method="post" action="/orders">
             <label for="customer_name">Customer name</label><input id="customer_name" name="customer_name" required>
             <label for="product_name">Product</label><select id="product_name" name="product_name">${options}</select>
             <label for="quantity">Quantity</label><input id="quantity" name="quantity" type="number" value="1" required>
             <button type="submit">Create order</button></form>`
          )
        );
        return;
      }
      if (path === "/orders" && method === "POST") {
        const form = new URLSearchParams(await readBody(req));
        const customerName = (form.get("customer_name") ?? "").trim();
        const productName = (form.get("product_name") ?? "").trim();
        const quantity = Number(form.get("quantity") ?? "0");
        if (!customerName || !productName || !Number.isFinite(quantity) || quantity <= 0) {
          html(res, 400, page("Invalid order", "<h1>New Order</h1><p role=\"alert\">Quantity must be positive</p>"));
          return;
        }
        const productRow = db
          .prepare("SELECT id, data FROM app_records WHERE organization_id = ? AND entity_key = 'product' AND deleted_at IS NULL")
          .all(orgId) as Array<{ id: string; data: string }>;
        const product = productRow.find((row) => (JSON.parse(row.data) as { name?: string }).name === productName);
        if (!product) {
          html(res, 400, page("Invalid order", "<h1>New Order</h1><p role=\"alert\">Unknown product</p>"));
          return;
        }
        const productData = JSON.parse(product.data) as { stock_level: number };
        const id = `so-${++orderSequence}`;
        db.prepare(
          "INSERT INTO app_records (organization_id, entity_key, id, data, deleted_at) VALUES (?, 'sales_order', ?, ?, NULL)"
        ).run(orgId, id, JSON.stringify({ customer_name: customerName, status: "draft", product: product.id, quantity }));
        if (opts.defect !== "stock_not_updated") {
          db.prepare("UPDATE app_records SET data = ? WHERE organization_id = ? AND entity_key = 'product' AND id = ?").run(
            JSON.stringify({ ...productData, stock_level: productData.stock_level - quantity }),
            orgId,
            product.id
          );
        }
        redirect(res, "/orders");
        return;
      }
      if (path === "/orders" && method === "GET") {
        const rows = db
          .prepare("SELECT id, data FROM app_records WHERE organization_id = ? AND entity_key = 'sales_order' AND deleted_at IS NULL ORDER BY id")
          .all(orgId) as Array<{ id: string; data: string }>;
        const items = rows
          .map((row) => JSON.parse(row.data) as { customer_name: string; status: string })
          .map((order) => `<li>${escapeHtml(order.customer_name)} — ${escapeHtml(order.status)}</li>`)
          .join("");
        html(res, 200, page("Orders", `<h1>Orders</h1><ul>${items}</ul>`));
        return;
      }
      html(res, 404, page("Not found", "<h1>Not found</h1>"));
    })().catch((error) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(error instanceof Error ? error.message : String(error));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("fixture server did not bind");
  const url = `http://127.0.0.1:${address.port}`;

  return {
    url,
    async query(sql, params = []) {
      return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
