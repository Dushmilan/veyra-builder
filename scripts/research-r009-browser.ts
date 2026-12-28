/**
 * R-009 actual-experience capture: log into a served candidate, inspect the
 * landing surface and reachable in-app navigation, record text/structure and
 * screenshots. Read-only browser observation; does not edit records.
 *
 * Usage:
 *   tsx scripts/research-r009-browser.ts --web-url <url> --org-id <id> \
 *     --email <email> --password <pass> --out-dir <dir> [--max-pages 20]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";

function arg(argv: string[], key: string): string | undefined {
  const idx = argv.indexOf(`--${key}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

function intArg(argv: string[], key: string, fallback: number): number {
  const raw = arg(argv, key);
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function clip(text: string, max = 20_000): string {
  return text.length > max ? `${text.slice(0, max)}\n...[truncated ${text.length - max} chars]` : text;
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
  await page.waitForTimeout(500);
}

interface PageSnapshot {
  url: string;
  title: string;
  headings: string[];
  navLinks: Array<{ text: string; href: string }>;
  allLinks: Array<{ text: string; href: string }>;
  buttons: string[];
  bodyText: string;
  tables: Array<{ headers: string[]; rowCount: number; sampleRows: string[][] }>;
  forms: Array<{ controls: Array<{ tag: string; type: string; name: string; label: string }> }>;
  screenshot: string;
}

async function snapshot(page: Page, outDir: string, name: string): Promise<PageSnapshot> {
  const screenshot = join(outDir, `${name}.png`);
  await page.screenshot({ path: screenshot, fullPage: true }).catch(() => undefined);
  const data = await page.evaluate(() => {
    const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
    const anchors = Array.from(document.querySelectorAll("a[href]")).map((a) => ({
      text: clean(a.textContent),
      href: (a as HTMLAnchorElement).href,
    }));
    const navRoots = Array.from(document.querySelectorAll("nav, aside, [role=navigation], header"));
    const navSeen = new Set<string>();
    const navLinks: Array<{ text: string; href: string }> = [];
    for (const root of navRoots) {
      for (const a of Array.from(root.querySelectorAll("a[href]"))) {
        const href = (a as HTMLAnchorElement).href;
        const text = clean(a.textContent);
        const key = `${href}|${text}`;
        if (navSeen.has(key)) continue;
        navSeen.add(key);
        navLinks.push({ text, href });
      }
    }
    const headings = Array.from(document.querySelectorAll("h1, h2, h3")).map((h) => clean(h.textContent));
    const buttons = Array.from(document.querySelectorAll("button, [role=button]")).map((b) => clean(b.textContent));
    const tables = Array.from(document.querySelectorAll("table")).map((table) => {
      const headers = Array.from(table.querySelectorAll("thead th")).map((th) => clean(th.textContent));
      const rows = Array.from(table.querySelectorAll("tbody tr"));
      return {
        headers,
        rowCount: rows.length,
        sampleRows: rows.slice(0, 3).map((row) =>
          Array.from(row.querySelectorAll("td")).map((td) => clean(td.textContent))
        ),
      };
    });
    const forms = Array.from(document.querySelectorAll("form")).map((form) => ({
      controls: Array.from(form.querySelectorAll("input, select, textarea")).map((el) => {
        const input = el as HTMLInputElement;
        const labels = Array.from(input.labels ?? []).map((l) => clean(l.textContent));
        return {
          tag: el.tagName.toLowerCase(),
          type: input.type ?? "",
          name: input.name ?? "",
          label: labels.join(" / "),
        };
      }),
    }));
    return {
      title: document.title,
      headings,
      navLinks,
      allLinks: anchors,
      buttons,
      bodyText: clean(document.body?.innerText ?? ""),
      tables,
      forms,
    };
  });
  return {
    url: page.url(),
    ...data,
    bodyText: clip(data.bodyText),
    screenshot,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const webUrl = arg(argv, "web-url");
  const orgId = arg(argv, "org-id");
  const email = arg(argv, "email");
  const password = arg(argv, "password");
  const outArg = arg(argv, "out-dir");
  if (!webUrl || !orgId || !email || !password || !outArg) {
    throw new Error("usage: --web-url --org-id --email --password --out-dir [--max-pages]");
  }
  const outDir = resolve(outArg);
  mkdirSync(outDir, { recursive: true });
  const maxPages = intArg(argv, "max-pages", 20);
  const base = new URL(webUrl);
  const appPrefix = `/orgs/${orgId}/app`;

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  // tsx/esbuild keepNames wraps nested functions with a __name helper that does
  // not exist in the browser page context; provide it before any evaluate().
  await page.addInitScript("window.__name = function (fn) { return fn; };");
  await page.goto(`${webUrl}/login?next=${appPrefix}`, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Email", { exact: false }).fill(email);
  await page.getByLabel("Password", { exact: false }).fill(password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((url) => url.pathname === appPrefix, { timeout: 30_000 });
  await settle(page);

  const pages: Record<string, PageSnapshot> = {};
  const landing = await snapshot(page, outDir, "landing");
  pages.landing = landing;

  const targets: Array<{ name: string; url: string; source: string }> = [];
  const seenUrls = new Set<string>([page.url()]);
  const consider = (text: string, href: string, source: string) => {
    try {
      const url = new URL(href);
      if (url.origin !== base.origin) return;
      if (!url.pathname.startsWith(appPrefix)) return;
      url.hash = "";
      const normalized = url.toString();
      if (seenUrls.has(normalized)) return;
      const slug = `${text || "page"}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40);
      seenUrls.add(normalized);
      targets.push({ name: `${String(targets.length + 1).padStart(2, "0")}-${slug || "page"}`, url: normalized, source });
    } catch {
      // ignore malformed href
    }
  };
  for (const link of landing.navLinks) consider(link.text, link.href, "nav");
  for (const link of landing.allLinks) consider(link.text, link.href, "landing-link");

  for (const target of targets.slice(0, maxPages)) {
    try {
      await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await settle(page);
      pages[target.name] = await snapshot(page, outDir, target.name);
      pages[target.name].url = page.url();
      // First-hop nav links discovered on visited pages are not expanded to
      // avoid record-detail explosion; the landing + nav covers the app shell.
    } catch (err) {
      pages[target.name] = {
        url: target.url,
        title: "",
        headings: [],
        navLinks: [],
        allLinks: [],
        buttons: [],
        bodyText: `NAVIGATION_ERROR: ${err instanceof Error ? err.message : String(err)}`,
        tables: [],
        forms: [],
        screenshot: "",
      };
    }
  }

  const output = {
    schema: "veyra-r009-browser-inspection-1",
    generatedAt: new Date().toISOString(),
    webUrl,
    orgId,
    appPrefix,
    pageCount: Object.keys(pages).length,
    pages,
  };
  const outFile = join(outDir, "browser-inspection.json");
  writeFileSync(outFile, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify(
      {
        outFile,
        pages: Object.keys(pages),
        landingTitle: landing.title,
        nav: landing.navLinks,
        buttons: landing.buttons.slice(0, 20),
      },
      null,
      2
    )
  );
  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
