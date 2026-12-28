/**
 * R-009 actual-experience interaction probe: evaluator-owned browser check of
 * order creation, workflow progression, dashboard filtering and setup loading
 * on a served candidate. Mutates preview-only records; never used by
 * generation. Read-only with respect to source.
 *
 * Usage:
 *   tsx scripts/research-r009-interactions.ts --web-url <url> --org-id <id> \
 *     --email <email> --password <pass> --out-dir <dir>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";

function arg(argv: string[], key: string): string | undefined {
  const idx = argv.indexOf(`--${key}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
  await page.waitForTimeout(400);
}

interface ControlInfo {
  tag: string;
  type: string;
  name: string;
  id: string;
  label: string;
  value: string;
  options?: Array<{ value: string; label: string }>;
}

async function formControls(page: Page): Promise<ControlInfo[]> {
  return page.evaluate(() => {
    const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
    const forms = Array.from(document.querySelectorAll("form"));
    const active = forms.filter((f) => f.querySelector('button[type="submit"], button:not([type])'));
    const root = active[active.length - 1] ?? forms[forms.length - 1];
    if (!root) return [];
    return Array.from(root.querySelectorAll("input, select, textarea")).map((el) => {
      const input = el as HTMLInputElement;
      const labels = Array.from(input.labels ?? []).map((l) => clean(l.textContent));
      const explicit = input.id
        ? Array.from(document.querySelectorAll(`label[for="${CSS.escape(input.id)}"]`)).map((l) =>
            clean(l.textContent)
          )
        : [];
      return {
        tag: el.tagName.toLowerCase(),
        type: input.type ?? "",
        name: input.name ?? "",
        id: input.id ?? "",
        label: [...labels, ...explicit].filter(Boolean).join(" / ") || input.getAttribute("aria-label") || "",
        value: input.value ?? "",
        options:
          el.tagName === "SELECT"
            ? Array.from((el as HTMLSelectElement).options).map((o) => ({ value: o.value, label: clean(o.textContent) }))
            : undefined,
      };
    });
  });
}

async function snapshot(page: Page, outDir: string, name: string): Promise<Record<string, unknown>> {
  const shot = join(outDir, `${name}.png`);
  await page.screenshot({ path: shot, fullPage: true }).catch(() => undefined);
  const data = await page.evaluate(() => {
    const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
    return {
      title: document.title,
      url: location.href,
      headings: Array.from(document.querySelectorAll("h1, h2, h3")).map((h) => clean(h.textContent)),
      navLinks: Array.from(
        document.querySelectorAll('nav a[href], aside a[href], [role="navigation"] a[href]')
      )
        .map((a) => ({ text: clean(a.textContent), href: (a as HTMLAnchorElement).href }))
        .filter((item, index, all) => all.findIndex((x) => x.href === item.href && x.text === item.text) === index),
      buttons: Array.from(document.querySelectorAll("button, [role=button]")).map((b) => clean(b.textContent)),
      alerts: Array.from(document.querySelectorAll('[role="alert"], [role="status"]')).map((n) => clean(n.textContent)),
      tables: Array.from(document.querySelectorAll("table")).map((table) => ({
        headers: Array.from(table.querySelectorAll("thead th")).map((th) => clean(th.textContent)),
        rows: Array.from(table.querySelectorAll("tbody tr")).map((row) =>
          Array.from(row.querySelectorAll("td")).map((td) => clean(td.textContent))
        ),
      })),
      bodyText: clean(document.body?.innerText ?? ""),
    };
  });
  return { ...data, screenshot: shot };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const webUrl = arg(argv, "web-url");
  const orgId = arg(argv, "org-id");
  const email = arg(argv, "email");
  const password = arg(argv, "password");
  const outArg = arg(argv, "out-dir");
  if (!webUrl || !orgId || !email || !password || !outArg) {
    throw new Error("usage: --web-url --org-id --email --password --out-dir");
  }
  const outDir = resolve(outArg);
  mkdirSync(outDir, { recursive: true });
  const appBase = `${webUrl.replace(/\/+$/, "")}/orgs/${orgId}/app`;

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.addInitScript("window.__name = function (fn) { return fn; };");

  const network: Array<Record<string, unknown>> = [];
  page.on("response", (res) => {
    const req = res.request();
    const method = req.method();
    if (!["POST", "PATCH", "PUT", "DELETE"].includes(method)) return;
    if (!res.url().includes("/api/")) return;
    void (async () => {
      const body = req.postData();
      let responseBody = "";
      try {
        responseBody = (await res.text()).slice(0, 4000);
      } catch {
        // ignore body read failure
      }
      network.push({ method, url: res.url(), status: res.status(), requestBody: body ? body.slice(0, 4000) : null, responseBody });
    })();
  });
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const result: Record<string, unknown> = {
    schema: "veyra-r009-interactions-1",
    generatedAt: new Date().toISOString(),
    webUrl,
    orgId,
    steps: {},
  };
  const steps = result.steps as Record<string, unknown>;

  await page.goto(`${webUrl}/login?next=/orgs/${orgId}/app`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Email", { exact: false }).fill(email);
  await page.getByLabel("Password", { exact: false }).fill(password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((url) => url.pathname === `/orgs/${orgId}/app`, { timeout: 30_000 });
  await settle(page);

  // Landing dashboard empty state.
  steps.landing_initial = await snapshot(page, outDir, "i01-landing-initial");

  // 1. Open orders list, open create form and record controls.
  await page.goto(`${appBase}/wholesale_order`, { waitUntil: "domcontentloaded" });
  await settle(page);
  steps.orders_initial = await snapshot(page, outDir, "i02-orders-initial");
  await page.getByRole("button", { name: /^New Wholesale Order$/ }).first().click();
  await page.waitForTimeout(400);
  const controls = await formControls(page);
  steps.order_form = { controls };
  await page.screenshot({ path: join(outDir, "i03-order-form.png"), fullPage: true }).catch(() => undefined);

  // 2. Fill the order form using labels/names.
  let orderNumber = "R009-LIVE-0001";
  const form = page.locator("form").last();
  const fillByLabel = async (pattern: RegExp, value: string) => {
    const byLabel = page.getByLabel(pattern);
    const count = await byLabel.count();
    for (let i = 0; i < count; i += 1) {
      const el = byLabel.nth(i);
      const tag = await el.evaluate((node) => node.tagName.toLowerCase());
      if (tag === "input") {
        await el.fill(value);
        return;
      }
      if (tag === "select") {
        await el.selectOption({ label: value }).catch(async () => {
          await el.selectOption(value);
        });
        return;
      }
    }
    throw new Error(`control not found for ${pattern}`);
  };
  await fillByLabel(/Order Number/i, orderNumber);
  await fillByLabel(/Order Date/i, "2026-12-28");
  await fillByLabel(/Quantity/i, "12");
  // relation selects: use the select that follows the labelled search input.
  const selects = form.locator("select");
  const selectCount = await selects.count();
  const selectOptions = [] as Array<Array<{ value: string; label: string }>>;
  for (let i = 0; i < selectCount; i += 1) {
    const opts = await selects.nth(i).locator("option").evaluateAll((nodes) =>
      nodes.map((n) => ({ value: (n as HTMLOptionElement).value, label: (n as HTMLOptionElement).textContent ?? "" }))
    );
    selectOptions.push(opts);
  }
  steps.order_select_options = selectOptions;
  // Find customer select by option text Harborview Bistro, product select by Morning Light.
  const customerSelectIndex = selectOptions.findIndex((opts) => opts.some((o) => o.label.includes("Harborview Bistro")));
  const productSelectIndex = selectOptions.findIndex((opts) => opts.some((o) => o.label.includes("Morning Light")));
  if (customerSelectIndex >= 0) {
    const opts = selectOptions[customerSelectIndex]!;
    const opt = opts.find((o) => o.label.includes("Harborview Bistro"))!;
    await selects.nth(customerSelectIndex).selectOption(opt.value);
  }
  if (productSelectIndex >= 0) {
    const opts = selectOptions[productSelectIndex]!;
    const opt = opts.find((o) => o.label.includes("Morning Light"))!;
    await selects.nth(productSelectIndex).selectOption(opt.value);
  }
  // The workflow-managed status field is rendered as a required form select;
  // pick the initial state a user would choose to continue creation.
  const statusSelectIndex = selectOptions.findIndex((opts) =>
    opts.some((o) => o.value === "pending") && opts.some((o) => o.value === "roasted")
  );
  if (statusSelectIndex >= 0) {
    const opts = selectOptions[statusSelectIndex]!;
    const opt = opts.find((o) => o.value === "pending")!;
    await selects.nth(statusSelectIndex).selectOption(opt.value);
  }
  await page.screenshot({ path: join(outDir, "i04-order-form-filled.png"), fullPage: true }).catch(() => undefined);
  const beforeSubmitNetwork = network.length;
  const orderSubmit = page.getByRole("button", { name: /^(Create Wholesale Order|Save Order)$/i });
  if (await orderSubmit.count()) {
    await orderSubmit.first().click();
  } else {
    await page.locator('form:has(input[type="date"]) button[type="submit"]').first().click();
  }
  await page.waitForTimeout(2500);
  await settle(page);
  steps.order_create_result = await snapshot(page, outDir, "i05-order-create-result");
  steps.order_create_network = network.slice(beforeSubmitNetwork);

  // 3. Orders list after submit, looking for the created order.
  await page.goto(`${appBase}/wholesale_order`, { waitUntil: "domcontentloaded" });
  await settle(page);
  steps.orders_after_create = await snapshot(page, outDir, "i06-orders-after-create");
  const bodyAfter = String((steps.orders_after_create as { bodyText?: string }).bodyText ?? "");
  let orderVisible = bodyAfter.includes(orderNumber);

  if (!orderVisible) {
    // The UI create path failed; create the same record via the platform API
    // from the authenticated browser session so workflow presentation and
    // dashboard filtering can be evaluated independently.
    const customerOpt = selectOptions[customerSelectIndex]?.find((o) => o.label.includes("Harborview Bistro"));
    const productOpt = selectOptions[productSelectIndex]?.find((o) => o.label.includes("Morning Light"));
    const apiResult = await page.evaluate(
      async ({ org, customerId, productId }) => {
        const csrf =
          document.cookie
            .split("; ")
            .find((part) => part.startsWith("csrf_token="))
            ?.slice("csrf_token=".length) ?? "";
        const res = await fetch(`/api/v1/orgs/${org}/app/entities/wholesale_order/records`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": decodeURIComponent(csrf) },
          body: JSON.stringify({
            data: {
              order_number: "R009-API-0001",
              order_date: "2026-12-28",
              quantity_kg: 12,
              customer: customerId,
              coffee_product: productId,
            },
          }),
        });
        return { status: res.status, body: await res.text() };
      },
      {
        org: orgId,
        customerId: customerOpt?.value ?? "",
        productId: productOpt?.value ?? "",
      }
    );
    steps.evaluator_api_order_create = apiResult;
    await page.goto(`${appBase}/wholesale_order`, { waitUntil: "domcontentloaded" });
    await settle(page);
    steps.orders_after_api_create = await snapshot(page, outDir, "i06b-orders-after-api-create");
    orderVisible = String((steps.orders_after_api_create as { bodyText?: string }).bodyText ?? "").includes(
      "R009-API-0001"
    );
    if (orderVisible) orderNumber = "R009-API-0001";
  }

  if (orderVisible) {
    // 4. Open order detail from the workspace row.
    await page.getByRole("link", { name: new RegExp(orderNumber) }).first().click();
    await page.waitForTimeout(1200);
    await settle(page);
    steps.order_detail_pending = await snapshot(page, outDir, "i07-order-detail-pending");

    // 5. Dashboard while pending.
    await page.goto(appBase, { waitUntil: "domcontentloaded" });
    await settle(page);
    steps.dashboard_pending = await snapshot(page, outDir, "i08-dashboard-pending");

    // 6. Progress pending -> roasted -> delivered from the orders workspace.
    await page.goto(`${appBase}/wholesale_order`, { waitUntil: "domcontentloaded" });
    await settle(page);
    const moveRoasted = page.getByRole("button", { name: /Move to Roasted/i });
    if (await moveRoasted.count()) {
      await moveRoasted.first().click();
      await page.waitForTimeout(1800);
      await settle(page);
      steps.orders_roasted = await snapshot(page, outDir, "i09-orders-roasted");
      await page.goto(appBase, { waitUntil: "domcontentloaded" });
      await settle(page);
      steps.dashboard_roasted = await snapshot(page, outDir, "i10-dashboard-roasted");
      await page.goto(`${appBase}/wholesale_order`, { waitUntil: "domcontentloaded" });
      await settle(page);
    }
    const moveDelivered = page.getByRole("button", { name: /Move to Delivered/i });
    if (await moveDelivered.count()) {
      await moveDelivered.first().click();
      await page.waitForTimeout(1800);
      await settle(page);
      steps.orders_delivered = await snapshot(page, outDir, "i11-orders-delivered");
      await page.goto(appBase, { waitUntil: "domcontentloaded" });
      await settle(page);
      steps.dashboard_delivered = await snapshot(page, outDir, "i12-dashboard-delivered");
      await page.goto(`${appBase}/wholesale_order`, { waitUntil: "domcontentloaded" });
      await settle(page);
      const deliveredLink = page.getByRole("link", { name: new RegExp(orderNumber) });
      if (await deliveredLink.count()) {
        await deliveredLink.first().click();
        await page.waitForTimeout(1200);
        await settle(page);
        steps.order_detail_delivered = await snapshot(page, outDir, "i12b-order-detail-delivered");
      }
    }
  }

  // 7. Setup flow.
  await page.goto(`${appBase}/setup`, { waitUntil: "domcontentloaded" });
  await settle(page);
  const beforeSetupNetwork = network.length;
  let setupSubmitted = false;
  const legacySetup = page.locator('input[name="coffee_products.0.name"]');
  const legacySectionSetup = page.getByRole("button", { name: /^Load Coffee Products$/ });
  if (await legacySetup.count()) {
    const fillSetup = async (name: string, value: string) => {
      await page.locator(`input[name="${name}"]`).fill(value);
    };
    await fillSetup("coffee_products.0.name", "R009 Test Roast");
    await fillSetup("coffee_products.0.roast_level", "Light");
    await fillSetup("coffee_products.0.price_per_kg", "19.5");
    await fillSetup("coffee_products.1.name", "Copper Kettle House Blend");
    await fillSetup("coffee_products.1.roast_level", "Medium");
    await fillSetup("coffee_products.1.price_per_kg", "22");
    await fillSetup("wholesale_customers.0.business_name", "R009 Test Cafe");
    await fillSetup("wholesale_customers.0.contact_name", "R009 Tester");
    await fillSetup("wholesale_customers.0.email", "r009@example.com");
    await fillSetup("wholesale_customers.0.phone", "555-0100");
  } else if (await legacySectionSetup.count()) {
    // Per-section setup form (legacy arm): fill blank first rows and load each
    // section through its own action button.
    await page.getByLabel("Product Name", { exact: true }).first().fill("R009 Test Roast");
    await page.getByLabel("Roast Level", { exact: true }).first().fill("Light");
    await page.getByLabel("Price per Kilogram", { exact: true }).first().fill("19.5");
    await page.getByLabel("Business Name", { exact: true }).first().fill("R009 Test Cafe");
    await page.getByLabel("Contact Name", { exact: true }).first().fill("R009 Tester");
    await page.getByLabel("Email", { exact: true }).first().fill("r009@example.com");
    await page.getByLabel("Phone", { exact: true }).first().fill("555-0100");
    await page.screenshot({ path: join(outDir, "i13-setup-filled.png"), fullPage: true }).catch(() => undefined);
    await legacySectionSetup.first().click();
    await page.waitForTimeout(1800);
    await settle(page);
    const loadCustomers = page.getByRole("button", { name: /^Load Wholesale Customers$/ });
    if (await loadCustomers.count()) await loadCustomers.first().click();
    await page.waitForTimeout(1800);
    await settle(page);
    setupSubmitted = true;
  } else {
    // Edit-in-place setup workspace: add one product and one customer row.
    const addProduct = page.getByRole("button", { name: /^Add Product$/ });
    if (await addProduct.count()) await addProduct.first().click();
    await page.getByLabel(/Coffee product \d+ product name/i).last().fill("R009 Test Roast");
    await page.getByLabel(/Coffee product \d+ roast level/i).last().fill("Light");
    await page.getByLabel(/Coffee product \d+ price per kilogram/i).last().fill("19.5");
    const addCustomer = page.getByRole("button", { name: /^Add Customer$/ });
    if (await addCustomer.count()) await addCustomer.first().click();
    await page.getByLabel(/Wholesale customer \d+ business name/i).last().fill("R009 Test Cafe");
    await page.getByLabel(/Wholesale customer \d+ contact name/i).last().fill("R009 Tester");
    await page.getByLabel(/Wholesale customer \d+ email/i).last().fill("r009@example.com");
    await page.getByLabel(/Wholesale customer \d+ phone/i).last().fill("555-0100");
  }
  if (!setupSubmitted) {
    await page.screenshot({ path: join(outDir, "i13-setup-filled.png"), fullPage: true }).catch(() => undefined);
    const saveSetup = page.getByRole("button", { name: /^(Load Setup Data|Save Setup Data)$/ });
    if (await saveSetup.count()) await saveSetup.first().click();
    await page.waitForTimeout(2500);
    await settle(page);
  }
  steps.setup_result = await snapshot(page, outDir, "i14-setup-result");
  steps.setup_network = network.slice(beforeSetupNetwork);

  // 8. Verify lists after setup.
  await page.goto(`${appBase}/coffee_product`, { waitUntil: "domcontentloaded" });
  await settle(page);
  steps.products_after_setup = await snapshot(page, outDir, "i15-products-after-setup");
  await page.goto(`${appBase}/wholesale_customer`, { waitUntil: "domcontentloaded" });
  await settle(page);
  steps.customers_after_setup = await snapshot(page, outDir, "i16-customers-after-setup");

  result.network = network;
  result.consoleErrors = consoleErrors;
  result.pageErrors = pageErrors;
  const outFile = join(outDir, "interactions.json");
  writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ outFile, steps: Object.keys(steps), consoleErrors, pageErrors }, null, 2));
  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
